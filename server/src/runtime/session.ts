import { createHash, randomBytes } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { GodotMcpError, redactRuntimeError } from "../errors.js";
import type { ManagedProcess, ProcessStartOptions, ProcessRunner, StopResult } from "./process.js";
import type { OutputPage } from "./output-ring.js";
import { DiagnosticRing, classifyBridgeError, type DiagnosticPage } from "./diagnostics.js";
import { DapClient, type DapAttachOptions, type DapBreakpointGroup, type DapClientStatus, type DapReference } from "./dap-client.js";
import { validateHealthResponse, type RuntimeHealthResponse } from "./contract.js";
import { validateEngineCompatibility } from "./compatibility.js";

export type RuntimeMode = "normal" | "debug";
export type RuntimeSessionState = "idle" | "starting" | "running" | "debug_ready" | "stopping" | "failed";
export interface RuntimeLifecycle { close(): void | Promise<void> }
export interface RuntimeBridgeAttachment extends RuntimeLifecycle {
  request<T>(sessionId: string, method: string, params: unknown, timeoutMs: number, options?: { readonly operation?: "read" | "wait" | "mutating"; readonly signal?: AbortSignal }): Promise<T>;
  cancelPending?(reason?: Error): void | Promise<void>;
}
export interface RuntimeSessionSnapshot { readonly id: string; readonly mode: RuntimeMode; readonly state: Exclude<RuntimeSessionState, "idle" | "failed">; readonly pid?: number; readonly startedAt?: number; readonly bridgeTransport?: "socket" | "file"; readonly capabilities?: Readonly<Record<string, boolean>> }
export interface RuntimeSnapshotNodeInput { readonly path: string; readonly fields: readonly string[] }
export interface RuntimeViewport { readonly path: string; readonly width: number; readonly height: number; readonly renderTargetEnabled: boolean; readonly activeCamera?: string }
export interface RuntimePhysicsVector3 { readonly type: "Vector3"; readonly x: number; readonly y: number; readonly z: number }
export interface RuntimePhysicsTransform3D { readonly type: "Transform3D"; readonly basis: { readonly x: RuntimePhysicsVector3; readonly y: RuntimePhysicsVector3; readonly z: RuntimePhysicsVector3 }; readonly origin: RuntimePhysicsVector3 }
export type RuntimePhysicsProbe =
  | { readonly type: "ray"; readonly from: RuntimePhysicsVector3; readonly to: RuntimePhysicsVector3; readonly collision_mask?: number; readonly exclude?: readonly string[] }
  | { readonly type: "overlap_box"; readonly transform: RuntimePhysicsTransform3D; readonly half_extents: RuntimePhysicsVector3; readonly collision_mask?: number }
  | { readonly type: "body_state"; readonly path: string };
export interface RuntimeInputReceipt { readonly inputSequence: number; readonly acceptedPhysicsFrame: number; readonly releasePhysicsFrame?: number; readonly actionState: boolean }
export interface RuntimeWaitPhysicsResult { readonly waitedFrames: number; readonly physicsFrame: number; readonly renderFrame: number }
export interface RuntimeOutput extends OutputPage { sessionId: string; running: boolean; exit?: ManagedProcess["exit"] }
export interface RuntimeStopResult extends Omit<StopResult, "childId"> { sessionId: string }
type Runner = Pick<ProcessRunner, "start" | "stop">;
export interface RuntimeSessionDependencies { runner: Runner; sessionId?: () => string; secret?: () => string; monitorMs?: number; connectTimeoutMs?: number; screenshotOpen?: typeof open; screenshotLstat?: typeof lstat; projectPath?: string; dapFactory?: () => DapAttachment }
export interface DapAttachment extends RuntimeLifecycle { readonly status: DapClientStatus; attach(options: DapAttachOptions): Promise<unknown>; setBreakpoints(source: { path: string; name?: string; checksums?: readonly unknown[] }, breakpoints: readonly { line: number }[]): Promise<unknown>; continue(thread: DapReference): Promise<unknown>; step(kind: "over" | "into", thread: DapReference): Promise<unknown>; stack(thread?: DapReference, startFrame?: number): Promise<unknown>; inspect(frame: DapReference, variables?: DapReference, start?: number): Promise<unknown> }
export interface RuntimeDebugAttach { host: string; port: number; timeoutMs: number; bridge?: { transport: "socket" | "file" }; initialBreakpoints?: readonly { path: string; lines: readonly number[] }[] }
export interface RuntimePreparedLaunch extends RuntimeLifecycle { process: ProcessStartOptions; connect(): Promise<{ attachment: RuntimeBridgeAttachment; root: string; transport: "socket" | "file" }> }
type RuntimePrepareCallback = (sessionId: string, token: string, registerCleanup: (owner: RuntimeLifecycle) => void) => Promise<RuntimePreparedLaunch>;

interface OwnedSession {
  id: string; secret: string; mode: RuntimeMode; integrated: boolean; state: Exclude<RuntimeSessionState, "idle">; process: ManagedProcess | undefined; processChildId: string | undefined; processAttempted: boolean; processStopConfirmed: boolean; processStopResult: StopResult | undefined; bridge: OwnedCleanup<RuntimeBridgeAttachment> | undefined; prepared: OwnedCleanup[]; closedPrepared: WeakSet<RuntimeLifecycle>; lateCleanupPending: boolean; lateCleanupPhase: "prepare" | "start" | "connect" | undefined; lateCleanupPromise: Promise<void> | undefined; lateCleanupError: unknown; operationPending: boolean; operationSettled: Promise<void>; resolveOperation: () => void; bridgeRoot: string | undefined; bridgeTransport: "socket" | "file" | undefined; dap: DapAttachment | undefined; diagnostics: DiagnosticRing
}

interface OwnedCleanup<T extends RuntimeLifecycle = RuntimeLifecycle> {
  readonly resource: T;
  inFlight: Promise<void> | undefined;
  closed: boolean;
}

export class RuntimeSessionCoordinator {
  private owned: OwnedSession | undefined;
  private launchWork: Promise<RuntimeSessionSnapshot> | undefined;
  private stopWork: Promise<RuntimeStopResult> | undefined;
  private stoppingId: string | undefined;
  private lastStopped: RuntimeStopResult | undefined;
  private monitor: ReturnType<typeof setInterval> | undefined;
  private readonly monitorMs: number;
  private closing = false;
  private readonly sessionId: () => string;
  private readonly secret: () => string;
  private readonly screenshotOpen: typeof open;
  private readonly screenshotLstat: typeof lstat;
  private readonly dapFactory: () => DapAttachment;
  private readonly projectPath: string | undefined;
  private readonly connectTimeoutMs: number;
  readonly runner: Runner;

  constructor(dependencies: RuntimeSessionDependencies) {
    this.runner = dependencies.runner;
    this.sessionId = dependencies.sessionId ?? (() => randomBytes(16).toString("hex"));
    this.secret = dependencies.secret ?? (() => randomBytes(32).toString("hex"));
    this.monitorMs = dependencies.monitorMs ?? 25;
    this.screenshotOpen = dependencies.screenshotOpen ?? open;
    this.screenshotLstat = dependencies.screenshotLstat ?? lstat;
    this.projectPath = dependencies.projectPath;
    this.connectTimeoutMs = boundedTimeout(dependencies.connectTimeoutMs, 15_000);
    this.dapFactory = dependencies.dapFactory ?? (() => new DapClient(this.projectPath ? { projectRoot: this.projectPath } : {}));
  }

  get state(): RuntimeSessionState { return this.owned?.state ?? "idle"; }

  redactError(error: unknown): Error {
    const secret = this.owned?.secret;
    return redactRuntimeError(error, secret ? [secret] : []);
  }

  async debugLaunch(options: ProcessStartOptions, attach: RuntimeDebugAttach): Promise<RuntimeSessionSnapshot> {
    const deadline = Date.now() + Math.max(1, Math.min(60_000, attach.timeoutMs));
    const session = await this.launch("debug", options, deadline);
    const owned = this.getOwned(session.id, ["running"]); const dap = this.dapFactory(); owned.dap = dap;
    try {
      const remaining = deadline - Date.now(); if (remaining <= 0) throw new GodotMcpError("timeout", "Debug launch deadline expired before DAP attachment.", "Increase timeoutMs or verify that the managed Godot process starts promptly.");
      const initialBreakpoints = await this.prepareInitialBreakpoints(attach.initialBreakpoints);
      await beforeDeadline(Promise.resolve(dap.attach({ host: attach.host, port: attach.port, runtimeSessionId: owned.id, process: { pid: owned.process!.pid, startedAt: owned.process!.startedAt }, ...(attach.bridge ? { bridge: attach.bridge } : {}), ...(initialBreakpoints ? { initialBreakpoints } : {}), timeoutMs: remaining })), deadline, () => dap.close());
      owned.state = "debug_ready"; return snapshot(owned);
    } catch (error) { try { await this.stop(owned.id); } catch (cleanupError) { throw new AggregateError([error, cleanupError], error instanceof Error ? error.message : "Debug launch failed."); } throw error; }
  }

  integratedLaunch(mode: RuntimeMode, prepare: RuntimePrepareCallback, debugAttach?: RuntimeDebugAttach): Promise<RuntimeSessionSnapshot> {
    if (this.closing) return Promise.reject(runtimeError("Runtime coordinator is closing.", "Wait for shutdown to finish."));
    if (this.owned || this.launchWork) return Promise.reject(runtimeError("A runtime session is already starting or active.", "Stop the current runtime session before launching another."));
    this.lastStopped = undefined;
    const owned = this.createOwned(mode, true);
    this.owned = owned;
    const rawWork = this.performIntegratedLaunch(owned, prepare, debugAttach);
    let work!: Promise<RuntimeSessionSnapshot>;
    work = rawWork.finally(() => { this.settleOperation(owned); if (owned.state === "failed" && !owned.process && !owned.bridge && owned.prepared.length === 0 && !owned.dap && !owned.lateCleanupPending) this.clear(owned); if (this.launchWork === work) this.launchWork = undefined; });
    this.launchWork = work;
    void work.catch(() => {});
    return work;
  }

  async debugSetBreakpoints(sessionId: string, path: string, lines: number[]): Promise<unknown> {
    const owned = this.getDebug(sessionId); const absolute = await this.containedSource(path);
    const raw = await owned.dap!.setBreakpoints({ path: absolute, name: basename(absolute), checksums: [] }, lines.map(line => ({ line })));
    const breakpoints = optionalOwn(raw, "breakpoints");
    const list = breakpoints === undefined ? [] : ownArray({ breakpoints }, "breakpoints");
    if (list.length > 500) throw invalidBridge();
    return Object.freeze({ sessionId, path: path.split(sep).join("/"), breakpoints: Object.freeze(list.map(normalizeBreakpoint)) });
  }

  async debugContinue(sessionId: string, thread: DapReference): Promise<unknown> { const owned = this.getDebug(sessionId); await owned.dap!.continue(thread); return Object.freeze({ sessionId, resumed: true as const }); }
  async debugStep(sessionId: string, thread: DapReference, kind: "over" | "into"): Promise<unknown> { const owned = this.getDebug(sessionId); await owned.dap!.step(kind, thread); return Object.freeze({ sessionId, kind, resumed: true as const }); }
  async debugStack(sessionId: string, thread?: DapReference, startFrame = 0): Promise<unknown> { const owned = this.getDebug(sessionId); const value = cloneJson(await owned.dap!.stack(thread, startFrame)) as Record<string, unknown>; return Object.freeze({ sessionId, stoppedGeneration: owned.dap!.status.stoppedGeneration, ...value }); }
  async debugInspect(sessionId: string, frame: DapReference, variables?: DapReference, start = 0): Promise<unknown> { const owned = this.getDebug(sessionId); const value = cloneJson(await owned.dap!.inspect(frame, variables, start)) as Record<string, unknown>; return Object.freeze({ sessionId, stoppedGeneration: owned.dap!.status.stoppedGeneration, ...value }); }

  launch(mode: RuntimeMode, options: ProcessStartOptions, deadline?: number, verifyHealth = false): Promise<RuntimeSessionSnapshot> {
    if (this.closing) return Promise.reject(runtimeError("Runtime coordinator is closing.", "Wait for shutdown to finish."));
    if (this.owned || this.launchWork) return Promise.reject(runtimeError("A runtime session is already starting or active.", "Stop the current runtime session before launching another."));
    this.lastStopped = undefined;
    const owned = this.createOwned(mode, false);
    this.owned = owned;
    const rawWork = this.performLaunch(owned, options, deadline, verifyHealth);
    let work!: Promise<RuntimeSessionSnapshot>;
    work = rawWork.finally(() => { this.settleOperation(owned); if (owned.state === "failed" && !owned.process && !owned.bridge && owned.prepared.length === 0 && !owned.dap && !owned.lateCleanupPending) this.clear(owned); if (this.launchWork === work) this.launchWork = undefined; });
    this.launchWork = work;
    void work.catch(() => {});
    return work;
  }

  requireSession(sessionId: string, states: readonly RuntimeSessionState[] = ["running", "debug_ready"]): RuntimeSessionSnapshot {
    const owned = this.owned;
    if (!owned || owned.id !== sessionId || !states.includes(owned.state)) throw invalidSession();
    return snapshot(owned);
  }

  async output(sessionId: string, since: number, limit: number): Promise<RuntimeOutput> {
    const owned = this.owned;
    if (!owned || owned.id !== sessionId || !owned.process || !["running", "debug_ready", "failed"].includes(owned.state)) throw invalidSession();
    if (owned.state === "failed" && owned.process.running) throw invalidSession();
    try {
      const page = owned.process.output(since, limit);
      const exit = owned.process.exit ? { ...owned.process.exit, ...(owned.process.exit.error ? { error: redactRuntimeSecret(owned.process.exit.error, owned.secret) } : {}) } : undefined;
      return { sessionId, running: owned.process.running, ...(exit ? { exit } : {}), ...page, records: page.records.map(record => ({ ...record, text: redactRuntimeSecret(record.text, owned.secret) })) };
    }
    catch (error) { throw new GodotMcpError("invalid_args", error instanceof Error ? error.message : "Invalid output page.", "Use a non-negative safe cursor and a page limit from 1 to 500."); }
  }

  diagnostics(sessionId: string, since: number, limit: number): DiagnosticPage {
    const owned = this.owned;
    if (!owned || owned.id !== sessionId || !["starting", "running", "debug_ready", "failed"].includes(owned.state)) throw invalidSession();
    return owned.diagnostics.read(since, limit);
  }

  attachBridge(sessionId: string, bridge: RuntimeBridgeAttachment, sessionRoot?: string): RuntimeSessionSnapshot {
    const owned = this.getOwned(sessionId, ["starting", "running", "debug_ready"]);
    if (owned.integrated && owned.operationPending) throw runtimeError("A runtime bridge cannot be manually attached while an integrated launch is pending.", "Wait for the integrated runtime connection to finish before attaching a bridge.");
    if (owned.bridge) throw runtimeError("A runtime bridge is already attached to this session.", "Stop the active runtime session before attaching a different bridge.");
    owned.bridge = { resource: bridge, inFlight: undefined, closed: false }; owned.bridgeRoot = sessionRoot; return snapshot(owned);
  }

  async healthCheck(sessionId: string): Promise<RuntimeHealthResponse> {
    const raw = await this.bridgeRequest(sessionId, "runtime.health", {});
    let health: RuntimeHealthResponse;
    try { health = validateHealthResponse(raw); }
    catch { throw invalidBridge(); }
    validateEngineCompatibility(health);
    await this.bridgeRequest(sessionId, "runtime.scene_tree", { maxDepth: 1 });
    await this.snapshot(sessionId, [{ path: ".", fields: ["position"] }]);
    return health;
  }

  async sceneTree(sessionId: string, maxDepth: number): Promise<unknown> {
    const raw = await this.bridgeRequest(sessionId, "runtime.scene_tree", { maxDepth }); const nodes = ownArray(raw, "nodes");
    if (nodes.length > 1000) throw invalidBridge();
    const normalized = nodes.map(item => Object.freeze({ path: ownString(item, "path", 1024), name: ownString(item, "name", 256), type: ownString(item, "type", 256), depth: ownInteger(item, "depth", 0, 32) }));
    const truncation = ownRecord(raw, "truncated");
    const truncated = Object.freeze({ nodes: ownBoolean(truncation, "nodes"), depth: ownBoolean(truncation, "depth"), bytes: ownBoolean(truncation, "bytes"), children: ownBoolean(truncation, "children") });
    return Object.freeze({ sessionId, nodes: Object.freeze(normalized), truncated });
  }

  async viewports(sessionId: string): Promise<unknown> {
    const raw = await this.bridgeRequest(sessionId, "runtime.viewports", {});
    const rawViewports = ownArray(raw, "viewports");
    if (rawViewports.length > 32) throw invalidBridge();
    const normalized = rawViewports.map(item => {
      const activeCamera = optionalOwn(item, "activeCamera");
      if (activeCamera !== undefined && (typeof activeCamera !== "string" || !isRelativeSnapshotPath(activeCamera))) throw invalidBridge();
      return Object.freeze({
        path: validateRuntimeViewportPath(ownString(item, "path", 1024)),
        width: ownInteger(item, "width", 0, 0x7fffffff),
        height: ownInteger(item, "height", 0, 0x7fffffff),
        renderTargetEnabled: ownBoolean(item, "renderTargetEnabled"),
        ...(activeCamera === undefined ? {} : { activeCamera }),
      });
    });
    return Object.freeze({ sessionId, viewports: Object.freeze(normalized) });
  }

  async getNode(sessionId: string, path: string, properties: string[]): Promise<unknown> {
    const raw = await this.bridgeRequest(sessionId, "runtime.get_node", { path, properties }); const resultPath = ownString(raw, "path", 1024); const type = ownString(raw, "type", 256); const rawProperties = ownRecord(raw, "properties");
    const output: Record<string, unknown> = Object.create(null); const omitted: string[] = [];
    for (const property of properties) { let descriptor: PropertyDescriptor | undefined; try { descriptor = Object.getOwnPropertyDescriptor(rawProperties, property); } catch { throw invalidBridge(); } if (!descriptor || !("value" in descriptor)) { omitted.push(property); continue; } try { output[property] = cloneJson(descriptor.value); } catch { omitted.push(property); } }
    return Object.freeze({ sessionId, path: resultPath, type, properties: Object.freeze(output), omittedProperties: Object.freeze(omitted) });
  }

  async snapshot(sessionId: string, nodes: readonly RuntimeSnapshotNodeInput[]): Promise<unknown> {
    validateSnapshotRequest(nodes);
    const raw = await this.bridgeRequest(sessionId, "runtime.snapshot", { nodes });
    const rawNodes = ownArray(raw, "nodes");
    if (rawNodes.length > 16) throw invalidBridge();
    const requested = new Map(nodes.map(node => [node.path, new Set(node.fields)]));
    const normalized = rawNodes.map(item => {
      const path = ownString(item, "path", 1024);
      const fields = requested.get(path);
      if (!fields) throw invalidBridge();
      const className = ownString(item, "class", 256);
      const rawValues = ownRecord(item, "values");
      const values: Record<string, unknown> = Object.create(null);
      for (const field of fields) {
        if (!snapshotFieldAllowed(className, field)) continue;
        const value = optionalOwn(rawValues, field);
        if (value !== undefined) values[field] = normalizeSnapshotValue(value);
      }
      return Object.freeze({ path, class: className, values: Object.freeze(values) });
    });
    const physicsFrame = ownInteger(raw, "physicsFrame", 0, Number.MAX_SAFE_INTEGER);
    const renderFrame = ownInteger(raw, "renderFrame", 0, Number.MAX_SAFE_INTEGER);
    return Object.freeze({ sessionId, nodes: Object.freeze(normalized), physicsFrame, renderFrame });
  }

  async physicsProbe(sessionId: string, probe: RuntimePhysicsProbe): Promise<unknown> {
    validatePhysicsProbeRequest(probe);
    const raw = await this.bridgeRequest(sessionId, "runtime.physics_probe", probe);
    return normalizePhysicsProbeResult(sessionId, raw);
  }

  async input(sessionId: string, input: unknown): Promise<unknown> {
    const raw = await this.bridgeRequest(sessionId, "runtime.input", input);
    const releasePhysicsFrame = optionalOwn(raw, "releasePhysicsFrame");
    if (releasePhysicsFrame !== undefined) ownInteger(raw, "releasePhysicsFrame", 0, Number.MAX_SAFE_INTEGER);
    return Object.freeze({
      sessionId,
      accepted: true as const,
      inputSequence: ownInteger(raw, "inputSequence", 1, Number.MAX_SAFE_INTEGER),
      acceptedPhysicsFrame: ownInteger(raw, "acceptedPhysicsFrame", 0, Number.MAX_SAFE_INTEGER),
      ...(releasePhysicsFrame === undefined ? {} : { releasePhysicsFrame: releasePhysicsFrame as number }),
      actionState: ownBoolean(raw, "actionState"),
    });
  }

  async waitPhysics(sessionId: string, frames: number): Promise<RuntimeWaitPhysicsResult & { sessionId: string }> {
    validateWaitPhysicsFrames(frames);
    const raw = await this.bridgeRequest(sessionId, "runtime.wait_physics", { frames });
    const waitedFrames = ownInteger(raw, "waitedFrames", 1, 240);
    if (waitedFrames !== frames) throw invalidBridge();
    return Object.freeze({
      sessionId,
      waitedFrames,
      physicsFrame: ownInteger(raw, "physicsFrame", 0, Number.MAX_SAFE_INTEGER),
      renderFrame: ownInteger(raw, "renderFrame", 0, Number.MAX_SAFE_INTEGER),
    });
  }

  async inputObserve(sessionId: string, input: unknown, waitFrames = 1, snapshotNodes: readonly RuntimeSnapshotNodeInput[] = []): Promise<unknown> {
    validateWaitPhysicsFrames(waitFrames);
    validateSnapshotRequest(snapshotNodes);
    const before = await this.snapshot(sessionId, snapshotNodes);
    const receipt = await this.input(sessionId, input);
    const waited = await this.waitPhysics(sessionId, waitFrames);
    const after = await this.snapshot(sessionId, snapshotNodes);
    return Object.freeze({ sessionId, receipt, before, after, waitedPhysicsFrames: waited.waitedFrames });
  }

  async screenshot(sessionId: string, name?: string, viewportPath?: string, afterRenderFrames = 1): Promise<unknown> {
    const owned = this.getBridge(sessionId); if (!owned.bridgeRoot) throw new GodotMcpError("not_connected", "The runtime screenshot root is unavailable.", "Launch a new runtime session with a fully attached bridge.");
    if (viewportPath !== undefined && !isRelativeSnapshotPath(viewportPath)) throw screenshotArgsError();
    if (!Number.isSafeInteger(afterRenderFrames) || afterRenderFrames < 0 || afterRenderFrames > 3) throw screenshotArgsError();
    const params = {
      ...(name === undefined ? {} : { name }),
      ...(viewportPath === undefined ? {} : { viewportPath }),
      afterRenderFrames,
    };
    const raw = await this.bridgeRequest(sessionId, "runtime.screenshot", params);
    const path = ownString(raw, "path", 4096); if (ownString(raw, "format", 16) !== "png") throw screenshotError();
    const claimedWidth = ownInteger(raw, "width", 1, 0x7fffffff); const claimedHeight = ownInteger(raw, "height", 1, 0x7fffffff); const claimedBytes = ownInteger(raw, "bytes", 1, 16 * 1024 * 1024); const renderFrame = ownInteger(raw, "renderFrame", 0, Number.MAX_SAFE_INTEGER);
    const viewport = validateRuntimeViewportPath(ownString(raw, "viewportPath", 1024));
    if (viewportPath !== undefined && viewport !== viewportPath) throw invalidBridge();
    const activeCamera = optionalOwn(raw, "activeCamera");
    if (activeCamera !== undefined && (typeof activeCamera !== "string" || !isRelativeSnapshotPath(activeCamera))) throw invalidBridge();
    try {
    const rootInput = resolve(owned.bridgeRoot); const rootStat = await this.screenshotLstat(rootInput); if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw screenshotError();
    const rawCandidate = isAbsolute(path) ? resolve(path) : resolve(rootInput, path); const rawStat = await this.screenshotLstat(rawCandidate);
    if (!rawStat.isFile() || rawStat.isSymbolicLink() || rawStat.nlink !== 1) throw screenshotError();
    const root = await realpath(rootInput); const absolutePath = await realpath(rawCandidate); const contained = relative(root, absolutePath);
    if (!contained || contained === ".." || contained.startsWith(`..${sep}`) || isAbsolute(contained)) throw screenshotError();
    const before = await this.screenshotLstat(absolutePath); if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size < 24 || before.size > 16 * 1024 * 1024 || before.size !== claimedBytes) throw screenshotError();
    const handle = await this.screenshotOpen(absolutePath, "r"); let bytes: Buffer;
    try { const opened = await handle.stat(); if (opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1 || opened.size !== before.size) throw screenshotError(); bytes = Buffer.alloc(opened.size); const read = await handle.read(bytes, 0, bytes.length, 0); const after = await handle.stat(); if (read.bytesRead !== bytes.length || after.dev !== opened.dev || after.ino !== opened.ino || after.nlink !== 1 || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) throw screenshotError(); } finally { await handle.close(); }
    if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) || bytes.toString("ascii", 12, 16) !== "IHDR") throw screenshotError();
    const width = bytes.readUInt32BE(16); const height = bytes.readUInt32BE(20); if (width !== claimedWidth || height !== claimedHeight || width === 0 || height === 0) throw screenshotError();
    return Object.freeze({ sessionId, path: contained.split(sep).join("/"), absolutePath, width, height, bytes: bytes.length, renderFrame, sha256: createHash("sha256").update(bytes).digest("hex"), format: "png" as const, viewportPath: viewport, ...(activeCamera === undefined ? {} : { activeCamera }) });
    } catch (error) { if (error instanceof GodotMcpError) throw error; throw screenshotError(); }
  }

  attachDap(sessionId: string, dap: RuntimeLifecycle): RuntimeSessionSnapshot {
    const owned = this.getOwned(sessionId, ["starting", "running", "debug_ready"]); owned.dap = dap as DapAttachment; if (owned.state !== "starting") owned.state = "debug_ready"; return snapshot(owned);
  }

  stop(sessionId: string): Promise<RuntimeStopResult> {
    if (this.stopWork) {
      if (this.stoppingId !== sessionId) return Promise.reject(invalidSession());
      return this.stopWork;
    }
    if (!this.owned && this.lastStopped?.sessionId === sessionId) return Promise.resolve(this.lastStopped);
    if (!this.owned || this.owned.id !== sessionId) return Promise.reject(invalidSession());
    return this.beginStop(this.owned);
  }

  async close(): Promise<void> {
    this.closing = true;
    try {
      if (this.launchWork) { try { await this.launchWork; } catch { /* launch owns failed-start cleanup */ } }
      if (this.owned) await this.stop(this.owned.id);
    } finally { if (!this.owned) this.stopMonitor(); this.closing = false; }
  }

  private async performLaunch(owned: OwnedSession, options: ProcessStartOptions, deadline?: number, verifyHealth = false): Promise<RuntimeSessionSnapshot> {
    try {
      owned.processAttempted = true;
      const starting = Promise.resolve(this.runner.start({ ...options, onOwner: childId => { owned.processChildId = childId; }, env: { ...options.env, GODOT_RUNTIME_TOKEN: owned.secret } }));
      if (deadline === undefined) owned.process = await starting;
      else {
        const late = deferredVoid();
        owned.lateCleanupPromise = late.promise;
        const finishLate = async (cleanupLate: () => Promise<void>) => {
          try { await cleanupLate(); }
          catch (error) { owned.lateCleanupError = redactRuntimeError(error, [owned.secret]); }
          finally {
            owned.lateCleanupPending = false;
            owned.lateCleanupPhase = undefined;
            late.resolve();
            if (owned.lateCleanupPromise === late.promise) owned.lateCleanupPromise = undefined;
            if (owned.operationPending) this.settleOperation(owned);
            if (owned.state === "failed" && !owned.process && !owned.bridge && owned.prepared.length === 0 && !owned.dap && !owned.lateCleanupError) this.clear(owned);
          }
        };
        try {
          owned.process = await beforeDeadline(starting, deadline,
            process => finishLate(async () => {
              owned.process = process;
              await this.stopOwnedProcess(owned, process.childId);
              await this.closePrepared(owned);
            }),
            () => finishLate(async () => {
              if (owned.process) {
                await this.stopOwnedProcess(owned, owned.process.childId);
              } else if (owned.processChildId) {
                await this.stopOwnedProcess(owned, owned.processChildId);
              }
              await this.closePrepared(owned);
            }),
            () => { owned.lateCleanupPending = true; owned.lateCleanupPhase = "start"; },
          );
          owned.lateCleanupPending = false;
          owned.lateCleanupPromise = undefined;
        } catch (error) {
          if (!isDeadlineError(error)) { owned.lateCleanupPending = false; owned.lateCleanupPhase = undefined; owned.lateCleanupPromise = undefined; late.resolve(); }
          throw error;
        }
      }
      if (this.owned !== owned || owned.state === "stopping") throw new Error("Runtime launch was cancelled during shutdown.");
      owned.state = owned.mode === "debug" && owned.dap ? "debug_ready" : "running";
      if (verifyHealth || owned.bridge) await this.healthCheck(owned.id);
      this.startMonitor(owned);
      return snapshot(owned);
    } catch (error) {
      const stopping = owned.state === "stopping";
      if (!stopping) owned.state = "failed";
      if (!stopping && owned.lateCleanupPending && isDeadlineError(error)) throw redactRuntimeError(error, [owned.secret]);
      const failures: unknown[] = [redactRuntimeError(error, [owned.secret])]; let processConfirmed = owned.process === undefined && owned.processChildId === undefined;
      if (!stopping) {
        try {
          if (owned.process) await this.stopOwnedProcess(owned, owned.process.childId);
          else if (owned.processChildId) await this.stopOwnedProcess(owned, owned.processChildId);
          processConfirmed = true;
        }
        catch (cleanupError) { failures.push(redactRuntimeError(cleanupError, [owned.secret])); processConfirmed = false; }
        const dapClosed = await cleanup(owned.dap, failures, value => redactRuntimeError(value, [owned.secret]));
        if (dapClosed) owned.dap = undefined;
        const bridgeClosed = await this.cleanupBridge(owned, failures);
        if (processConfirmed && dapClosed && bridgeClosed && await this.cleanupPrepared(owned, failures)) { /* retained state is cleared by closePrepared */ }
        if (processConfirmed && !owned.dap && !owned.bridge && owned.prepared.length === 0 && !owned.lateCleanupPending) this.clear(owned);
      }
      if (failures.length > 1) throw new AggregateError(failures, failures[0] instanceof Error ? failures[0].message : "Runtime launch failed.");
      throw failures[0];
    }
  }

  private async performIntegratedLaunch(owned: OwnedSession, prepare: RuntimePrepareCallback, debugAttach?: RuntimeDebugAttach): Promise<RuntimeSessionSnapshot> {
    const deadline = debugAttach ? Date.now() + Math.max(1, Math.min(60_000, debugAttach.timeoutMs)) : undefined;
    let prepared: RuntimePreparedLaunch | undefined;
    try {
      const preparing = Promise.resolve(prepare(owned.id, owned.secret, owner => this.registerPrepared(owned, owner)));
      if (deadline === undefined) prepared = await preparing;
      else {
        const late = deferredVoid();
        owned.lateCleanupPromise = late.promise;
        const finishLate = async (cleanupLate: () => Promise<void>) => {
          try { await cleanupLate(); }
          catch (error) { owned.lateCleanupError = redactRuntimeError(error, [owned.secret]); }
          finally {
            owned.lateCleanupPending = false;
            owned.lateCleanupPhase = undefined;
            late.resolve();
            if (owned.lateCleanupPromise === late.promise) owned.lateCleanupPromise = undefined;
            if (owned.operationPending) this.settleOperation(owned);
            if (owned.state === "failed" && !owned.process && !owned.bridge && owned.prepared.length === 0 && !owned.dap && !owned.lateCleanupError) this.clear(owned);
          }
        };
        try {
          prepared = await beforeDeadline(preparing, deadline,
            value => finishLate(async () => {
              this.registerPrepared(owned, value);
              if (owned.state !== "stopping") owned.state = "failed";
              await this.closePrepared(owned);
            }),
            () => finishLate(async () => {
              if (owned.state !== "stopping") owned.state = "failed";
              await this.closePrepared(owned);
            }),
            () => { owned.lateCleanupPending = true; owned.lateCleanupPhase = "prepare"; },
          );
          owned.lateCleanupPending = false;
          owned.lateCleanupPromise = undefined;
        } catch (error) {
          if (!isDeadlineError(error)) { owned.lateCleanupPending = false; owned.lateCleanupPhase = undefined; owned.lateCleanupPromise = undefined; late.resolve(); }
          throw error;
        }
      }
      this.registerPrepared(owned, prepared);
      if (this.owned !== owned || owned.state === "stopping") throw new Error("Runtime launch was cancelled during preparation.");
      if (this.owned !== owned) throw new Error("Runtime launch was cancelled before process start.");
      await this.performLaunch(owned, prepared.process, deadline);
      const connecting = Promise.resolve(prepared.connect());
      let connected: Awaited<ReturnType<RuntimePreparedLaunch["connect"]>>;
      const connectionDeadline = deadline ?? Date.now() + this.connectTimeoutMs;
      {
        const late = deferredVoid();
        owned.lateCleanupPromise = late.promise;
        const finishLate = async (cleanupLate: () => Promise<void>) => {
          try { await cleanupLate(); }
          catch (error) { owned.lateCleanupError = redactRuntimeError(error, [owned.secret]); }
          finally {
            owned.lateCleanupPending = false;
            owned.lateCleanupPhase = undefined;
            late.resolve();
            if (owned.lateCleanupPromise === late.promise) owned.lateCleanupPromise = undefined;
            if (owned.operationPending) this.settleOperation(owned);
            if (owned.state === "failed" && !owned.process && !owned.bridge && owned.prepared.length === 0 && !owned.dap && !owned.lateCleanupError) this.clear(owned);
          }
        };
        try {
          connected = await beforeDeadline(connecting,
            connectionDeadline,
            value => finishLate(async () => {
              this.registerBridge(owned, value);
              if (owned.state !== "stopping") owned.state = "failed";
              await this.closeBridge(owned);
            }),
            () => finishLate(async () => {
              if (owned.state !== "stopping") owned.state = "failed";
            }),
            () => { owned.lateCleanupPending = true; owned.lateCleanupPhase = "connect"; },
          );
          owned.lateCleanupPending = false;
          owned.lateCleanupPromise = undefined;
        } catch (error) {
          if (!isDeadlineError(error)) { owned.lateCleanupPending = false; owned.lateCleanupPhase = undefined; owned.lateCleanupPromise = undefined; late.resolve(); }
          throw error;
        }
      }
      if (this.owned !== owned || owned.state !== "running" || !owned.process?.running) {
        this.registerBridge(owned, connected);
        throw new Error("Runtime launch ended before bridge connection completed.");
      }
      this.registerBridge(owned, connected);
      await this.healthCheck(owned.id);
      if (debugAttach) {
        while (true) {
          const dap = this.dapFactory(); owned.dap = dap; const remaining = deadline! - Date.now();
          if (remaining <= 0) throw new GodotMcpError("timeout", "Debug launch deadline expired before DAP attachment.", "Increase timeoutMs or verify Godot runtime, bridge, and DAP startup.");
          try {
            const initialBreakpoints = await this.prepareInitialBreakpoints(debugAttach.initialBreakpoints);
            await beforeDeadline(Promise.resolve(dap.attach({ host: debugAttach.host, port: debugAttach.port, runtimeSessionId: owned.id, process: { pid: owned.process!.pid, startedAt: owned.process!.startedAt }, bridge: { transport: connected.transport }, ...(initialBreakpoints ? { initialBreakpoints } : {}), timeoutMs: remaining })), deadline!, () => dap.close());
            if (this.owned !== owned || owned.state !== "running" || !owned.process?.running) { await Promise.resolve(dap.close()).catch(() => undefined); throw new Error("Runtime launch ended before DAP attachment completed."); }
            break;
          } catch (error) {
            const remaining = deadline! - Date.now(); const retryable = /not_running|isn't one/i.test(error instanceof Error ? error.message : "") && remaining > 50;
            if (!retryable && remaining > 0 && dap.status.state === "degraded" && owned.process?.running && owned.bridge) { owned.state = "running"; throw degradedDap(owned, dap.status); }
            try { await Promise.resolve(dap.close()); if (owned.dap === dap) owned.dap = undefined; } catch (closeError) { throw new AggregateError([error, closeError], error instanceof Error ? error.message : "DAP attachment failed."); }
            if (!retryable) throw error;
            await new Promise(resolve => setTimeout(resolve, Math.min(50, Math.max(1, deadline! - Date.now()))));
          }
        }
        owned.state = "debug_ready";
      }
      return snapshot(owned);
    } catch (error) {
      const safeError = redactRuntimeError(error, [owned.secret]);
      if (owned.lateCleanupPending && isDeadlineError(safeError)) { this.stopMonitor(); if (owned.state !== "stopping") owned.state = "failed"; throw safeError; }
      if (owned.state === "running" && owned.process?.running && owned.bridge && owned.dap?.status.state === "degraded") throw safeError;
      if (owned.state === "stopping") throw safeError;
      if (this.owned === owned && owned.state !== "failed") {
        this.settleOperation(owned);
        try { await this.stop(owned.id); } catch (cleanupError) { throw new AggregateError([safeError, redactRuntimeError(cleanupError, [owned.secret])], safeError.message); }
      }
      throw safeError;
    }
  }

  private async stopOwnedProcess(owned: OwnedSession, childId: string): Promise<StopResult> {
    const result = await this.runner.stop(childId);
    owned.processStopConfirmed = true;
    owned.processStopResult = result;
    owned.process = undefined;
    owned.processChildId = undefined;
    return result;
  }

  private beginStop(owned: OwnedSession): Promise<RuntimeStopResult> {
    this.stopMonitor(); this.stoppingId = owned.id;
    const work = this.performStop(owned); this.stopWork = work;
    void work.finally(() => { if (this.stopWork === work) { this.stopWork = undefined; this.stoppingId = undefined; } }).catch(() => {});
    return work;
  }

  private async performStop(owned: OwnedSession): Promise<RuntimeStopResult> {
    owned.state = "stopping";
    if (owned.operationPending) await owned.operationSettled;
    const lateConnectPending = owned.lateCleanupPending && owned.lateCleanupPhase === "connect";
    let first: unknown; let result: StopResult | undefined = owned.processStopResult; let terminalExit = owned.process?.exit ?? result?.exit;
    const attempt = async (action: (() => void | Promise<void>) | undefined) => { if (!action) return true; try { await action(); return true; } catch (error) { first ??= redactRuntimeError(error, owned.secret ? [owned.secret] : []); return false; } };
    if (!lateConnectPending && owned.lateCleanupPending && owned.lateCleanupPromise) await owned.lateCleanupPromise;
    owned.lateCleanupError = undefined;
    let processConfirmed = owned.processStopConfirmed || (owned.process === undefined && owned.processChildId === undefined);
    await attempt(async () => {
      try {
        if (owned.processStopConfirmed) processConfirmed = true;
        else if (owned.process) {
          result = await this.stopOwnedProcess(owned, owned.process.childId);
          terminalExit ??= result?.exit;
          processConfirmed = true;
        } else if (owned.processChildId) {
          result = await this.stopOwnedProcess(owned, owned.processChildId);
          terminalExit ??= result?.exit;
          processConfirmed = true;
        } else if (owned.processAttempted && owned.prepared.length > 0 && !owned.processStopConfirmed) {
          processConfirmed = false;
          throw new Error("Exact ProcessRunner child ownership is not available; runtime staging remains retained for retry.");
        } else processConfirmed = true;
      } catch (error) { processConfirmed = false; throw error; }
    });
    const dapClosed = await attempt(owned.dap ? () => owned.dap!.close() : undefined);
    if (dapClosed) owned.dap = undefined;
    const bridgeClosed = await attempt(owned.bridge ? () => this.closeBridge(owned) : undefined);
    if (processConfirmed && !lateConnectPending && dapClosed && bridgeClosed && owned.prepared.length > 0) await attempt(() => this.closePrepared(owned));
    if (lateConnectPending) first ??= pendingConnectionCleanupError();
    terminalExit ??= result?.exit;
    const terminal: RuntimeStopResult = Object.freeze({ sessionId: owned.id, alreadyStopped: result?.alreadyStopped ?? true, graceful: result?.graceful ?? false, forced: result?.forced ?? false, ...(terminalExit ? { exit: terminalExit } : {}) });
    if (processConfirmed && !owned.dap && !owned.bridge && owned.prepared.length === 0 && !owned.lateCleanupPending && !owned.lateCleanupPromise && !lateConnectPending) { owned.secret = ""; this.lastStopped = terminal; this.clear(owned); }
    else { owned.state = "failed"; if (owned.process?.running) this.startMonitor(owned); }
    if (first) throw first;
    return terminal;
  }

  private startMonitor(owned: OwnedSession): void {
    this.stopMonitor();
    this.monitor = setInterval(() => {
      if (this.owned === owned && owned.process && !owned.process.running && !this.stopWork) {
        owned.state = "failed";
        this.stopMonitor();
        owned.diagnostics.push({ severity: "error", component: "process", operation: "monitor", code: "natural_exit" });
        if (!(owned.lateCleanupPending && owned.lateCleanupPhase === "connect")) void this.cleanupAfterNaturalExit(owned);
      }
    }, this.monitorMs);
    this.monitor.unref?.();
  }

  private async cleanupAfterNaturalExit(owned: OwnedSession): Promise<void> {
    const failures: unknown[] = [];
    const dapClosed = await cleanup(owned.dap, failures, value => redactRuntimeError(value, [owned.secret]));
    if (dapClosed) owned.dap = undefined;
    await this.cleanupBridge(owned, failures);
    if (failures.length > 0) owned.diagnostics.push({ severity: "error", component: "session", operation: "natural_exit_cleanup", code: "cleanup_failed" });
  }

  private stopMonitor(): void { if (this.monitor) clearInterval(this.monitor); this.monitor = undefined; }

  private registerBridge(owned: OwnedSession, connected: Awaited<ReturnType<RuntimePreparedLaunch["connect"]>>): void {
    if (owned.bridge) throw runtimeError("A runtime bridge is already attached to this session.", "Stop the active runtime session before attaching a different bridge.");
    owned.bridge = { resource: connected.attachment, inFlight: undefined, closed: false };
    owned.bridgeRoot = connected.root;
    owned.bridgeTransport = connected.transport;
  }

  private closeBridge(owned: OwnedSession): Promise<void> {
    const cleanup = owned.bridge;
    if (!cleanup) return Promise.resolve();
    if (cleanup.closed) {
      owned.bridge = undefined;
      owned.bridgeRoot = undefined;
      owned.bridgeTransport = undefined;
      return Promise.resolve();
    }
    if (!cleanup.inFlight) {
      const inFlight = Promise.resolve().then(async () => {
        try { await cleanup.resource.cancelPending?.(new Error("Runtime session stopping.")); } catch { /* cancellation is advisory; close remains mandatory */ }
        await cleanup.resource.close();
      }).then(() => {
        cleanup.closed = true;
        if (owned.bridge === cleanup) {
          owned.bridge = undefined;
          owned.bridgeRoot = undefined;
          owned.bridgeTransport = undefined;
        }
      }, error => {
        cleanup.inFlight = undefined;
        throw error;
      });
      cleanup.inFlight = inFlight;
    }
    return cleanup.inFlight;
  }

  private async cleanupBridge(owned: OwnedSession, failures: unknown[]): Promise<boolean> {
    if (!owned.bridge) return true;
    try { await this.closeBridge(owned); return true; }
    catch (error) { failures.push(redactRuntimeError(error, [owned.secret])); return false; }
  }

  private registerPrepared(owned: OwnedSession, resource: RuntimeLifecycle | undefined): void {
    if (!resource || owned.closedPrepared.has(resource) || owned.prepared.some(cleanup => cleanup.resource === resource)) return;
    owned.prepared.push({ resource, inFlight: undefined, closed: false });
  }

  private async closePrepared(owned: OwnedSession): Promise<void> {
    let first: unknown;
    for (const cleanup of [...owned.prepared]) {
      if (!owned.prepared.includes(cleanup)) continue;
      try { await this.closePreparedResource(owned, cleanup); }
      catch (error) { first ??= error; }
    }
    if (first) throw first;
  }

  private closePreparedResource(owned: OwnedSession, cleanup: OwnedCleanup): Promise<void> {
    if (cleanup.closed) {
      const index = owned.prepared.indexOf(cleanup);
      if (index >= 0) owned.prepared.splice(index, 1);
      return Promise.resolve();
    }
    if (!cleanup.inFlight) {
      const inFlight = Promise.resolve().then(() => cleanup.resource.close()).then(() => {
        cleanup.closed = true;
        owned.closedPrepared.add(cleanup.resource);
        const index = owned.prepared.indexOf(cleanup);
        if (index >= 0) owned.prepared.splice(index, 1);
      }, error => {
        cleanup.inFlight = undefined;
        throw error;
      });
      cleanup.inFlight = inFlight;
    }
    return cleanup.inFlight;
  }

  private async cleanupPrepared(owned: OwnedSession, failures: unknown[]): Promise<boolean> {
    if (owned.prepared.length === 0) return true;
    try { await this.closePrepared(owned); return owned.prepared.length === 0; }
    catch (error) { failures.push(redactRuntimeError(error, [owned.secret])); return false; }
  }

  private getOwned(id: string, states: readonly RuntimeSessionState[]): OwnedSession {
    const owned = this.owned;
    if (!owned || owned.id !== id || !states.includes(owned.state)) throw invalidSession();
    return owned;
  }

  private getDebug(id: string): OwnedSession { const owned = this.getOwned(id, ["running", "debug_ready"]); if (!owned.process?.running) throw invalidSession(); if (!owned.dap || owned.state !== "debug_ready" || owned.dap.status.state === "degraded" || owned.dap.status.state === "exited" || owned.dap.status.state === "disconnected") throw new GodotMcpError("not_connected", "Godot debug adapter session is unavailable.", "Use runtime bridge tools with this active session or stop it before launching another debug session.", owned.dap?.status.degradation); return owned; }
  private async prepareInitialBreakpoints(groups: RuntimeDebugAttach["initialBreakpoints"]): Promise<DapBreakpointGroup[] | undefined> { if (!groups) return undefined; return Promise.all(groups.map(async group => { const path = await this.containedSource(group.path); return { source: { path, name: basename(path), checksums: [] }, breakpoints: group.lines.map(line => ({ line })) }; })); }
  private async containedSource(path: string): Promise<string> {
    if (!this.projectPath || isAbsolute(path) || path.includes("\\") || path.split("/").some(part => part === "" || part === "." || part === "..")) throw new GodotMcpError("invalid_args", "Debug source path is outside the configured project.", "Pass a contained project-relative .gd path.");
    try { const root = await realpath(this.projectPath); const candidate = await realpath(resolve(root, ...path.split("/"))); const contained = relative(root, candidate); const stat = await lstat(candidate); if (!contained || contained === ".." || contained.startsWith(`..${sep}`) || isAbsolute(contained) || !stat.isFile() || stat.isSymbolicLink() || !candidate.endsWith(".gd")) throw new Error("denied"); return candidate; }
    catch { throw new GodotMcpError("invalid_args", "Debug source path is outside the configured project or is not a canonical GDScript file.", "Pass an existing contained project-relative .gd path."); }
  }

  private createOwned(mode: RuntimeMode, integrated: boolean): OwnedSession {
    let resolveOperation!: () => void;
    const operationSettled = new Promise<void>(resolve => { resolveOperation = resolve; });
    return { id: this.sessionId(), secret: this.secret(), mode, integrated, state: "starting", process: undefined, processChildId: undefined, processAttempted: false, processStopConfirmed: false, processStopResult: undefined, bridge: undefined, prepared: [], closedPrepared: new WeakSet(), lateCleanupPending: false, lateCleanupPhase: undefined, lateCleanupPromise: undefined, lateCleanupError: undefined, operationPending: true, operationSettled, resolveOperation, bridgeRoot: undefined, bridgeTransport: undefined, dap: undefined, diagnostics: new DiagnosticRing() };
  }

  private settleOperation(owned: OwnedSession): void {
    if (!owned.operationPending) return;
    owned.operationPending = false;
    owned.resolveOperation();
  }

  private clear(owned: OwnedSession): void {
    if (owned.operationPending) return;
    this.stopMonitor();
    owned.secret = ""; owned.bridge = undefined; owned.prepared = []; owned.closedPrepared = new WeakSet(); owned.lateCleanupPending = false; owned.lateCleanupPromise = undefined; owned.lateCleanupError = undefined; owned.bridgeRoot = undefined; owned.bridgeTransport = undefined; owned.dap = undefined; owned.process = undefined; owned.processChildId = undefined; owned.processStopResult = undefined;
    if (this.owned === owned) this.owned = undefined;
  }

  private getBridge(id: string): OwnedSession { const owned = this.getOwned(id, ["running", "debug_ready"]); if (!owned.process?.running) throw invalidSession(); if (!owned.bridge) throw new GodotMcpError("not_connected", "The runtime bridge is unavailable.", "Launch a new runtime session and wait for bridge attachment."); return owned; }
  private async bridgeRequest(id: string, method: string, params: unknown): Promise<unknown> {
    const owned = this.getBridge(id);
    try {
      const result = await owned.bridge!.resource.request<unknown>(id, method, params, 5000);
      const error = optionalOwn(result, "error");
      if (typeof error === "string") throw remoteBridgeError();
      return result;
    } catch (error) {
      return this.failBridge(owned, method, error);
    }
  }

  private failBridge(owned: OwnedSession, operation: string, error: unknown): never {
    const classified = classifyBridgeError(error, owned.bridgeTransport);
    owned.diagnostics.push({
      severity: "error",
      component: "bridge",
      operation,
      code: classified.code,
      ...(owned.bridgeTransport ? { transport: owned.bridgeTransport } : {}),
      retryable: classified.retryable,
    });
    const data = Object.freeze({ bridgeCode: classified.code });
    if (classified.code === "deadline_exceeded") throw new GodotMcpError("timeout", "The runtime bridge request failed.", "Launch a new runtime session if the bridge is no longer connected.", data);
    if (classified.code === "transport_closed") throw new GodotMcpError("not_connected", "The runtime bridge request failed.", "Launch a new runtime session if the bridge is no longer connected.", data);
    if (classified.code === "remote_rejected") throw new GodotMcpError("godot_error", "The runtime bridge operation failed.", "Check the running scene and retry with valid runtime values.", data);
    if (classified.code === "response_schema_invalid") throw new GodotMcpError("godot_error", "Runtime bridge returned an invalid response.", "Launch a new runtime session with compatible bridge resources.", data);
    throw new GodotMcpError("godot_error", "The runtime bridge request failed.", "Launch a new runtime session with compatible bridge resources.", data);
  }
}

function snapshot(owned: OwnedSession): RuntimeSessionSnapshot {
  const raw = owned.dap?.status?.capabilities;
  const capabilities = raw ? Object.freeze({ supportsConfigurationDoneRequest: raw.supportsConfigurationDoneRequest === true, supportsTerminateRequest: raw.supportsTerminateRequest === true, supportsVariablePaging: raw.supportsVariablePaging === true }) : undefined;
  return Object.freeze({ id: owned.id, mode: owned.mode, state: owned.state as RuntimeSessionSnapshot["state"], ...(owned.process ? { pid: owned.process.pid, startedAt: owned.process.startedAt } : {}), ...(owned.bridgeTransport ? { bridgeTransport: owned.bridgeTransport } : {}), ...(capabilities ? { capabilities } : {}) });
}
function redactRuntimeSecret(value: string, secret: string): string { return secret.length > 0 ? value.replaceAll(secret, "[redacted]") : value; }
function invalidSession() { return new GodotMcpError("invalid_args", "Unknown, stale, or unavailable runtime session.", "Pass the active session ID and retry only while that session is running."); }
function runtimeError(message: string, hint: string) { return new GodotMcpError("godot_error", message, hint); }
function validatePhysicsProbeRequest(probe: RuntimePhysicsProbe): void {
  if (!probe || typeof probe !== "object" || Array.isArray(probe)) throw invalidPhysicsProbeArgs();
  const value = probe as Record<string, unknown>;
  if (value.type === "ray") {
    validatePhysicsVector(value.from); validatePhysicsVector(value.to);
    const from = value.from as RuntimePhysicsVector3; const to = value.to as RuntimePhysicsVector3;
    if (Math.hypot(to.x - from.x, to.y - from.y, to.z - from.z) > 10_000) throw invalidPhysicsProbeArgs();
    validatePhysicsCollisionMask(value.collision_mask);
    const exclude = value.exclude ?? [];
    if (!Array.isArray(exclude) || exclude.length > 32 || exclude.some(path => typeof path !== "string" || !isRelativeSnapshotPath(path))) throw invalidPhysicsProbeArgs();
    return;
  }
  if (value.type === "overlap_box") {
    validatePhysicsTransform(value.transform); validatePhysicsVector(value.half_extents); validatePhysicsCollisionMask(value.collision_mask);
    const halfExtents = value.half_extents as RuntimePhysicsVector3;
    if ([halfExtents.x, halfExtents.y, halfExtents.z].some(component => component < 0.01 || component > 1000)) throw invalidPhysicsProbeArgs();
    return;
  }
  if (value.type === "body_state" && typeof value.path === "string" && isRelativeSnapshotPath(value.path)) return;
  throw invalidPhysicsProbeArgs();
}
function validatePhysicsVector(value: unknown): asserts value is RuntimePhysicsVector3 {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidPhysicsProbeArgs();
  const record = value as Record<string, unknown>;
  if (record.type !== "Vector3" || typeof record.x !== "number" || !Number.isFinite(record.x) || typeof record.y !== "number" || !Number.isFinite(record.y) || typeof record.z !== "number" || !Number.isFinite(record.z)) throw invalidPhysicsProbeArgs();
}
function validatePhysicsTransform(value: unknown): asserts value is RuntimePhysicsTransform3D {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidPhysicsProbeArgs();
  const record = value as Record<string, unknown>; const basis = record.basis;
  if (record.type !== "Transform3D" || !basis || typeof basis !== "object" || Array.isArray(basis)) throw invalidPhysicsProbeArgs();
  const basisRecord = basis as Record<string, unknown>;
  validatePhysicsVector(basisRecord.x); validatePhysicsVector(basisRecord.y); validatePhysicsVector(basisRecord.z); validatePhysicsVector(record.origin);
}
function validatePhysicsCollisionMask(value: unknown): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 0xffffffff)) throw invalidPhysicsProbeArgs();
}
function normalizePhysicsProbeResult(sessionId: string, raw: unknown): unknown {
  const hit = optionalOwn(raw, "hit");
  if (hit !== undefined) {
    const output: Record<string, unknown> = { sessionId, hit: ownBoolean(raw, "hit") };
    if (output.hit) {
      output.point = normalizePhysicsVector(optionalOwn(raw, "point"));
      output.normal = normalizePhysicsVector(optionalOwn(raw, "normal"));
      output.collider_class = ownString(raw, "collider_class", 256);
      output.collider_instance_id = ownInteger(raw, "collider_instance_id", 1, Number.MAX_SAFE_INTEGER);
      const path = optionalOwn(raw, "collider_path");
      if (path !== undefined) { if (typeof path !== "string" || !isRelativeSnapshotPath(path)) throw invalidBridge(); output.collider_path = path; }
      output.shape_index = ownInteger(raw, "shape_index", 0, 0x7fffffff);
    }
    return Object.freeze(output);
  }
  const rawResults = optionalOwn(raw, "results");
  if (rawResults !== undefined) {
    const results = ownArray(raw, "results").slice(0, 32).map(normalizePhysicsCollider);
    return Object.freeze({ sessionId, results: Object.freeze(results) });
  }
  const shapes = ownArray(raw, "shapes").slice(0, 32).map(normalizePhysicsShape);
  return Object.freeze({
    sessionId,
    collision_layer: ownInteger(raw, "collision_layer", 0, 0xffffffff),
    collision_mask: ownInteger(raw, "collision_mask", 0, 0xffffffff),
    shapes: Object.freeze(shapes),
  });
}
function normalizePhysicsVector(value: unknown): Readonly<RuntimePhysicsVector3> {
  if (!value || typeof value !== "object" || Array.isArray(value) || optionalOwn(value, "type") !== "Vector3") throw invalidBridge();
  return Object.freeze({ type: "Vector3", x: snapshotNumber(value, "x"), y: snapshotNumber(value, "y"), z: snapshotNumber(value, "z") });
}
function normalizePhysicsTransform(value: unknown): Readonly<RuntimePhysicsTransform3D> {
  if (!value || typeof value !== "object" || Array.isArray(value) || optionalOwn(value, "type") !== "Transform3D") throw invalidBridge();
  const basis = ownRecord(value, "basis");
  return Object.freeze({ type: "Transform3D", basis: Object.freeze({ x: normalizePhysicsVector(optionalOwn(basis, "x")), y: normalizePhysicsVector(optionalOwn(basis, "y")), z: normalizePhysicsVector(optionalOwn(basis, "z")) }), origin: normalizePhysicsVector(optionalOwn(value, "origin")) });
}
function normalizePhysicsCollider(value: unknown): Readonly<Record<string, unknown>> {
  const output: Record<string, unknown> = { collider_class: ownString(value, "collider_class", 256), collider_instance_id: ownInteger(value, "collider_instance_id", 1, Number.MAX_SAFE_INTEGER) };
  const path = optionalOwn(value, "collider_path");
  if (path !== undefined) { if (typeof path !== "string" || !isRelativeSnapshotPath(path)) throw invalidBridge(); output.collider_path = path; }
  return Object.freeze(output);
}
function normalizePhysicsShape(value: unknown): Readonly<Record<string, unknown>> {
  const transform = optionalOwn(value, "transform");
  return Object.freeze({ shape_type: ownString(value, "shape_type", 256), disabled: ownBoolean(value, "disabled"), ...(transform === undefined ? {} : { transform: normalizePhysicsTransform(transform) }) });
}
function invalidPhysicsProbeArgs() { return new GodotMcpError("invalid_args", "Runtime physics probe request is invalid.", "Pass a bounded ray, overlap_box, or body_state query with finite contained values."); }
function degradedDap(owned: OwnedSession, status: DapClientStatus) { return new GodotMcpError("not_connected", "Godot debug adapter attachment failed; the process and runtime bridge remain active.", "Use the returned sessionId with runtime bridge, output, or stop tools.", Object.freeze({ sessionId: owned.id, state: "running", pid: owned.process!.pid, ...(owned.bridgeTransport ? { bridgeTransport: owned.bridgeTransport } : {}), ...(status.degradation ? { degradation: status.degradation } : {}) })); }
async function cleanup(value: RuntimeLifecycle | undefined, failures: unknown[], redact: (error: unknown) => Error = error => error instanceof Error ? error : new Error(String(error))): Promise<boolean> { if (!value) return true; try { await value.close(); return true; } catch (error) { failures.push(redact(error)); return false; } }
function optionalOwn(value: unknown, key: string): unknown { if (!value || typeof value !== "object") return undefined; let descriptor: PropertyDescriptor | undefined; try { descriptor = Object.getOwnPropertyDescriptor(value, key); } catch { throw invalidBridge(); } if (!descriptor) return undefined; if (!("value" in descriptor)) throw invalidBridge(); return descriptor.value; }
function normalizeBreakpoint(value: unknown): Readonly<Record<string, unknown>> {
  const verified = optionalOwn(value, "verified"); if (typeof verified !== "boolean") throw invalidBridge();
  const output: Record<string, unknown> = { verified };
  for (const key of ["id", "line", "column", "endLine", "endColumn"] as const) { const item = optionalOwn(value, key); if (item !== undefined) { if (!Number.isSafeInteger(item) || (item as number) < (key === "id" ? 0 : 1) || (item as number) > 0x7fffffff) throw invalidBridge(); output[key] = item; } }
  const offset = optionalOwn(value, "offset"); if (offset !== undefined) { if (!Number.isSafeInteger(offset)) throw invalidBridge(); output.offset = offset; }
  for (const key of ["message", "instructionReference"] as const) { const item = optionalOwn(value, key); if (item !== undefined) { if (typeof item !== "string" || Buffer.byteLength(item, "utf8") > 8192) throw invalidBridge(); output[key] = item; } }
  return Object.freeze(output);
}
function ownValue(value: unknown, key: string): unknown { const result = optionalOwn(value, key); if (result === undefined) throw invalidBridge(); return result; }
function ownString(value: unknown, key: string, maximum: number): string { const result = ownValue(value, key); if (typeof result !== "string" || Buffer.byteLength(result, "utf8") > maximum) throw invalidBridge(); return result; }
function ownBoolean(value: unknown, key: string): boolean { const result = ownValue(value, key); if (typeof result !== "boolean") throw invalidBridge(); return result; }
function ownInteger(value: unknown, key: string, minimum: number, maximum: number): number { const result = ownValue(value, key); if (!Number.isSafeInteger(result) || (result as number) < minimum || (result as number) > maximum) throw invalidBridge(); return result as number; }
function ownArray(value: unknown, key: string): unknown[] { const result = ownValue(value, key); let descriptors: Record<string, PropertyDescriptor>; try { if (!Array.isArray(result)) throw invalidBridge(); descriptors = Object.getOwnPropertyDescriptors(result) as Record<string, PropertyDescriptor>; } catch { throw invalidBridge(); } const length = descriptors.length; if (!length || !("value" in length) || !Number.isInteger(length.value) || length.value < 0 || length.value > 1000) throw invalidBridge(); const output: unknown[] = []; for (let index = 0; index < length.value; index++) { const descriptor = descriptors[String(index)]; if (!descriptor || !("value" in descriptor)) throw invalidBridge(); output.push(descriptor.value); } return output; }
function ownRecord(value: unknown, key: string): object { const result = ownValue(value, key); if (!result || typeof result !== "object" || Array.isArray(result)) throw invalidBridge(); return result; }
function validateSnapshotRequest(nodes: readonly RuntimeSnapshotNodeInput[]): void {
  if (!Array.isArray(nodes) || nodes.length > 16) throw invalidSnapshotArgs();
  for (const node of nodes) {
    if (!node || typeof node !== "object" || Array.isArray(node) || typeof node.path !== "string" || !isRelativeSnapshotPath(node.path) || !Array.isArray(node.fields) || node.fields.length > 16) throw invalidSnapshotArgs();
    for (const field of node.fields) if (typeof field !== "string" || field.length === 0 || Buffer.byteLength(field, "utf8") > 256) throw invalidSnapshotArgs();
  }
}
function isRelativeSnapshotPath(path: string): boolean {
  if (path.length === 0 || Buffer.byteLength(path, "utf8") > 1024 || path.startsWith("/") || path.includes("\\") || path.includes(":")) return false;
  if (path === ".") return true;
  return path.split("/").every(part => part.length > 0 && part !== "." && part !== "..");
}
function normalizeSnapshotValue(value: unknown): unknown {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") { if (!Number.isFinite(value)) throw invalidBridge(); return value; }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidBridge();
  const type = optionalOwn(value, "type");
  if (type === "Vector3") return Object.freeze({ type: "Vector3", x: snapshotNumber(value, "x"), y: snapshotNumber(value, "y"), z: snapshotNumber(value, "z") });
  if (type === "Transform3D") {
    const basis = ownRecord(value, "basis");
    return Object.freeze({ type: "Transform3D", basis: Object.freeze({ x: snapshotVector3(optionalOwn(basis, "x")), y: snapshotVector3(optionalOwn(basis, "y")), z: snapshotVector3(optionalOwn(basis, "z")) }), origin: snapshotVector3(optionalOwn(value, "origin")) });
  }
  throw invalidBridge();
}
function snapshotVector3(value: unknown): Readonly<{ type: "Vector3"; x: number; y: number; z: number }> {
  if (!value || typeof value !== "object" || Array.isArray(value) || optionalOwn(value, "type") !== "Vector3") throw invalidBridge();
  return Object.freeze({ type: "Vector3", x: snapshotNumber(value, "x"), y: snapshotNumber(value, "y"), z: snapshotNumber(value, "z") });
}
function snapshotNumber(value: unknown, key: string): number { const number = optionalOwn(value, key); if (typeof number !== "number" || !Number.isFinite(number)) throw invalidBridge(); return number; }
function validateRuntimeViewportPath(path: string): string { if (!isRelativeSnapshotPath(path)) throw invalidBridge(); return path; }
function snapshotFieldAllowed(className: string, field: string): boolean {
  if (NODE3D_SNAPSHOT_FIELDS.has(field) && (className === "Node3D" || className.endsWith("3D"))) return true;
  if (CHARACTER_BODY_3D_SNAPSHOT_FIELDS.has(field) && className === "CharacterBody3D") return true;
  if (COLLISION_OBJECT_3D_SNAPSHOT_FIELDS.has(field) && COLLISION_OBJECT_3D_CLASSES.has(className)) return true;
  return field === "disabled" && className === "CollisionShape3D";
}
const NODE3D_SNAPSHOT_FIELDS = new Set(["position", "rotation", "scale", "global_position", "global_rotation"]);
const CHARACTER_BODY_3D_SNAPSHOT_FIELDS = new Set(["velocity", "up_direction", "motion_mode", "is_on_floor"]);
const COLLISION_OBJECT_3D_SNAPSHOT_FIELDS = new Set(["collision_layer", "collision_mask"]);
const COLLISION_OBJECT_3D_CLASSES = new Set(["CollisionObject3D", "CharacterBody3D", "StaticBody3D", "RigidBody3D", "Area3D", "AnimatableBody3D", "PhysicalBone3D", "VehicleBody3D"]);
function cloneJson(value: unknown, seen = new Set<object>(), depth = 0): unknown { if (depth > 16) throw invalidBridge(); if (value === null || typeof value === "boolean" || typeof value === "string") return value; if (typeof value === "number" && Number.isFinite(value)) return value; if (!value || typeof value !== "object" || seen.has(value)) throw invalidBridge(); seen.add(value); try { let array: boolean; try { array = Array.isArray(value); } catch { throw invalidBridge(); } if (array) return Object.freeze(ownArray({ value }, "value").map(item => cloneJson(item, seen, depth + 1))); let descriptors: PropertyDescriptorMap; try { descriptors = Object.getOwnPropertyDescriptors(value); } catch { throw invalidBridge(); } const output: Record<string, unknown> = Object.create(null); for (const [key, descriptor] of Object.entries(descriptors)) if (descriptor.enumerable) { if (!("value" in descriptor)) throw invalidBridge(); output[key] = cloneJson(descriptor.value, seen, depth + 1); } return Object.freeze(output); } finally { seen.delete(value); } }
function invalidBridge(code: "response_schema_invalid" | "artifact_integrity_failed" = "response_schema_invalid") { return new GodotMcpError("godot_error", "Runtime bridge returned an invalid response.", "Launch a new runtime session with compatible bridge resources.", Object.freeze({ bridgeCode: code })); }
function remoteBridgeError() { return Object.assign(new Error("Runtime bridge remote rejection."), { bridgeCode: "remote_rejection", retryable: false }); }
function invalidSnapshotArgs() { return new GodotMcpError("invalid_args", "Runtime snapshot request is invalid.", "Pass at most 16 relative node paths with at most 16 field names per node."); }
function validateWaitPhysicsFrames(frames: number): void { if (!Number.isSafeInteger(frames) || frames < 1 || frames > 240) throw new GodotMcpError("invalid_args", "Runtime physics wait is invalid.", "Pass a whole number of physics frames from 1 to 240."); }
function screenshotArgsError() { return new GodotMcpError("invalid_args", "Runtime screenshot request is invalid.", "Pass a contained viewportPath and afterRenderFrames from 0 to 3."); }
function screenshotError() { return new GodotMcpError("godot_error", "Runtime screenshot verification failed.", "Capture again in a healthy session and ensure the session artifact directory is unchanged."); }
function deadlineError() { return new GodotMcpError("timeout", "Debug launch deadline expired before launch completed.", "Increase timeoutMs or verify Godot runtime, bridge, and DAP startup."); }
function boundedTimeout(value: number | undefined, fallback: number): number { if (value === undefined || Number.isNaN(value)) return fallback; return Math.max(1, Math.min(60_000, value)); }
function pendingConnectionCleanupError() { return new GodotMcpError("godot_error", "Runtime connection cleanup is still pending.", "Retry stop after the timed-out runtime connection settles."); }
function isDeadlineError(error: unknown): boolean { return error instanceof GodotMcpError && error.code === "timeout"; }
interface DeferredVoid { promise: Promise<void>; resolve: () => void }
function deferredVoid(): DeferredVoid { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function beforeDeadline<T>(work: Promise<T>, deadline: number, cleanupLate: (value: T) => void | Promise<void>, cleanupLateReject?: (error: unknown) => void | Promise<void>, onTimeout?: () => void): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) { onTimeout?.(); void work.then(value => cleanupLate(value), error => cleanupLateReject?.(error)).catch(() => undefined); throw deadlineError(); }
  let timeout: ReturnType<typeof setTimeout> | undefined; let timedOut = false;
  const expiry = new Promise<never>((_, reject) => { timeout = setTimeout(() => { timedOut = true; onTimeout?.(); reject(deadlineError()); }, remaining); });
  try { return await Promise.race([work, expiry]); }
  catch (error) { if (timedOut) void work.then(value => cleanupLate(value), lateError => cleanupLateReject?.(lateError)).catch(() => undefined); throw error; }
  finally { if (timeout) clearTimeout(timeout); }
}
