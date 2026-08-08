#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createLogger } from "./logger.js";
import { createServer } from "./server.js";
import { resolveConfig } from "./config.js";
import { JsonRpcClient } from "./bridge/ws-client.js";
import type { CoreBridge } from "./tools/core.js";
import type { LspToolClient } from "./tools/lsp.js";
import { LspHost, type LspOwnership } from "./lsp/host.js";
import { LspSession } from "./lsp/session.js";
import { LspClient } from "./lsp/client.js";
import { ProcessRunner } from "./runtime/process.js";
import { RuntimeSessionCoordinator } from "./runtime/session.js";
import { RuntimeBootstrap } from "./runtime/bootstrap.js";
import { RuntimeBridgeClient } from "./runtime/bridge-client.js";
import type { RuntimeToolService } from "./tools/runtime.js";
import type { DebugToolService } from "./tools/debug.js";
import { GodotMcpError } from "./errors.js";
import { FsGuard } from "./fs/guard.js";
import { HeadlessRunner } from "./batch/headless.js";
import { ProjectExporter } from "./batch/export.js";
import { DisabledAssetProvider } from "./assets/provider.js";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

interface BridgeLifecycle extends CoreBridge { start(): void; stop(): void }
interface ServerLifecycle { connect(transport: Transport): Promise<void>; close(): Promise<void> }
interface LspHostLifecycle { ensureAvailable(): Promise<LspOwnership>; close(): Promise<void> }
interface LspClientLifecycle extends LspToolClient { close(): Promise<void> }
interface RuntimeLifecycle extends RuntimeToolService, DebugToolService { close(): Promise<void> }
interface SignalSource {
  once(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  removeListener(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
}
interface InputSource {
  once(event: "end" | "close", listener: () => void): unknown;
  removeListener(event: "end" | "close", listener: () => void): unknown;
}
export interface RunServerDependencies {
  bridge?: BridgeLifecycle;
  server?: ServerLifecycle;
  transport?: Transport;
  signals?: SignalSource;
  input?: InputSource;
  lspHost?: LspHostLifecycle;
  lspClient?: LspClientLifecycle;
  runtime?: RuntimeLifecycle;
}

export interface RuntimeServiceOptions {
  environment?: NodeJS.ProcessEnv;
  runtimePort?: number;
  remoteDebugPort?: number;
  runner?: Pick<ProcessRunner, "start" | "stop" | "stopCurrent">;
  bootstrap?: Pick<RuntimeBootstrap, "prepare" | "cleanup">;
  runtimeClientFactory?: () => Pick<RuntimeBridgeClient, "prepare" | "connect" | "request" | "close">;
}

export async function runServer(dependencies: RunServerDependencies = {}): Promise<void> {
  const config = resolveConfig(process.env, process.cwd(), process.platform);
  const logger = createLogger(config.debug ? "debug" : "info");
  const bridge = dependencies.bridge ?? new JsonRpcClient({ url: `ws://${config.editorHost}:${config.editorPort}`, token: config.token, logger });
  const lspHost = dependencies.lspHost ?? new LspHost(config);
  const projectPath = config.projectPath ?? process.cwd();
  const lspClient = dependencies.lspClient ?? new LspClient(projectPath, new LspSession({
    host: "127.0.0.1", port: config.lspPort, projectRootUri: pathToFileURL(projectPath).href,
    beforeConnect: async () => { await lspHost.ensureAvailable(); },
  }));
  const runtime = dependencies.runtime ?? createRuntimeService(config, bridge);
  const phase6 = config.projectPath
    ? await createPhase6Services(config)
    : undefined;
  const server = dependencies.server ?? createServer({
    bridge, mode: config.mode, lsp: lspClient, runtime, debug: runtime,
    ...(phase6 ? { fs: phase6.fs, batch: phase6.batch, uid: phase6.uid, assets: phase6.assets } : {}),
  });
  const transport = dependencies.transport ?? new StdioServerTransport();
  const signals = dependencies.signals ?? process;
  const input = dependencies.input ?? process.stdin;
  let requestShutdown!: () => void;
  const shutdownRequested = new Promise<void>((resolve) => { requestShutdown = resolve; });
  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    signals.removeListener("SIGINT", requestShutdown);
    signals.removeListener("SIGTERM", requestShutdown);
    input.removeListener("end", requestShutdown);
    input.removeListener("close", requestShutdown);
    let firstError: unknown;
    const attempt = async (work: () => void | Promise<void>) => { try { await work(); } catch (error) { firstError ??= error; } };
    await attempt(() => bridge.stop());
    await attempt(() => runtime.close());
    await attempt(() => lspClient.close());
    await attempt(() => lspHost.close());
    await attempt(() => server.close());
    if (firstError !== undefined) throw firstError;
  };
  signals.once("SIGINT", requestShutdown);
  signals.once("SIGTERM", requestShutdown);
  input.once("end", requestShutdown);
  input.once("close", requestShutdown);
  try {
    bridge.start();
    await server.connect(transport);
    await shutdownRequested;
  } finally {
    await cleanup();
  }
}

export async function createPhase6Services(config: ReturnType<typeof resolveConfig>) {
  const projectPath = config.projectPath!;
  const sessionExport = await mkdtemp(path.join(tmpdir(), "robogodot-export-"));
  const guard = await FsGuard.create(projectPath, [...config.exportRoots, sessionExport]);
  await guard.ensureExportRoot(sessionExport);
  return {
    fs: { guard },
    batch: {
      ...(config.godotPath ? { godotPath: config.godotPath } : {}),
      projectPath,
      headless: new HeadlessRunner(),
      exporter: new ProjectExporter(),
      guard,
    },
    uid: { guard },
    assets: {
      guard,
      provider: new DisabledAssetProvider(),
      enabled: config.assetProviderEnabled,
    },
  };
}

export function createRuntimeService(config: ReturnType<typeof resolveConfig>, editorBridge: CoreBridge, serviceOptions: RuntimeServiceOptions = {}): RuntimeLifecycle {
  const coordinator = new RuntimeSessionCoordinator({ runner: serviceOptions.runner ?? new ProcessRunner(), ...(config.projectPath ? { projectPath: config.projectPath } : {}) });
  const bootstrap = serviceOptions.bootstrap ?? new RuntimeBootstrap(editorBridge);
  const configured = () => {
    if (!config.godotPath || !config.projectPath) throw new GodotMcpError("not_connected", "The runtime process service is not configured.", "Set GODOT_PATH and GODOT_PROJECT_PATH before launching a managed runtime.");
    return { godotPath: config.godotPath, projectPath: config.projectPath };
  };
  const launchIntegrated = (mode: "normal" | "debug", options: { scene?: string; args?: string[]; timeoutMs?: number; initialBreakpoints?: { path: string; lines: number[] }[] }) => {
    const paths = configured(); const scene = options.scene;
    return coordinator.integratedLaunch(mode, async (sessionId, token) => {
      const runtimePort = serviceOptions.runtimePort ?? config.runtimePort;
      const debugPort = serviceOptions.remoteDebugPort ?? Number(process.env.GODOT_REMOTE_DEBUG_PORT ?? 6007);
      const prepared = await bootstrap.prepare({ sessionId, token, protocolVersion: 1, preferredPort: runtimePort, ...(scene ? { scene } : {}) });
      const client = serviceOptions.runtimeClientFactory?.() ?? new RuntimeBridgeClient();
      let runtimeEnvironment: RuntimeEnvironment | undefined;
      try {
        runtimeEnvironment = await createRuntimeEnvironment(prepared.userRoot, prepared.sessionRoot, prepared.configPath, runtimePort, serviceOptions.environment);
        const runtimePrepared = Object.freeze({ ...prepared, userRoot: runtimeEnvironment.userRoot, sessionRoot: runtimeEnvironment.sessionRoot, configPath: runtimeEnvironment.configPath, args: Object.freeze(replaceRuntimeConfigPath(prepared.args, prepared.configPath, runtimeEnvironment.configPath)) });
        await client.prepare(runtimePrepared);
        let artifactsClosed = false;
        const closeArtifacts = async () => { if (artifactsClosed) return; await bootstrap.cleanup(prepared); await runtimeEnvironment!.cleanup(); artifactsClosed = true; };
        const processOptions = { ...paths, args: [...(mode === "debug" ? ["--remote-debug", `tcp://127.0.0.1:${debugPort}`] : []), ...runtimePrepared.args, ...(options.args ?? [])], env: runtimeEnvironment.environment, inheritEnv: false as const };
        return {
          process: processOptions,
          close: closeArtifacts,
          connect: async () => {
            const transport = await client.connect(runtimePrepared);
            return { attachment: { request: client.request.bind(client), close: client.close.bind(client) }, root: runtimePrepared.sessionRoot, transport };
          },
        };
      } catch (error) {
        await runtimeEnvironment?.cleanup().catch(() => undefined);
        await client.close().catch(() => undefined);
        await bootstrap.cleanup(prepared);
        throw error;
      }
    }, mode === "debug" ? { host: "127.0.0.1", port: config.dapPort, timeoutMs: options.timeoutMs ?? 15_000, ...(options.initialBreakpoints ? { initialBreakpoints: options.initialBreakpoints } : {}) } : undefined);
  };
  return {
    redactError: coordinator.redactError.bind(coordinator),
    launch: (mode, options) => mode === "normal" ? launchIntegrated("normal", options) : launchIntegrated("debug", options),
    stop: coordinator.stop.bind(coordinator), output: coordinator.output.bind(coordinator), sceneTree: coordinator.sceneTree.bind(coordinator), getNode: coordinator.getNode.bind(coordinator), input: coordinator.input.bind(coordinator), screenshot: coordinator.screenshot.bind(coordinator),
    debugLaunch: options => launchIntegrated("debug", options), debugSetBreakpoints: coordinator.debugSetBreakpoints.bind(coordinator), debugContinue: coordinator.debugContinue.bind(coordinator), debugStep: coordinator.debugStep.bind(coordinator), debugStack: coordinator.debugStack.bind(coordinator), debugInspect: coordinator.debugInspect.bind(coordinator), close: coordinator.close.bind(coordinator),
  };
}

const SAFE_RUNTIME_ENVIRONMENT_KEYS = [
  "PATH", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY",
  "GDK_BACKEND", "SDL_VIDEODRIVER", "QT_QPA_PLATFORM", "SystemRoot", "WINDIR", "SystemDrive", "ComSpec", "PATHEXT",
  "PROCESSOR_ARCHITECTURE", "PROCESSOR_ARCHITEW6432", "GODOT_RENDERING_METHOD", "GODOT_RENDERING_DRIVER", "GODOT_AUDIO_DRIVER", "GODOT_DISPLAY_DRIVER",
] as const;

interface RuntimeEnvironment {
  environment: NodeJS.ProcessEnv;
  userRoot: string;
  sessionRoot: string;
  configPath: string;
  cleanup(): Promise<void>;
}

async function createRuntimeEnvironment(userRoot: string, sessionRoot: string, configPath: string, runtimePort: number, overrides: NodeJS.ProcessEnv | undefined): Promise<RuntimeEnvironment> {
  const sessionInput = path.resolve(sessionRoot);
  const canonicalSessionRoot = await realpath(sessionInput);
  const sessionStat = await lstat(sessionInput);
  if (!sessionStat.isDirectory() || sessionStat.isSymbolicLink()) throw new Error("Runtime session root is not canonical.");
  const resolvedConfigPath = path.resolve(configPath);
  const canonicalConfigPath = await realpath(resolvedConfigPath);
  const configStat = await lstat(resolvedConfigPath);
  const configRelative = path.relative(canonicalSessionRoot, canonicalConfigPath);
  if (!configStat.isFile() || configStat.isSymbolicLink() || configStat.nlink !== 1 || !configRelative || configRelative === ".." || configRelative.startsWith(`..${path.sep}`) || path.isAbsolute(configRelative)) throw new Error("Runtime config path is not an owned canonical session file.");
  const environmentRoot = await mkdtemp(path.join(path.dirname(canonicalSessionRoot), `.runtime-env-${path.basename(canonicalSessionRoot)}-`));
  const directories = {
    home: path.join(environmentRoot, "home"),
    config: path.join(environmentRoot, "config"),
    cache: path.join(environmentRoot, "cache"),
    data: path.join(environmentRoot, "data"),
    temp: path.join(environmentRoot, "temp"),
  } as const;
  try {
    await Promise.all(Object.values(directories).map(directory => mkdir(directory, { recursive: true, mode: 0o700 })));
    const canonicalEnvironmentRoot = await realpath(environmentRoot);
    const environmentStat = await lstat(environmentRoot);
    if (!environmentStat.isDirectory() || environmentStat.isSymbolicLink() || canonicalEnvironmentRoot !== environmentRoot) throw new Error("Runtime environment root is not canonical.");
    const environmentIdentity = { dev: environmentStat.dev, ino: environmentStat.ino };
    const environment: NodeJS.ProcessEnv = {};
    for (const key of SAFE_RUNTIME_ENVIRONMENT_KEYS) {
      const value = overrides?.[key] ?? process.env[key];
      if (value !== undefined) environment[key] = value;
    }
    environment.HOME = directories.home;
    environment.XDG_CONFIG_HOME = directories.config;
    environment.XDG_CACHE_HOME = directories.cache;
    environment.XDG_DATA_HOME = directories.data;
    environment.TMPDIR = directories.temp;
    if (process.platform === "win32") {
      environment.USERPROFILE = directories.home;
      environment.APPDATA = directories.config;
      environment.LOCALAPPDATA = directories.data;
      environment.TEMP = directories.temp;
      environment.TMP = directories.temp;
    }
    const projectName = path.basename(path.resolve(userRoot));
    const runtimeUserRoot = process.platform === "darwin"
      ? path.join(directories.home, "Library", "Application Support", "Godot", "app_userdata", projectName)
      : process.platform === "win32"
        ? path.join(directories.config, "Godot", "app_userdata", projectName)
        : path.join(directories.data, "godot", "app_userdata", projectName);
    const runtimeConfigPath = path.join(runtimeUserRoot, ".mcp", path.basename(canonicalSessionRoot), path.basename(canonicalConfigPath));
    await mkdir(path.dirname(runtimeConfigPath), { recursive: true, mode: 0o700 });
    const contents = await readFile(resolvedConfigPath);
    await writeFile(runtimeConfigPath, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
    environment.GODOT_RUNTIME_PORT = String(runtimePort);
    const cleanup = async () => {
      const stat = await lstat(environmentRoot);
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== environmentIdentity.dev || stat.ino !== environmentIdentity.ino || await realpath(environmentRoot) !== canonicalEnvironmentRoot) throw new Error("Runtime environment ownership changed.");
      await assertOwnedEnvironmentTree(environmentRoot);
      await rm(environmentRoot, { recursive: true, force: true });
    };
    return { environment, userRoot: runtimeUserRoot, sessionRoot: path.dirname(runtimeConfigPath), configPath: runtimeConfigPath, cleanup };
  } catch (error) {
    await rm(environmentRoot, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

function replaceRuntimeConfigPath(args: readonly string[], configPath: string, replacement: string): string[] {
  let matches = 0;
  const result = args.map(argument => {
    if (argument !== configPath) return argument;
    matches += 1;
    return replacement;
  });
  if (matches !== 1) throw new Error("Runtime bootstrap arguments did not contain exactly one typed config path.");
  return result;
}

async function assertOwnedEnvironmentTree(root: string): Promise<void> {
  const inspect = async (current: string): Promise<void> => {
    const stat = await lstat(current);
    if (stat.isSymbolicLink() || await realpath(current) !== path.resolve(current)) throw new Error("Runtime environment ownership changed.");
    if (stat.isDirectory()) for (const name of await readdir(current)) await inspect(path.join(current, name));
  };
  await inspect(root);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runServer().catch((error: unknown) => {
    createLogger("error").error("MCP server failed", { error: error instanceof Error ? error.message : String(error) });
    process.exitCode = 1;
  });
}
