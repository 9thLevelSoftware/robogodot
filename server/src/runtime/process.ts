import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { OutputRing, type OutputPage } from "./output-ring.js";
import { PROCESS_FORCE_STOP_MS, PROCESS_GRACEFUL_STOP_MS, PROCESS_OUTPUT_DRAIN_MS, PROCESS_START_TIMEOUT_MS } from "./limits.js";
const TREE_PROOF_RESERVE_MS = 1_000;
const windowsTreeSnapshots = new WeakMap<object, readonly WindowsProcessIdentity[]>();

type RuntimeChild = Pick<ChildProcess, "pid" | "stdout" | "stderr" | "on" | "once" | "off" | "kill" | "exitCode" | "signalCode">;
type SpawnOptions = { cwd: string; env: NodeJS.ProcessEnv; shell: false; windowsHide: true; detached: boolean; stdio: ["ignore", "pipe", "pipe"] };

export interface WindowsProcessIdentity { pid: number; parentPid: number; creationDate: string }
export type WindowsProcessQuery = (timeoutMs: number) => Promise<readonly WindowsProcessIdentity[]>;

export interface ProcessStartOptions {
  godotPath: string;
  projectPath: string;
  scene?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  /** When false, env is the complete child environment instead of an overlay on process.env. */
  inheritEnv?: boolean;
  /** Internal command/argv overrides used only by the sandbox adapter. */
  command?: string;
  argv?: readonly string[];
  cwd?: string;
  /** Internal exact-child reservation callback used by lifecycle cleanup. */
  onOwner?: (childId: string) => void;
}
export interface ProcessExit { code: number | null; signal: NodeJS.Signals | null; at: number; error?: string }
export interface ManagedProcess {
  readonly childId: string;
  readonly pid: number;
  readonly startedAt: number;
  readonly running: boolean;
  readonly exit: ProcessExit | undefined;
  output(since: number, limit: number): OutputPage;
}
export interface StopResult { childId: string; alreadyStopped: boolean; graceful: boolean; forced: boolean; exit?: ProcessExit }
export interface ProcessRunnerDependencies {
  spawn?: (command: string, args: string[], options: SpawnOptions) => RuntimeChild;
  terminateTree?: (child: RuntimeChild, timeoutMs: number) => Promise<void>;
  verifyTree?: (child: RuntimeChild, timeoutMs: number) => Promise<void>;
  captureTree?: (pid: number, timeoutMs: number) => Promise<readonly WindowsProcessIdentity[]>;
  platform?: NodeJS.Platform;
  windowsProcessQuery?: WindowsProcessQuery;
  terminateWindowsProcessTree?: (pid: number, timeoutMs: number) => Promise<void>;
  validate?: (options: ProcessStartOptions) => Promise<void>;
  now?: () => number;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
  childId?: () => string;
}

interface Owned {
  childId: string; child: RuntimeChild; pid: number | undefined; startedAt: number; ring: OutputRing;
  running: boolean; treeProven: boolean; exit?: ProcessExit; redact: (value: string) => string; detachAll: () => void; beginDrain: () => void; exited: Promise<void>; resolveExited: () => void;
  drained: Promise<void>; resolveDrained: () => void;
  stopping: Promise<StopResult> | undefined; pendingOperation: Promise<void> | undefined; stopSettled: boolean; treeSnapshotPromise?: Promise<readonly WindowsProcessIdentity[] | undefined>;
}

export class ProcessRunner {
  private current: Owned | undefined;
  private readonly owned = new Map<string, Owned>();
  private starting = false;
  private readonly deps: Required<ProcessRunnerDependencies>;

  constructor(dependencies: ProcessRunnerDependencies = {}) {
    this.deps = {
      spawn: dependencies.spawn ?? ((command, args, options) => nodeSpawn(command, args, options)),
      platform: dependencies.platform ?? process.platform,
      windowsProcessQuery: dependencies.windowsProcessQuery ?? defaultWindowsProcessQuery,
      terminateWindowsProcessTree: dependencies.terminateWindowsProcessTree ?? terminateWindowsProcessTree,
      terminateTree: dependencies.terminateTree ?? ((child, timeoutMs) => terminateTree(child, timeoutMs, this.deps.platform, this.deps.terminateWindowsProcessTree)),
      verifyTree: dependencies.verifyTree ?? ((child, timeoutMs) => verifyTreeTermination(child, timeoutMs, this.deps.platform, this.deps.windowsProcessQuery)),
      captureTree: dependencies.captureTree ?? ((pid, timeoutMs) => captureWindowsProcessTree(pid, timeoutMs, this.deps.windowsProcessQuery)),
      validate: dependencies.validate ?? validate,
      now: dependencies.now ?? Date.now,
      setTimer: dependencies.setTimer ?? setTimeout,
      clearTimer: dependencies.clearTimer ?? clearTimeout,
      childId: dependencies.childId ?? randomUUID,
    };
  }

  async start(options: ProcessStartOptions): Promise<ManagedProcess> {
    if (this.starting) throw new Error("A managed process is already starting, running, or awaiting process-tree cleanup.");
    this.starting = true;
    try {
      for (const owned of this.owned.values()) if (!owned.running && !owned.treeProven) await this.proveTree(owned, PROCESS_FORCE_STOP_MS);
      await this.deps.validate(options);
      if ([...this.owned.values()].some(owned => owned.running || !owned.treeProven)) throw new Error("A managed process is already running or awaiting process-tree cleanup.");
      const argv = options.argv ? [...options.argv] : ["--path", options.projectPath, ...(options.scene ? [options.scene] : []), ...(options.args ?? [])];
      const environment = options.inheritEnv === false ? { ...(options.env ?? {}) } : { ...process.env, ...options.env };
      let child: RuntimeChild;
      try {
        child = this.deps.spawn(options.command ?? options.godotPath, argv, {
          cwd: options.cwd ?? options.projectPath, env: environment, shell: false,
          windowsHide: true, detached: this.deps.platform !== "win32", stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        throw redactedError(error, startupSecrets(options, environment));
      }
      const owned = this.install(child, this.deps.childId(), child.pid, this.deps.now(), [environment.GODOT_MCP_TOKEN, environment.GODOT_RUNTIME_TOKEN]);
      options.onOwner?.(owned.childId);
      this.current = owned;
      this.owned.set(owned.childId, owned);
      if (child.stdout === null || child.stderr === null) {
        try { await this.cleanupFailedStart(owned); }
        catch (cleanupError) { throw new AggregateError([new Error("Spawned process did not provide diagnostic pipes."), cleanupError], "Managed process cleanup failed."); }
        throw new Error("Spawned process did not provide diagnostic pipes.");
      }
      if (child.pid === undefined) {
        try { await this.cleanupFailedStart(owned); }
        catch (cleanupError) { throw new AggregateError([new Error("Spawned process did not provide a PID."), cleanupError], `Managed process cleanup failed: Spawned process did not provide a PID. ${errorMessage(cleanupError)}`); }
        throw new Error("Spawned process did not provide a PID.");
      }
      try { await this.waitForSpawn(owned); }
      catch (error) {
        if (!owned.treeProven) {
          try { await this.cleanupFailedStart(owned); }
          catch (cleanupError) {
            throw new AggregateError([redactedError(error, owned.redact), redactedError(cleanupError, owned.redact)], `${owned.redact(errorMessage(error))} Cleanup failed: ${owned.redact(errorMessage(cleanupError))}`);
          }
        }
        throw redactedError(error, owned.redact);
      }
      return this.publicView(owned);
    } finally { this.starting = false; }
  }

  stop(childId: string): Promise<StopResult> {
    const owned = this.owned.get(childId);
    if (!owned || (!owned.running && owned.treeProven)) {
      return owned ? owned.drained.then(() => ({ childId, alreadyStopped: true, graceful: false, forced: false, ...(owned.exit ? { exit: owned.exit } : {}) })) : Promise.resolve({ childId, alreadyStopped: true, graceful: false, forced: false });
    }
    if (!owned.stopping) {
      owned.stopSettled = false;
      const stopping = this.performStop(owned);
      owned.stopping = stopping;
      void stopping.then(() => { owned.stopSettled = true; if (owned.stopping === stopping && !owned.pendingOperation) owned.stopping = undefined; }, () => { owned.stopSettled = true; if (owned.stopping === stopping && !owned.pendingOperation) owned.stopping = undefined; });
    }
    return owned.stopping;
  }

  stopCurrent(): Promise<StopResult | undefined> {
    return this.current ? this.stop(this.current.childId) : Promise.resolve(undefined);
  }

  private install(child: RuntimeChild, childId: string, pid: number | undefined, startedAt: number, secrets: readonly (string | undefined)[] = []): Owned {
    const redactionSecrets = secrets.filter((value): value is string => typeof value === "string" && value.length > 0);
    const redact = (value: string) => redactionSecrets.reduce((result, secret) => result.replaceAll(secret, "[redacted]"), value);
    const ring = new OutputRing({ secrets: redactionSecrets });
    let resolveExited!: () => void; let resolveDrained!: () => void;
    const exited = new Promise<void>((resolve) => { resolveExited = resolve; });
    const drained = new Promise<void>((resolve) => { resolveDrained = resolve; });
    const owned: Owned = { childId, child, pid, startedAt, ring, running: true, treeProven: false, redact, detachAll: () => {}, beginDrain: () => {}, exited, resolveExited, drained, resolveDrained, stopping: undefined, pendingOperation: undefined, stopSettled: false };
    if (this.deps.platform === "win32" && pid !== undefined) {
      owned.treeSnapshotPromise = this.deps.captureTree(pid, PROCESS_START_TIMEOUT_MS).then(snapshot => {
        windowsTreeSnapshots.set(child, snapshot);
        return snapshot;
      }).catch(() => undefined);
    }
    const finalized: Record<"stdout" | "stderr", boolean> = { stdout: child.stdout === null, stderr: child.stderr === null };
    const closed: Record<"stdout" | "stderr", boolean> = { stdout: child.stdout === null, stderr: child.stderr === null };
    let drainTimer: ReturnType<typeof setTimeout> | undefined; let drainedDone = false;
    const onStdout = (chunk: unknown) => ring.append("stdout", toBytes(chunk), this.deps.now());
    const onStderr = (chunk: unknown) => ring.append("stderr", toBytes(chunk), this.deps.now());
    const onError = (error: Error) => {
      const message = redact(error.message);
      ring.append("stderr", Buffer.from(message), this.deps.now());
      if (!owned.exit) owned.exit = { code: null, signal: null, at: this.deps.now(), error: message };
      if (owned.pid === undefined && owned.running) {
        owned.running = false; owned.resolveExited(); owned.beginDrain();
      }
    };
    const finishStream = (stream: "stdout" | "stderr") => {
      if (finalized[stream]) return; finalized[stream] = true; ring.finish(stream, this.deps.now());
      const source = child[stream]; source?.off("data", stream === "stdout" ? onStdout : onStderr); source?.off("end", stream === "stdout" ? onStdoutEnd : onStderrEnd);
    };
    const closeStream = (stream: "stdout" | "stderr") => {
      if (closed[stream]) return; finishStream(stream); closed[stream] = true;
      const source = child[stream]; source?.off("error", stream === "stdout" ? onStdoutError : onStderrError); source?.off("close", stream === "stdout" ? onStdoutClose : onStderrClose);
      settleDrain();
    };
    const onStdoutError = () => finishStream("stdout"); const onStderrError = () => finishStream("stderr");
    const onStdoutEnd = () => finishStream("stdout"); const onStderrEnd = () => finishStream("stderr");
    const onStdoutClose = () => closeStream("stdout"); const onStderrClose = () => closeStream("stderr");
    const settleDrain = () => {
      if (drainedDone || owned.running || !owned.treeProven || !closed.stdout || !closed.stderr) return;
      drainedDone = true; if (drainTimer) this.deps.clearTimer(drainTimer); detachChild(); owned.resolveDrained(); this.owned.delete(childId); if (this.current === owned) this.current = undefined;
    };
    const detachChild = () => { child.off("error", onError); child.off("exit", onExit); };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (!owned.running) return;
      owned.running = false; owned.exit = { code, signal, at: this.deps.now(), ...(owned.exit?.error ? { error: owned.exit.error } : {}) };
      owned.resolveExited(); owned.beginDrain();
    };
    owned.beginDrain = () => {
      settleDrain();
      if (!drainedDone && !drainTimer) drainTimer = this.deps.setTimer(() => { closeStream("stdout"); closeStream("stderr"); }, PROCESS_OUTPUT_DRAIN_MS);
    };
    owned.detachAll = () => {
      if (drainTimer) this.deps.clearTimer(drainTimer); detachChild();
      child.stdout?.off("data", onStdout); child.stdout?.off("error", onStdoutError); child.stdout?.off("end", onStdoutEnd); child.stdout?.off("close", onStdoutClose);
      child.stderr?.off("data", onStderr); child.stderr?.off("error", onStderrError); child.stderr?.off("end", onStderrEnd); child.stderr?.off("close", onStderrClose);
    };
    child.on("error", onError); child.once("exit", onExit);
    child.stdout?.on("data", onStdout); child.stdout?.on("error", onStdoutError); child.stdout?.once("end", onStdoutEnd); child.stdout?.once("close", onStdoutClose);
    child.stderr?.on("data", onStderr); child.stderr?.on("error", onStderrError); child.stderr?.once("end", onStderrEnd); child.stderr?.once("close", onStderrClose);
    return owned;
  }

  private waitForSpawn(owned: Owned): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false; let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: Error) => {
        if (settled) return; settled = true; if (timer) this.deps.clearTimer(timer);
        owned.child.off("spawn", onSpawn); owned.child.off("error", onError); owned.child.off("exit", onExit);
        error ? reject(error) : resolve();
      };
      const onSpawn = () => finish();
      const onError = (error: Error) => finish(redactedError(error, owned.redact));
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => finish(new Error(`Managed process exited during startup (code ${String(code)}, signal ${String(signal)}).`));
      owned.child.once("spawn", onSpawn); owned.child.once("error", onError); owned.child.once("exit", onExit);
      if (!settled) timer = this.deps.setTimer(() => finish(new Error("Managed process did not start within 15 seconds.")), PROCESS_START_TIMEOUT_MS);
    });
  }

  private async performStop(owned: Owned): Promise<StopResult> {
    if (this.deps.platform === "win32") return this.performWindowsStop(owned);
    const deadline = Date.now() + PROCESS_GRACEFUL_STOP_MS + (2 * PROCESS_FORCE_STOP_MS) + TREE_PROOF_RESERVE_MS;
    if (!owned.running) {
      try {
        await this.proveTree(owned, remaining(deadline));
        await owned.drained;
        return { childId: owned.childId, alreadyStopped: true, graceful: false, forced: false, ...(owned.exit ? { exit: owned.exit } : {}) };
      } catch (proofError) {
        const retryDeadline = Date.now() + (2 * PROCESS_FORCE_STOP_MS) + TREE_PROOF_RESERVE_MS;
        try {
          await this.ownedOperation(owned, () => this.deps.terminateTree(owned.child, PROCESS_FORCE_STOP_MS), remaining(retryDeadline), "Force termination timed out before the owned process tree was proven gone.");
          await this.proveTree(owned, remaining(retryDeadline));
          await owned.drained;
          return { childId: owned.childId, alreadyStopped: false, graceful: false, forced: true, ...(owned.exit ? { exit: owned.exit } : {}) };
        } catch (cleanupError) { throw new AggregateError([proofError, cleanupError], "Process-tree cleanup remained unproven after leader exit."); }
      }
    }
    let forced = false;
    owned.child.kill("SIGTERM");
    if (await this.waitExit(owned, PROCESS_GRACEFUL_STOP_MS)) {
      try {
        await this.proveTree(owned, remaining(deadline));
        await owned.drained;
        return { childId: owned.childId, alreadyStopped: false, graceful: true, forced: false, ...(owned.exit ? { exit: owned.exit } : {}) };
      } catch { forced = true; }
    }
    forced = true;
    const forceBudget = remaining(deadline);
    if (forceBudget <= 0) throw new Error("Process-tree termination deadline expired before escalation.");
    await this.ownedOperation(owned, () => this.deps.terminateTree(owned.child, PROCESS_FORCE_STOP_MS), forceBudget, "Force termination timed out before the owned process tree was proven gone.");
    const exitBudget = remaining(deadline);
    if (owned.running && !await this.waitExit(owned, exitBudget)) throw new Error("Force termination completed but exact-child exit was not confirmed before the process-tree deadline.");
    await this.proveTree(owned, remaining(deadline));
    await owned.drained;
    return { childId: owned.childId, alreadyStopped: false, graceful: false, forced, ...(owned.exit ? { exit: owned.exit } : {}) };
  }

  private async performWindowsStop(owned: Owned): Promise<StopResult> {
    const deadline = Date.now() + (2 * PROCESS_FORCE_STOP_MS) + TREE_PROOF_RESERVE_MS;
    if (!owned.running) {
      try {
        await this.proveTree(owned, remaining(deadline));
        await owned.drained;
        return { childId: owned.childId, alreadyStopped: true, graceful: false, forced: false, ...(owned.exit ? { exit: owned.exit } : {}) };
      } catch (proofError) {
        const retryDeadline = Date.now() + (2 * PROCESS_FORCE_STOP_MS) + TREE_PROOF_RESERVE_MS;
        try {
          await this.ensureWindowsTreeSnapshot(owned, remaining(retryDeadline));
          await this.ownedOperation(owned, () => this.deps.terminateTree(owned.child, PROCESS_FORCE_STOP_MS), remaining(retryDeadline), "Windows taskkill timed out before the owned process tree was proven gone.");
          if (owned.running && !await this.waitExit(owned, remaining(retryDeadline))) throw new Error("Windows taskkill completed but exact-child exit was not confirmed before the process-tree deadline.");
          await this.proveTree(owned, remaining(retryDeadline));
          await owned.drained;
          return { childId: owned.childId, alreadyStopped: false, graceful: false, forced: true, ...(owned.exit ? { exit: owned.exit } : {}) };
        } catch (cleanupError) { throw new AggregateError([proofError, cleanupError], "Windows process-tree cleanup remained unproven after leader exit."); }
      }
    }
    const forceBudget = remaining(deadline);
    if (forceBudget <= 0) throw new Error("Windows process-tree termination deadline expired before taskkill.");
    await this.ensureWindowsTreeSnapshot(owned, forceBudget);
    await this.ownedOperation(owned, () => this.deps.terminateTree(owned.child, PROCESS_FORCE_STOP_MS), forceBudget, "Windows taskkill timed out before the owned process tree was proven gone.");
    if (owned.running && !await this.waitExit(owned, remaining(deadline))) throw new Error("Windows taskkill completed but exact-child exit was not confirmed before the process-tree deadline.");
    await this.proveTree(owned, remaining(deadline));
    await owned.drained;
    return { childId: owned.childId, alreadyStopped: false, graceful: false, forced: true, ...(owned.exit ? { exit: owned.exit } : {}) };
  }

  private async cleanupFailedStart(owned: Owned): Promise<void> {
    const deadline = Date.now() + (2 * PROCESS_FORCE_STOP_MS) + TREE_PROOF_RESERVE_MS;
    if (this.deps.platform === "win32" && owned.pid !== undefined) await this.ensureWindowsTreeSnapshot(owned, remaining(deadline));
    try { owned.child.kill("SIGTERM"); } catch { /* best effort */ }
    if (owned.pid === undefined) await Promise.resolve();
    if (owned.running) {
      await this.ownedOperation(owned, () => this.deps.terminateTree(owned.child, PROCESS_FORCE_STOP_MS), remaining(deadline), "Startup process-tree cleanup timed out before proof.");
      if (owned.running && !await this.waitExit(owned, remaining(deadline))) throw new Error("Startup cleanup completed but exact-child exit was not confirmed before the process-tree deadline.");
    }
    await this.proveTree(owned, remaining(deadline));
    await owned.drained;
  }

  private async proveTree(owned: Owned, timeoutMs: number): Promise<void> {
    if (owned.treeProven) return;
    if (timeoutMs <= 0) throw new Error("Process-tree termination deadline expired before proof.");
    if (this.deps.platform === "win32") await this.ensureWindowsTreeSnapshot(owned, timeoutMs);
    await this.ownedOperation(owned, () => this.deps.verifyTree(owned.child, timeoutMs), timeoutMs, "Process-tree termination proof timed out.");
    owned.treeProven = true;
    owned.beginDrain();
  }

  private async ensureWindowsTreeSnapshot(owned: Owned, timeoutMs: number): Promise<void> {
    if (this.deps.platform !== "win32") return;
    if (windowsTreeSnapshots.has(owned.child)) return;
    if (owned.pid === undefined) throw new Error("Cannot prove a Windows process tree without a PID.");
    if (owned.treeSnapshotPromise) {
      await this.withDeadline(owned.treeSnapshotPromise, timeoutMs, "Windows process-tree identity capture timed out.").catch(() => undefined);
      delete owned.treeSnapshotPromise;
      if (windowsTreeSnapshots.has(owned.child)) return;
    }
    const capture = this.deps.captureTree(owned.pid, timeoutMs);
    owned.treeSnapshotPromise = capture;
    const snapshot = await this.withDeadline(capture, timeoutMs, "Windows process-tree identity capture timed out.");
    if (snapshot === false || !snapshot.length) throw new Error("Windows process-tree identity capture was inconclusive.");
    windowsTreeSnapshots.set(owned.child, snapshot);
    delete owned.treeSnapshotPromise;
  }

  private async ownedOperation(owned: Owned, operation: () => Promise<void>, timeoutMs: number, message: string): Promise<void> {
    let pending: Promise<void>;
    try { pending = Promise.resolve(operation()); }
    catch (error) { throw error; }
    owned.pendingOperation = pending;
    const clear = () => { if (owned.pendingOperation === pending) { owned.pendingOperation = undefined; if (owned.stopSettled) owned.stopping = undefined; } };
    void pending.then(clear, clear);
    await this.withDeadline(pending, timeoutMs, message);
  }

  private waitExit(owned: Owned, milliseconds: number): Promise<boolean> {
    return this.withDeadline(owned.exited.then(() => true), milliseconds, undefined, false);
  }

  private withDeadline<T>(promise: Promise<T>, milliseconds: number, message?: string, rejectOnTimeout = true): Promise<T | false> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = this.deps.setTimer(() => { if (settled) return; settled = true; rejectOnTimeout ? reject(new Error(message ?? "Operation timed out.")) : resolve(false); }, milliseconds);
      void promise.then((value) => { if (settled) return; settled = true; this.deps.clearTimer(timer); resolve(value); }, (error) => { if (settled) return; settled = true; this.deps.clearTimer(timer); reject(error); });
    });
  }

  private publicView(owned: Owned): ManagedProcess {
    return Object.freeze({
      childId: owned.childId, pid: owned.pid!, startedAt: owned.startedAt,
      get running() { return owned.running; }, get exit() { return owned.exit ? { ...owned.exit } : undefined; },
      output: (since: number, limit: number) => owned.ring.read(since, limit),
    });
  }
}

function remaining(deadline: number): number { return Math.max(0, deadline - Date.now()); }

export async function captureWindowsProcessTree(pid: number, timeoutMs: number, query: WindowsProcessQuery = defaultWindowsProcessQuery): Promise<readonly WindowsProcessIdentity[]> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Cannot capture a Windows process tree without a valid PID.");
  const records = await query(timeoutMs);
  const byParent = new Map<number, WindowsProcessIdentity[]>();
  for (const record of records) {
    validateWindowsProcessIdentity(record);
    const children = byParent.get(record.parentPid) ?? [];
    children.push(record); byParent.set(record.parentPid, children);
  }
  const root = records.find(record => record.pid === pid);
  if (!root) throw new Error(`Windows process ${pid} was not present during owned-tree capture.`);
  const result: WindowsProcessIdentity[] = []; const pending = [root]; const seen = new Set<number>();
  while (pending.length) {
    const current = pending.shift()!;
    if (seen.has(current.pid)) continue;
    seen.add(current.pid); result.push(current);
    pending.push(...(byParent.get(current.pid) ?? []));
  }
  return result;
}

export async function verifyWindowsProcessTree(pid: number, timeoutMs: number, snapshot: readonly WindowsProcessIdentity[], query: WindowsProcessQuery = defaultWindowsProcessQuery): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Cannot verify a Windows process tree without a valid PID.");
  if (!snapshot.length) throw new Error("Windows process-tree proof has no owned identities.");
  for (const identity of snapshot) validateWindowsProcessIdentity(identity);
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    const current = await query(Math.max(1, deadline - Date.now()));
    const ownedPids = new Set(snapshot.map(identity => identity.pid));
    const snapshotByPid = new Map(snapshot.map(identity => [identity.pid, identity]));
    const alive: WindowsProcessIdentity[] = [];
    const pending = [...current];
    for (const record of current) {
      validateWindowsProcessIdentity(record);
      const captured = snapshotByPid.get(record.pid);
      if (captured && captured.creationDate !== record.creationDate) throw new Error(`Windows process identity changed for PID ${record.pid}.`);
    }
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (let index = pending.length - 1; index >= 0; index -= 1) {
        const record = pending[index]!;
        const isOwnedIdentity = snapshot.some(identity => identity.pid === record.pid && identity.creationDate === record.creationDate);
        if (!isOwnedIdentity && !ownedPids.has(record.parentPid)) continue;
        pending.splice(index, 1);
        alive.push(record);
        if (!ownedPids.has(record.pid)) ownedPids.add(record.pid);
        progressed = true;
      }
    }
    if (alive.length === 0) return;
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(`Windows owned process tree ${pid} remains alive after taskkill.`);
    await new Promise(resolve => setTimeout(resolve, Math.min(25, left)));
  }
}

async function defaultWindowsProcessQuery(timeoutMs: number): Promise<readonly WindowsProcessIdentity[]> {
  const script = "$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CreationDate | ConvertTo-Json -Compress";
  const helper = nodeSpawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] } as any) as any;
  return new Promise((resolve, reject) => {
    let stdout = ""; let stderr = ""; let settled = false;
    const timer = setTimeout(() => { try { helper.kill(); } catch { /* best effort */ } finish(new Error(`Windows process query timed out after ${timeoutMs} ms.`)); }, timeoutMs);
    const finish = (error?: Error) => {
      if (settled) return; settled = true; clearTimeout(timer); helper.stdout?.off("data", onStdout); helper.stderr?.off("data", onStderr); helper.off("error", onError); helper.off("exit", onExit);
      error ? reject(error) : (() => { try { resolve(parseWindowsProcessTable(stdout, stderr)); } catch (parseError) { reject(parseError instanceof Error ? parseError : new Error(String(parseError))); } })();
    };
    const onStdout = (chunk: Buffer) => { stdout += chunk.toString("utf8"); };
    const onStderr = (chunk: Buffer) => { stderr += chunk.toString("utf8"); };
    const onError = (error: Error) => finish(error);
    const onExit = (code: number | null) => finish(code === 0 ? undefined : new Error(`Windows process query exited with code ${String(code)}: ${stderr.trim()}`));
    helper.stdout?.on("data", onStdout); helper.stderr?.on("data", onStderr); helper.once("error", onError); helper.once("exit", onExit);
  });
}

export function parseWindowsProcessTable(stdout: string, stderr: string): readonly WindowsProcessIdentity[] {
  if (!stdout.trim()) { if (stderr.trim()) throw new Error(`Windows process query returned no records: ${stderr.trim()}`); return []; }
  let parsed: unknown;
  try { parsed = JSON.parse(stdout); } catch (error) { throw new Error(`Windows process query returned invalid JSON: ${errorMessage(error)}`); }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows.map(row => {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("Windows process identity record is not an object.");
    const record = row as Record<string, unknown>;
    const pid = parseWindowsInteger(record.ProcessId, "ProcessId");
    const parentPid = parseWindowsInteger(record.ParentProcessId, "ParentProcessId");
    if (typeof record.CreationDate !== "string") throw new Error("Windows process identity CreationDate is invalid.");
    const creationDate = record.CreationDate.trim();
    if (!creationDate || creationDate.length > 256 || /[\u0000-\u001f\u007f]/.test(creationDate)) throw new Error("Windows process identity CreationDate is invalid.");
    return { pid, parentPid, creationDate };
  });
}

function parseWindowsInteger(value: unknown, field: string): number {
  const candidate = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(candidate) || candidate <= 0) throw new Error(`Windows process identity ${field} is invalid.`);
  return candidate;
}

function validateWindowsProcessIdentity(record: WindowsProcessIdentity): void {
  if (!record || !Number.isSafeInteger(record.pid) || record.pid <= 0 || !Number.isSafeInteger(record.parentPid) || record.parentPid <= 0 || typeof record.creationDate !== "string" || !record.creationDate.trim() || record.creationDate.length > 256 || /[\u0000-\u001f\u007f]/.test(record.creationDate)) throw new Error("Windows process identity records are incomplete or invalid.");
}

async function verifyTreeTermination(child: RuntimeChild, timeoutMs: number, platform: NodeJS.Platform = process.platform, query: WindowsProcessQuery = defaultWindowsProcessQuery): Promise<void> {
  if (child.pid === undefined) throw new Error("Cannot prove a process tree without a PID.");
  if (platform === "win32") {
    const snapshot = windowsTreeSnapshots.get(child);
    if (!snapshot) throw new Error("Windows process-tree termination proof has no owned identity snapshot.");
    await verifyWindowsProcessTree(child.pid, timeoutMs, snapshot, query);
    return;
  }
  if (isProcessGroupAlive(child.pid)) throw new Error(`POSIX process tree ${child.pid} remains alive after leader exit.`);
}


async function validate(options: ProcessStartOptions): Promise<void> {
  if (!options.godotPath || !options.projectPath) throw new Error("godotPath and projectPath are required.");
  if (options.scene && (!options.scene.startsWith("res://") || options.scene.includes(".."))) throw new Error("scene must be a contained res:// path.");
  const executable = await stat(options.godotPath); const project = await stat(options.projectPath); const marker = await stat(path.join(options.projectPath, "project.godot"));
  if (!executable.isFile()) throw new Error(`Godot executable is not a file: ${options.godotPath}`);
  if (!project.isDirectory() || !marker.isFile()) throw new Error(`Project must be a directory containing project.godot: ${options.projectPath}`);
  if (process.platform !== "win32") await access(options.godotPath, constants.X_OK);
  if (options.scene) { const scene = await stat(path.join(options.projectPath, ...options.scene.slice(6).split("/"))); if (!scene.isFile()) throw new Error(`Scene is not a file: ${options.scene}`); }
}

async function waitForPosixTermination(child: RuntimeChild, pid: number, timeoutMs: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => finish(new Error(`POSIX process tree ${pid} did not terminate within ${timeoutMs} ms.`)), timeoutMs);
    const finish = (error?: Error) => {
      if (settled) return; settled = true; clearTimeout(timer); child.off("exit", onExit);
      error ? reject(error) : resolve();
    };
    const check = () => {
      try {
        if (child.exitCode !== null && !isProcessGroupAlive(pid)) finish();
        else if (!settled) setTimeout(check, 25);
      } catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
    };
    const onExit = () => check();
    child.once("exit", onExit);
    check();
  });
}

function isProcessGroupAlive(pid: number): boolean {
  try { process.kill(-pid, 0); return true; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw new Error(`Could not prove process group ${pid} is gone: ${code ?? String(error)}.`);
  }
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try { process.kill(-pid, signal); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH") throw new Error(`Could not signal process group ${pid}: ${code ?? String(error)}.`);
  }
}

async function terminatePosixTree(child: RuntimeChild, timeoutMs: number): Promise<void> {
  if (child.pid === undefined) throw new Error("Cannot terminate a child without a PID.");
  const pid = child.pid;
  signalProcessGroup(pid, "SIGTERM");
  if (child.exitCode === null) child.kill("SIGTERM");
  try { await waitForPosixTermination(child, pid, timeoutMs); }
  catch (terminationError) {
    let escalationError: unknown;
    try { signalProcessGroup(pid, "SIGKILL"); } catch (error) { escalationError = error; }
    try { if (child.exitCode === null) child.kill("SIGKILL"); } catch (error) { escalationError ??= error; }
    try { await waitForPosixTermination(child, pid, timeoutMs); }
    catch { throw terminationError; }
    if (escalationError !== undefined) throw escalationError;
  }
}

async function terminateTree(child: RuntimeChild, timeoutMs: number, platform: NodeJS.Platform = process.platform, windowsTerminator: (pid: number, timeoutMs: number) => Promise<void> = terminateWindowsProcessTree): Promise<void> {
  if (platform !== "win32") { await terminatePosixTree(child, timeoutMs); return; }
  if (child.pid === undefined) throw new Error("Cannot terminate a child without a PID.");
  await windowsTerminator(child.pid, timeoutMs);
}

export async function terminateWindowsProcessTree(pid: number, timeoutMs: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const helper = nodeSpawn("taskkill", ["/pid", String(pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return; settled = true; clearTimeout(timer); helper.off("error", onError); helper.off("exit", onExit);
      error ? reject(error) : resolve();
    };
    const onError = (error: Error) => finish(error);
    const onExit = (code: number | null) => finish(code === 0 ? undefined : new Error(`taskkill exited with code ${String(code)}.`));
    helper.once("error", onError); helper.once("exit", onExit);
    const timer = setTimeout(() => { try { helper.kill(); } catch { /* best effort */ } finish(new Error(`taskkill timed out after ${timeoutMs} ms.`)); }, timeoutMs);
  });
}

function toBytes(chunk: unknown): Uint8Array { return chunk instanceof Uint8Array ? chunk : Buffer.from(String(chunk)); }
function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function startupSecrets(options: ProcessStartOptions, environment: NodeJS.ProcessEnv): readonly string[] {
  return [options.env?.GODOT_MCP_TOKEN, options.env?.GODOT_RUNTIME_TOKEN, environment.GODOT_MCP_TOKEN, environment.GODOT_RUNTIME_TOKEN, process.env.GODOT_MCP_TOKEN, process.env.GODOT_RUNTIME_TOKEN].filter((value): value is string => typeof value === "string" && value.length > 0);
}
function redactedError(error: unknown, secretsOrRedact: readonly string[] | ((value: string) => string)): Error {
  const message = typeof secretsOrRedact === "function" ? secretsOrRedact(errorMessage(error)) : secretsOrRedact.reduce((result, secret) => result.replaceAll(secret, "[redacted]"), errorMessage(error));
  const result = new Error(message);
  if (error instanceof Error) result.name = error.name;
  return result;
}
