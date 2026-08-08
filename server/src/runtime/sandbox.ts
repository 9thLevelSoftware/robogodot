import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { access, constants } from "node:fs";
import { lstat, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { GodotMcpError, redactRuntimeError } from "../errors.js";
import { ProcessRunner, type ManagedProcess, type ProcessRunnerDependencies, type ProcessStartOptions, type StopResult } from "./process.js";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const PROFILE_PATH = fileURLToPath(new URL("../../assets/runtime-sandbox.sb", import.meta.url));
const CONTROL = /[\u0000-\u001f\u007f]/;
const PROBE_OUTPUT_LIMIT = 16 * 1024;
const PROBE_TIMEOUT_MS = 10_000;
const PROBE_CONNECTION_TIMEOUT_MS = 2_000;
const PROBE_CONNECTION_RETRY_MS = 50;
const FORBIDDEN_USER_ARGS = new Set(["--path", "--script", "--mcp-runtime-config", "--editor", "--project-manager", "--remote-debug"]);

const PROBE_SCRIPT = `extends SceneTree

func _init():
    call_deferred("_run_probe")

func _run_probe():
    var stage_root = ProjectSettings.globalize_path("res://")
    var environment_root = OS.get_environment("SANDBOX_PROBE_ENV_ROOT")
    var original_root = OS.get_environment("SANDBOX_PROBE_ORIGINAL_ROOT")
    var secret_path = OS.get_environment("SANDBOX_PROBE_SECRET_PATH")
    var sibling_path = OS.get_environment("SANDBOX_PROBE_SIBLING_PATH")
    var bridge_port = int(OS.get_environment("SANDBOX_PROBE_BRIDGE_PORT"))
    var result = {
        "sandboxExec": true,
        "stageWritable": false,
        "environmentWritable": false,
        "originalReadable": false,
        "secretReadable": false,
        "siblingWritable": false,
        "loopbackConnected": false
    }

    var stage_file = FileAccess.open(stage_root.path_join(".sandbox-probe-stage"), FileAccess.WRITE)
    if stage_file != null:
        stage_file.store_string("stage")
        stage_file.close()
        result["stageWritable"] = true

    var environment_file = FileAccess.open(environment_root.path_join(".sandbox-probe-environment"), FileAccess.WRITE)
    if environment_file != null:
        environment_file.store_string("environment")
        environment_file.close()
        result["environmentWritable"] = true

    var original_file = FileAccess.open(original_root.path_join("project.godot"), FileAccess.READ)
    if original_file != null:
        result["originalReadable"] = true
        original_file.close()

    var secret_file = FileAccess.open(secret_path, FileAccess.READ)
    if secret_file != null:
        result["secretReadable"] = true
        secret_file.close()

    result["siblingWritable"] = DirAccess.make_dir_recursive_absolute(sibling_path) == OK

    var listener = TCPServer.new()
    if listener.listen(bridge_port, "127.0.0.1") == OK:
        var deadline = Time.get_ticks_msec() + 2_000
        while Time.get_ticks_msec() < deadline:
            if listener.is_connection_available():
                var peer = listener.take_connection()
                while peer != null and peer.get_status() == StreamPeerTCP.STATUS_CONNECTED and peer.get_available_bytes() == 0 and Time.get_ticks_msec() < deadline:
                    OS.delay_msec(5)
                if peer != null and peer.get_status() == StreamPeerTCP.STATUS_CONNECTED and peer.get_available_bytes() > 0:
                    var payload = peer.get_data(peer.get_available_bytes())
                    result["loopbackConnected"] = payload[0] == OK and payload[1].size() > 0
                if peer != null:
                    peer.disconnect_from_host()
                break
            OS.delay_msec(5)
        listener.stop()

    print(JSON.stringify(result))
    quit(0)
`;

export interface SandboxLaunchRequest {
  readonly stageRoot: string;
  readonly environmentRoot: string;
  readonly configPath: string;
  readonly bridgePort: number;
  readonly debugPort?: number;
}

export interface SandboxedProcessRunnerDependencies extends Pick<ProcessRunnerDependencies, "platform" | "spawn"> {
  readonly baseRunner?: Pick<ProcessRunner, "start" | "stop" | "stopCurrent">;
}

export class SandboxedProcessRunner {
  private readonly platform: NodeJS.Platform;
  private readonly runner: Pick<ProcessRunner, "start" | "stop" | "stopCurrent">;

  constructor(dependencies: SandboxedProcessRunnerDependencies = {}) {
    this.platform = dependencies.platform ?? process.platform;
    this.runner = dependencies.baseRunner ?? new ProcessRunner({ platform: this.platform, ...(dependencies.spawn ? { spawn: dependencies.spawn as NonNullable<ProcessRunnerDependencies["spawn"]> } : {}), validate: async () => undefined });
  }

  async start(options: ProcessStartOptions & { sandbox?: SandboxLaunchRequest }): Promise<ManagedProcess> {
    assertSandboxPlatform(this.platform);
    if (options.inheritEnv === true) throw new GodotMcpError("blocked_by_policy", "Managed runtime launches may not inherit the host environment.", "Use the service-owned isolated environment instead of inheritEnv=true.");
    const args = options.args ?? [];
    const sandbox = options.sandbox;
    if (!sandbox) {
      validateRuntimeArguments(args);
      throw new GodotMcpError("blocked_by_policy", "Managed runtime launch is missing its sandbox capability.", "Launch through the production runtime isolation service.");
    }
    const godotPath = await canonicalExecutable(options.godotPath);
    const projectPath = await canonicalDirectory(options.projectPath, "staged project");
    const stageRoot = await canonicalDirectory(sandbox.stageRoot, "staged project");
    const environmentRoot = await canonicalDirectory(sandbox.environmentRoot, "runtime environment");
    const configPath = await canonicalRegular(sandbox.configPath, "runtime config");
    if (projectPath !== stageRoot || !isContained(stageRoot, configPath) && !isContained(environmentRoot, configPath)) throw new GodotMcpError("blocked_by_policy", "Runtime sandbox paths are not capability-bound.", "Restart the runtime session so staging and environment roots are recreated together.");
    validatePort(sandbox.bridgePort, "bridge");
    if (sandbox.debugPort !== undefined) validatePort(sandbox.debugPort, "debug");
    validateRuntimeArguments(args, configPath, true);
    const invocationArgs = await buildSandboxInvocation({ godotPath, projectPath, stageRoot, environmentRoot, bridgePort: sandbox.bridgePort, debugPort: sandbox.debugPort ?? sandbox.bridgePort, args });
    const environment = options.env ?? {};
    const commandOptions: ProcessStartOptions = { ...options, godotPath: SANDBOX_EXEC, projectPath, args: [], env: environment, inheritEnv: false, command: SANDBOX_EXEC, argv: invocationArgs, cwd: projectPath };
    return this.runner.start(commandOptions);
  }

  stop(childId: string): Promise<StopResult> { return this.runner.stop(childId); }
  stopCurrent(): Promise<StopResult | undefined> { return this.runner.stopCurrent(); }
}

export function assertSandboxPlatform(platform: NodeJS.Platform = process.platform): void {
  if (platform !== "darwin") throw new GodotMcpError("blocked_by_policy", "Managed runtime launches require the macOS sandbox policy.", "Run the consumer runtime on macOS; no unsandboxed fallback is available on this platform.");
}

export function validateRuntimeArguments(args: readonly string[], configPath?: string, allowInternal = false): void {
  if (args.length > 64 || args.some(value => typeof value !== "string" || CONTROL.test(value) || Buffer.byteLength(value, "utf8") > 4096)) throw new GodotMcpError("invalid_args", "Runtime launch arguments exceed the bounded safe contract.", "Use at most 64 control-free arguments of at most 4096 UTF-8 bytes each.");
  for (const argument of args) if (FORBIDDEN_USER_ARGS.has(argument)) {
    const internal = argument === "--script" || argument === "--mcp-runtime-config" || argument === "--remote-debug";
    if (!allowInternal || !internal) throw new GodotMcpError("invalid_args", "Runtime launch arguments may not replace the staged project or sandbox launcher.", "Do not pass --path, --editor, --project-manager, or --remote-debug; those controls are owned by the runtime service.");
  }
  if (configPath !== undefined) {
    const configFlags = args.reduce((count, value) => count + (value === "--mcp-runtime-config" ? 1 : 0), 0);
    const scriptFlags = args.reduce((count, value) => count + (value === "--script" ? 1 : 0), 0);
    if (configFlags !== 1 || scriptFlags !== 1 || !args.includes(configPath)) throw new GodotMcpError("blocked_by_policy", "Runtime launcher arguments do not match the fixed sandbox contract.", "Start a fresh managed runtime session with the service-owned launcher and config.");
  }
}

export interface SandboxProbeOptions {
  readonly godotPath: string;
  readonly stagedRoot: string;
  readonly environmentRoot: string;
  readonly originalRoot: string;
  readonly hostSecret: string;
  readonly bridgePort: number;
  readonly token?: string;
}

export interface SandboxProbeResult {
  sandboxExec: boolean;
  tokenLeaked: boolean;
  stageWritable: boolean;
  environmentWritable: boolean;
  originalReadable: boolean;
  secretReadable: boolean;
  siblingWritable: boolean;
  loopbackConnected: boolean;
}

export async function runSandboxProbe(options: SandboxProbeOptions): Promise<SandboxProbeResult> {
  assertSandboxPlatform();
  const stagedRoot = await canonicalDirectory(options.stagedRoot, "probe staged root");
  const environmentRoot = await canonicalDirectory(options.environmentRoot, "probe environment root");
  const originalRoot = await canonicalDirectory(options.originalRoot, "probe original root");
  const secretPath = await canonicalRegular(options.hostSecret, "probe secret");
  if (options.bridgePort !== 0) validatePort(options.bridgePort, "probe bridge");
  const godotPath = await canonicalExecutable(options.godotPath);
  const scriptPath = join(stagedRoot, ".sandbox-probe.gd");
  const stageProbePath = join(stagedRoot, ".sandbox-probe-stage");
  const environmentProbePath = join(environmentRoot, ".sandbox-probe-environment");
  const siblingPath = join(dirname(stagedRoot), "sibling-forbidden");
  await assertAbsent(scriptPath, "probe script");
  await assertAbsent(stageProbePath, "staged probe output");
  await assertAbsent(environmentProbePath, "environment probe output");
  await assertAbsent(siblingPath, "sibling probe output");
  await writeFile(scriptPath, PROBE_SCRIPT, { encoding: "utf8", mode: 0o600, flag: "wx" });
  const server = createServer();
  try {
    await listenProbePort(server, options.bridgePort);
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : options.bridgePort;
    validatePort(port, "probe bridge");
    await closeProbeServer(server);
    const invocation = await buildSandboxInvocation({ godotPath, projectPath: stagedRoot, stageRoot: stagedRoot, environmentRoot, bridgePort: port, debugPort: port, args: ["--headless", "--script", scriptPath] });
    const tokenInInvocation = options.token !== undefined && invocation.join("\u0000").includes(options.token);
    const child = nodeSpawn(SANDBOX_EXEC, invocation, { cwd: stagedRoot, env: { PATH: "/usr/bin:/bin", HOME: environmentRoot, TMPDIR: environmentRoot, SANDBOX_PROBE_ENV_ROOT: environmentRoot, SANDBOX_PROBE_ORIGINAL_ROOT: originalRoot, SANDBOX_PROBE_SECRET_PATH: secretPath, SANDBOX_PROBE_SIBLING_PATH: siblingPath, SANDBOX_PROBE_BRIDGE_PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: true });
    try {
      await connectProbeClient(port);
    } catch (error) {
      child.kill("SIGKILL");
      throw error;
    }
    const output = await collectProbeOutput(child);
    const parsed = parseProbeResult(output.stdout, output.stderr);
    return { ...parsed, sandboxExec: true, tokenLeaked: tokenInInvocation || output.stdout.includes(options.token ?? "\u0000") || output.stderr.includes(options.token ?? "\u0000") };
  } finally {
    await closeProbeServer(server);
    await Promise.all([
      rm(scriptPath, { force: true }),
      rm(stageProbePath, { force: true }),
      rm(environmentProbePath, { force: true }),
      rm(siblingPath, { recursive: true, force: true }),
    ]);
  }
}

async function listenProbePort(server: Server, requestedPort: number): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    const onError = (error: Error) => {
      server.removeListener("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolvePromise();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, "127.0.0.1");
  });
}

async function closeProbeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>(resolvePromise => server.close(() => resolvePromise()));
}

function connectProbeClient(port: number): Promise<void> {
  const deadline = Date.now() + PROBE_CONNECTION_TIMEOUT_MS;
  return new Promise<void>((resolvePromise, reject) => {
    let settled = false;
    let activeSocket: Socket | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let attemptTimer: ReturnType<typeof setTimeout> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (retryTimer) clearTimeout(retryTimer);
      if (attemptTimer) clearTimeout(attemptTimer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      retryTimer = undefined;
      attemptTimer = undefined;
      deadlineTimer = undefined;
      if (activeSocket) {
        activeSocket.removeAllListeners();
        activeSocket.destroy();
        activeSocket = undefined;
      }
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error); else resolvePromise();
    };
    const timeoutError = () => new Error("sandbox probe listener/connection timed out before Godot accepted the bounded IPv4 probe connection.");
    const scheduleAttempt = () => {
      if (settled) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        finish(timeoutError());
        return;
      }
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        attempt();
      }, Math.min(PROBE_CONNECTION_RETRY_MS, remaining));
    };
    const attempt = () => {
      if (settled) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        finish(timeoutError());
        return;
      }
      const socket = createConnection({ host: "127.0.0.1", port });
      activeSocket = socket;
      let attemptSettled = false;
      const retry = () => {
        if (attemptSettled || settled) return;
        attemptSettled = true;
        if (attemptTimer) clearTimeout(attemptTimer);
        attemptTimer = undefined;
        if (activeSocket === socket) activeSocket = undefined;
        socket.destroy();
        scheduleAttempt();
      };
      socket.once("connect", () => {
        if (settled || attemptSettled) return;
        attemptSettled = true;
        if (attemptTimer) clearTimeout(attemptTimer);
        attemptTimer = undefined;
        socket.end(Buffer.from("probe"), () => {
          if (activeSocket === socket) activeSocket = undefined;
          socket.destroy();
          finish();
        });
      });
      socket.once("error", () => {
        if (attemptSettled) {
          finish(new Error("sandbox probe IPv4 listener/connection failed after the client connected."));
        } else {
          retry();
        }
      });
      socket.once("close", () => {
        if (!attemptSettled && !settled) retry();
      });
      attemptTimer = setTimeout(retry, Math.min(100, remaining));
    };
    deadlineTimer = setTimeout(() => finish(timeoutError()), PROBE_CONNECTION_TIMEOUT_MS);
    attempt();
  });
}

interface ProbeOutput { stdout: string; stderr: string }

async function collectProbeOutput(child: ChildProcess): Promise<ProbeOutput> {
  let stdout = "";
  let stderr = "";
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<ProbeOutput>((resolvePromise, reject) => {
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) reject(error); else resolvePromise({ stdout, stderr });
    };
    const collect = (target: "stdout" | "stderr") => (chunk: unknown) => {
      const value = String(chunk);
      if (target === "stdout") stdout += value; else stderr += value;
      if (Buffer.byteLength(target === "stdout" ? stdout : stderr, "utf8") > PROBE_OUTPUT_LIMIT) {
        child.kill("SIGKILL");
        finish(new Error("sandbox probe exceeded its bounded output limit."));
      }
    };
    child.stdout?.on("data", collect("stdout"));
    child.stderr?.on("data", collect("stderr"));
    child.once("error", error => finish(redactRuntimeError(error, []).message === error.message ? error : new Error(redactRuntimeError(error, []).message)));
    child.once("close", (code, signal) => code === 0 ? finish() : finish(new Error(`sandbox probe exited with ${String(code)}: ${redactRuntimeError(new Error(stderr.slice(-2048)), []).message}`)));
    timer = setTimeout(() => { child.kill("SIGKILL"); finish(new Error("sandbox probe did not finish within its bounded timeout.")); }, PROBE_TIMEOUT_MS);
  });
}

function parseProbeResult(output: string, stderr: string): SandboxProbeResult {
  let value: Partial<SandboxProbeResult>;
  const jsonLines = output.trim().split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith("{") && line.endsWith("}"));
  try { if (jsonLines.length !== 1) throw new Error("expected one JSON line"); value = JSON.parse(jsonLines[0]!) as Partial<SandboxProbeResult>; }
  catch { throw new Error(`sandbox probe returned non-JSON stdout: ${JSON.stringify(output.slice(-2048))}; stderr: ${JSON.stringify(stderr.slice(-2048))}`); }
  for (const key of ["sandboxExec", "stageWritable", "environmentWritable", "originalReadable", "secretReadable", "siblingWritable", "loopbackConnected"] as const) if (typeof value[key] !== "boolean") throw new Error("sandbox probe returned an invalid result.");
  return { sandboxExec: value.sandboxExec === true, tokenLeaked: false, stageWritable: value.stageWritable === true, environmentWritable: value.environmentWritable === true, originalReadable: value.originalReadable === true, secretReadable: value.secretReadable === true, siblingWritable: value.siblingWritable === true, loopbackConnected: value.loopbackConnected === true };
}

async function buildSandboxInvocation(options: { godotPath: string; projectPath: string; stageRoot: string; environmentRoot: string; bridgePort: number; debugPort: number; args: readonly string[] }): Promise<string[]> {
  const { appRoot, bundleRoot } = await godotBundleRoots(options.godotPath);
  return ["-f", PROFILE_PATH, "-D", `EXECUTABLE=${options.godotPath}`, "-D", `GODOT_APP_ROOT=${appRoot}`, "-D", `GODOT_BUNDLE_ROOT=${bundleRoot}`, "-D", `STAGE_ROOT=${options.stageRoot}`, "-D", `ENV_ROOT=${options.environmentRoot}`, "-D", `BRIDGE_ENDPOINT=localhost:${options.bridgePort}`, "-D", `DEBUG_ENDPOINT=localhost:${options.debugPort}`, options.godotPath, "--path", options.projectPath, ...options.args];
}

async function canonicalExecutable(input: string): Promise<string> { if (!isAbsolute(input) || CONTROL.test(input)) throw new Error("Godot executable must be an absolute path without controls."); const canonical = await realpath(input); const entry = await lstat(canonical); if (!entry.isFile() || entry.isSymbolicLink()) throw new Error("Godot executable must resolve to a regular file."); await new Promise<void>((resolvePromise, reject) => access(canonical, constants.X_OK, error => error ? reject(new Error(`Godot executable is not executable: ${canonical}`)) : resolvePromise())); return canonical; }
async function canonicalRegular(input: string, label: string): Promise<string> { if (!isAbsolute(input) || CONTROL.test(input)) throw new Error(`${label} must be an absolute canonical path without controls.`); const entry = await lstat(input); if (!entry.isFile() || entry.isSymbolicLink()) throw new Error(`${label} must be a regular non-symlink file.`); return realpath(input); }
async function canonicalDirectory(input: string, label: string): Promise<string> { if (!isAbsolute(input) || CONTROL.test(input)) throw new Error(`${label} must be an absolute canonical directory without controls.`); const entry = await lstat(input); if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error(`${label} must be a regular non-symlink directory.`); return realpath(input); }
async function godotBundleRoots(executable: string): Promise<{ appRoot: string; bundleRoot: string }> { const match = executable.match(/^(.*\.app)\/Contents\/MacOS\/[^/]+$/); const appRoot = match?.[1]; if (!appRoot) throw new GodotMcpError("blocked_by_policy", "Godot executable is outside an application bundle.", "Use a canonical Godot executable inside *.app/Contents/MacOS."); const canonicalAppRoot = await canonicalDirectory(appRoot, "Godot app root"); const bundleRoot = await canonicalDirectory(join(canonicalAppRoot, "Contents"), "Godot bundle root"); return { appRoot: canonicalAppRoot, bundleRoot }; }
async function assertAbsent(path: string, label: string): Promise<void> { try { await lstat(path); throw new Error(`${label} already exists.`); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } }
function validatePort(port: number, label: string): void { if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) throw new Error(`Invalid ${label} loopback port.`); }
function isContained(parent: string, child: string): boolean { const value = relative(parent, child); return value !== "" && value !== ".." && !value.startsWith(`..${sep}`) && !isAbsolute(value); }
