import type { Readable } from "node:stream";
import type { EventEmitter } from "node:events";
import { once } from "node:events";
import { createServer } from "node:net";
import { cp, lstat, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { tmpdir } from "node:os";

export interface OutputCapture {
  diagnostics(): string;
  dispose(): void;
}

export async function runCleanupSteps(primaryFailure: unknown, steps: Array<() => Promise<void>>): Promise<void> {
  let firstCleanupFailure: unknown;
  for (const step of steps) { try { await step(); } catch (error) { firstCleanupFailure ??= error; } }
  if (firstCleanupFailure === undefined) return;
  if (primaryFailure instanceof Error) {
    primaryFailure.message += `\nCleanup failure: ${firstCleanupFailure instanceof Error ? firstCleanupFailure.message : String(firstCleanupFailure)}`;
    return;
  }
  throw firstCleanupFailure;
}

export async function closeAllInOrder(steps: Array<() => Promise<void>>): Promise<void> { return runCleanupSteps(undefined, steps); }

export interface CleanupOwner { defer(step: () => void | Promise<void>): void; close(): Promise<void> }

export async function acquireWithCleanup<T>(setup: (owner: CleanupOwner) => Promise<T>): Promise<T> {
  const steps: Array<() => Promise<void>> = []; let closed = false;
  const owner: CleanupOwner = {
    defer(step) { if (closed) throw new Error("Cleanup ownership is already closed."); steps.unshift(async () => { await step(); }); },
    async close() { if (closed) return; closed = true; await runCleanupSteps(undefined, steps); },
  };
  try { return await setup(owner); }
  catch (error) { await runCleanupSteps(error, steps); closed = true; throw error; }
}

const ISOLATED_PROJECT_PREFIX = "robogodot-phase4-";

async function canonicalStagingRoot(): Promise<string> {
  const stagingRoot = await realpath(tmpdir());
  assertDirectory(stagingRoot, await lstat(stagingRoot), "Temporary staging root");
  return stagingRoot;
}

function sourceRelativePath(sourceRoot: string, candidate: string): string {
  const value = relative(sourceRoot, candidate);
  return value === "" ? "." : value.split(/[\\\\/]/).join("/");
}

async function assertNoSourceSymlinks(sourceRoot: string, candidate: string): Promise<void> {
  const entry = await lstat(candidate);
  if (entry.isSymbolicLink()) throw new Error(`Unsafe source project symlink at ${sourceRelativePath(sourceRoot, candidate)}.`);
  if (!entry.isDirectory()) return;
  for (const name of await readdir(candidate)) await assertNoSourceSymlinks(sourceRoot, join(candidate, name));
}

export async function createIsolatedGodotProject(sourceRoot: string): Promise<string> {
  const sourceEntry = await lstat(sourceRoot);
  assertDirectory(sourceRoot, sourceEntry, "Source project root");
  await assertNoSourceSymlinks(sourceRoot, sourceRoot);
  const stagingRoot = await canonicalStagingRoot();
  const created = await mkdtemp(join(stagingRoot, ISOLATED_PROJECT_PREFIX));
  try {
    const destination = await realpath(created);
    await cp(sourceRoot, destination, {
      recursive: true,
      filter: async (candidate) => {
        const entry = await lstat(candidate);
        if (entry.isSymbolicLink()) throw new Error(`Unsafe source project symlink at ${sourceRelativePath(sourceRoot, candidate)}.`);
        return !sourceRelativePath(sourceRoot, candidate).split("/").includes(".godot");
      },
    });
    await assertNoSourceSymlinks(destination, destination);
    return destination;
  } catch (error) {
    await rm(created, { recursive: true, force: true }); throw error;
  }
}

function isContainedPath(root: string, candidate: string): boolean {
  const child = relative(root, candidate);
  return child !== "" && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

async function lstatIfPresent(path: string): Promise<Awaited<ReturnType<typeof lstat>> | undefined> {
  try { return await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function assertDirectory(path: string, entry: Awaited<ReturnType<typeof lstat>>, label: string): void {
  if (entry.isSymbolicLink()) throw new Error(`${label} must not be a symlink.`);
  if (!entry.isDirectory()) throw new Error(`${label} must be a directory.`);
}

/** Install the test addon only after every mutable destination is verified beneath the isolated root. */
export async function installAddonIntoIsolatedProject(sourceAddon: string, isolatedProjectPath: string): Promise<{ projectPath: string; addonPath: string }> {
  const rootEntry = await lstat(isolatedProjectPath);
  assertDirectory(isolatedProjectPath, rootEntry, "Isolated project root");
  const projectPath = await realpath(isolatedProjectPath);
  assertDirectory(projectPath, await lstat(projectPath), "Resolved isolated project root");

  const sourceEntry = await lstat(sourceAddon);
  assertDirectory(sourceAddon, sourceEntry, "Addon source");
  const sourcePath = await realpath(sourceAddon);
  assertDirectory(sourcePath, await lstat(sourcePath), "Resolved addon source");

  const addonsPath = join(projectPath, "addons");
  let addonsEntry = await lstatIfPresent(addonsPath);
  if (!addonsEntry) {
    try { await mkdir(addonsPath); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    addonsEntry = await lstat(addonsPath);
  }
  assertDirectory(addonsPath, addonsEntry, "Isolated project addons path");
  const resolvedAddonsPath = await realpath(addonsPath);
  if (!isContainedPath(projectPath, resolvedAddonsPath)) throw new Error("Resolved isolated project addons path must remain beneath the isolated project root.");
  assertDirectory(resolvedAddonsPath, await lstat(resolvedAddonsPath), "Resolved isolated project addons path");

  const addonPath = join(resolvedAddonsPath, basename(sourcePath));
  if (!isContainedPath(projectPath, addonPath)) throw new Error("Addon destination must remain beneath the isolated project root.");
  const existingAddon = await lstatIfPresent(addonPath);
  if (existingAddon) {
    assertDirectory(addonPath, existingAddon, "Addon destination");
    const resolvedAddonPath = await realpath(addonPath);
    if (!isContainedPath(projectPath, resolvedAddonPath)) throw new Error("Resolved addon destination must remain beneath the isolated project root.");
    assertDirectory(resolvedAddonPath, await lstat(resolvedAddonPath), "Resolved addon destination");
  }

  await cp(sourcePath, addonPath, { recursive: true });
  const installedAddon = await lstat(addonPath);
  assertDirectory(addonPath, installedAddon, "Installed addon destination");
  const resolvedInstalledAddon = await realpath(addonPath);
  if (!isContainedPath(projectPath, resolvedInstalledAddon)) throw new Error("Resolved installed addon destination must remain beneath the isolated project root.");
  assertDirectory(resolvedInstalledAddon, await lstat(resolvedInstalledAddon), "Resolved installed addon destination");
  return { projectPath, addonPath: resolvedInstalledAddon };
}

export async function removeVerifiedIsolatedProject(isolatedProjectPath: string): Promise<void> {
  const entry = await lstatIfPresent(isolatedProjectPath);
  if (!entry) return;
  assertDirectory(isolatedProjectPath, entry, "Isolated project root");
  const stagingRoot = await canonicalStagingRoot();
  const projectPath = await realpath(isolatedProjectPath);
  assertDirectory(projectPath, await lstat(projectPath), "Resolved isolated project root");
  const child = relative(stagingRoot, projectPath);
  if (child === "" || child.includes(sep) || !basename(projectPath).startsWith(ISOLATED_PROJECT_PREFIX)) {
    throw new Error("Isolated project root must be a direct robogodot-phase4- child of the trusted temporary staging root.");
  }
  await rm(projectPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

async function ensurePrivateDirectory(projectPath: string, name: string): Promise<string> {
  const candidate = join(projectPath, name);
  const existing = await lstatIfPresent(candidate);
  if (!existing) await mkdir(candidate);
  const entry = await lstat(candidate);
  assertDirectory(candidate, entry, `Isolated ${name} directory`);
  const resolved = await realpath(candidate);
  if (!isContainedPath(projectPath, resolved)) throw new Error(`Isolated ${name} directory must remain beneath the isolated project root.`);
  return resolved;
}

/** Build only the documented runtime environment; never spread the parent environment into Godot. */
export async function createMinimalGodotEnvironment(
  isolatedProjectPath: string,
  token: string,
  port: number,
  sourceEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  options: { home?: string } = {},
): Promise<NodeJS.ProcessEnv> {
  const entry = await lstat(isolatedProjectPath);
  assertDirectory(isolatedProjectPath, entry, "Isolated project root");
  const projectPath = await realpath(isolatedProjectPath);
  assertDirectory(projectPath, await lstat(projectPath), "Resolved isolated project root");
  const home = await ensurePrivateDirectory(projectPath, ".godot-test-home");
  const config = await ensurePrivateDirectory(projectPath, ".godot-test-config");
  const cache = await ensurePrivateDirectory(projectPath, ".godot-test-cache");
  const temporary = await ensurePrivateDirectory(projectPath, ".godot-test-tmp");
  const names = platform === "win32"
    ? ["PATH", "SystemRoot", "WINDIR", "ComSpec", "PATHEXT", "PROCESSOR_ARCHITECTURE", "LANG", "LC_ALL", "LC_CTYPE", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"]
    : ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"];
  const environment: NodeJS.ProcessEnv = {};
  for (const name of names) if (sourceEnv[name] !== undefined) environment[name] = sourceEnv[name];
  environment.PATH ??= platform === "win32" ? "" : "/usr/bin:/bin";
  const userHome = options.home ?? home;
  environment.HOME = userHome;
  environment.XDG_CONFIG_HOME = config;
  environment.XDG_CACHE_HOME = cache;
  environment.TMPDIR = temporary;
  if (platform === "win32") {
    environment.USERPROFILE = userHome;
    environment.APPDATA = config;
    environment.LOCALAPPDATA = cache;
    environment.TEMP = temporary;
    environment.TMP = temporary;
  }
  environment.GODOT_MCP_TOKEN = token;
  environment.GODOT_MCP_PORT = String(port);
  return environment;
}

/** Remove an isolated project only after the caller proves exact process/tree teardown. */
export async function cleanupLiveProject(isolatedProjectPath: string, terminate: () => Promise<void>): Promise<void> {
  await terminate();
  await removeVerifiedIsolatedProject(isolatedProjectPath);
}
export async function allocateLoopbackPort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") { server.close(); throw new Error("Could not allocate a loopback port."); }
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

interface ExitProcess extends EventEmitter { exitCode: number | null; pid?: number }

export function waitForProcessExit(child: ExitProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timeout); child.off("exit", onExit);
      error ? reject(error) : resolve();
    };
    const onExit = () => finish();
    child.once("exit", onExit);
    const timeout = setTimeout(() => finish(new Error(`PID ${child.pid ?? "unknown"} did not exit within ${timeoutMs} ms.`)), timeoutMs);
    if (child.exitCode !== null) finish();
  });
}

export function waitForPidExit(pid: number, timeoutMs: number, isAlive: (pid: number) => boolean = (candidate) => {
  try { process.kill(candidate, 0); return true; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    throw new Error(`Could not prove PID ${candidate} is gone: ${code ?? String(error)}`);
  }
}): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      if (!isAlive(pid)) resolve();
      else if (Date.now() >= deadline) reject(new Error(`PID ${pid} did not exit within ${timeoutMs} ms.`));
      else setTimeout(check, 50);
    };
    check();
  });
}

interface TerminableProcess extends ExitProcess { kill(signal?: NodeJS.Signals): boolean }

async function waitForChildAndGroup(child: TerminableProcess, pid: number, timeoutMs: number, isGroupAlive: (pid: number) => boolean): Promise<void> {
  const results = await Promise.allSettled([waitForProcessExit(child, timeoutMs), waitForPidExit(pid, timeoutMs, isGroupAlive)]);
  const failure = results.find(result => result.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
}

function defaultPidIsAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    throw new Error(`Could not prove PID ${pid} is gone: ${code ?? String(error)}`);
  }
}

function defaultGroupIsAlive(pid: number): boolean {
  try { process.kill(-pid, 0); return true; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    let leader = "unknown";
    try { process.kill(pid, 0); leader = "alive"; } catch (leaderError) { leader = (leaderError as NodeJS.ErrnoException).code ?? "error"; }
    throw new Error(`Could not prove process group ${pid} is gone: ${code ?? "unknown"} (leader ${leader})`);
  }
}

function defaultSignalGroup(pid: number, signal: NodeJS.Signals): void {
  try { process.kill(-pid, signal); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH") throw new Error(`Could not signal process group ${pid}: ${code ?? String(error)}`);
  }
}

export async function terminateProcessTree(options: {
  child: TerminableProcess;
  pid?: number;
  platform?: NodeJS.Platform;
  terminateMs: number;
  killMs: number;
  isGroupAlive?: (pid: number) => boolean;
  signalGroup?: (pid: number, signal: NodeJS.Signals) => void;
  terminateWindowsProcessTree?: (pid: number, timeoutMs: number) => Promise<void>;
}): Promise<void> {
  const platform = options.platform ?? process.platform;
  const pid = options.pid;
  if (pid === undefined) {
    if (options.child.exitCode !== null) return;
    options.child.kill("SIGTERM");
    try { await waitForProcessExit(options.child, options.terminateMs); }
    catch (terminationError) {
      options.child.kill("SIGKILL");
      try { await waitForProcessExit(options.child, options.killMs); }
      catch { throw terminationError; }
    }
    return;
  }
  const isGroupAlive = options.isGroupAlive ?? defaultGroupIsAlive;
  const signalGroup = options.signalGroup ?? defaultSignalGroup;
  if (platform === "win32") {
    if (options.child.exitCode !== null) {
      await waitForPidExit(pid, options.terminateMs, defaultPidIsAlive);
      return;
    }
    if (!options.terminateWindowsProcessTree) throw new Error("Windows process-tree termination proof is unavailable.");
    await options.terminateWindowsProcessTree(pid, options.terminateMs);
    await waitForChildAndGroup(options.child, pid, options.terminateMs, options.isGroupAlive ?? defaultPidIsAlive);
    return;
  }
  if (isGroupAlive(pid)) signalGroup(pid, "SIGTERM");
  if (options.child.exitCode === null) options.child.kill("SIGTERM");
  try {
    await waitForChildAndGroup(options.child, pid, options.terminateMs, isGroupAlive);
  } catch (terminationError) {
    let escalationError: unknown;
    try { signalGroup(pid, "SIGKILL"); } catch (error) { escalationError = error; }
    try { if (options.child.exitCode === null) options.child.kill("SIGKILL"); }
    catch (error) { escalationError ??= error; }
    try { await waitForChildAndGroup(options.child, pid, options.killMs, isGroupAlive); }
    catch { throw terminationError; }
    if (escalationError !== undefined) throw escalationError;
  }
}

export function redactSecrets(value: string, secrets: readonly string[]): string {
  return secrets.filter(secret => secret.length > 0).reduce((result, secret) => result.replaceAll(secret, "[redacted]"), value);
}

export function captureBoundedOutput(stdout: Readable, stderr: Readable, limit = 16_384, secrets: readonly string[] = []): OutputCapture {
  let out = Buffer.alloc(0);
  let err = Buffer.alloc(0);
  const append = (current: Buffer, chunk: unknown): Buffer => {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    const tail = incoming.length > limit ? incoming.subarray(incoming.length - limit) : incoming;
    const next = Buffer.concat([current, tail]);
    return next.length > limit ? next.subarray(next.length - limit) : next;
  };
  const onStdout = (chunk: unknown) => { out = append(out, chunk); };
  const onStderr = (chunk: unknown) => { err = append(err, chunk); };
  stdout.on("data", onStdout);
  stderr.on("data", onStderr);
  return {
    diagnostics: () => redactSecrets(`stdout: ${out.toString("utf8")}\nstderr: ${err.toString("utf8")}`, secrets),
    dispose: () => {
      stdout.off("data", onStdout);
      stderr.off("data", onStderr);
    },
  };
}

export async function launchWithPortRetry<T>(options: {
  attempts: number;
  allocatePort(): Promise<number>;
  launch(port: number): T | Promise<T>;
  waitUntilConnected(process: T): Promise<void>;
  terminate(process: T): Promise<void>;
  diagnostics(process: T): string;
  shouldRetry(error: Error, process: T): boolean;
}): Promise<T> {
  const failures: string[] = [];
  for (let attempt = 1; attempt <= options.attempts; attempt++) {
    const port = await options.allocatePort();
    const process = await options.launch(port);
    try {
      await options.waitUntilConnected(process);
      return process;
    } catch (error) {
      const launchError = error instanceof Error ? error : new Error(String(error));
      const diagnostics = options.diagnostics(process);
      failures.push(`attempt ${attempt}/${options.attempts}: ${launchError.message}${launchError.message.includes(diagnostics) ? "" : `\n${diagnostics}`}`);
      await options.terminate(process);
      if (!options.shouldRetry(launchError, process)) throw new Error(failures.at(-1));
    }
  }
  throw new Error(`Godot failed to launch after ${options.attempts} attempts\n${failures.join("\n")}`);
}

interface ProcessEvents extends EventEmitter { exitCode: number | null }

export function waitForProcessConnection(options: {
  child: ProcessEvents;
  isConnected(): boolean | Promise<boolean>;
  diagnostics(): string;
  timeoutMs: number;
  pollMs?: number;
}): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let poll: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (poll) clearTimeout(poll);
      clearTimeout(timeout);
      options.child.off("error", onError);
      options.child.off("exit", onExit);
      error ? reject(error) : resolve();
    };
    const onError = (error: Error) => finish(new Error(`Could not launch Godot: ${error.message}\n${options.diagnostics()}`));
    const onExit = (code: number | null) => finish(new Error(`Godot exited with code ${code ?? "unknown"} before connecting\n${options.diagnostics()}`));
    options.child.on("error", onError);
    options.child.on("exit", onExit);
    const check = async () => {
      try { if (await options.isConnected()) finish(); else if (!settled) poll = setTimeout(check, options.pollMs ?? 50); }
      catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
    };
    void check();
    const timeout = setTimeout(() => finish(new Error(`Godot plugin connection timed out\n${options.diagnostics()}`)), options.timeoutMs);
    if (options.child.exitCode !== null) onExit(options.child.exitCode);
  });
}

export function liveTimeoutBudget(options: {
  attempts: number; connectMs: number; terminateMs: number; killMs?: number; reconnectMs: number; marginMs: number;
}): number {
  const killMs = options.killMs ?? 0;
  return options.attempts * (options.connectMs + options.terminateMs + killMs) + options.reconnectMs + options.terminateMs + killMs + options.marginMs;
}
