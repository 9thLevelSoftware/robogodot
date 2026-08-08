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
import { mkdtemp } from "node:fs/promises";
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
      try { await client.prepare(prepared); } catch (error) { await bootstrap.cleanup(prepared); throw error; }
      let artifactsClosed = false;
      const closeArtifacts = async () => { if (artifactsClosed) return; await bootstrap.cleanup(prepared); artifactsClosed = true; };
      const runtimeEnvironment = { ...(serviceOptions.environment ?? {}), GODOT_RUNTIME_PORT: String(runtimePort) };
      const processOptions = { ...paths, args: [...(mode === "debug" ? ["--remote-debug", `tcp://127.0.0.1:${debugPort}`] : []), ...prepared.args, ...(options.args ?? [])], env: runtimeEnvironment, ...(serviceOptions.environment ? { inheritEnv: false as const } : {}) };
      return {
        process: processOptions,
        close: closeArtifacts,
        connect: async () => {
          const transport = await client.connect(prepared);
          return { attachment: { request: client.request.bind(client), close: client.close.bind(client) }, root: prepared.sessionRoot, transport };
        },
      };
    }, mode === "debug" ? { host: "127.0.0.1", port: config.dapPort, timeoutMs: options.timeoutMs ?? 15_000, ...(options.initialBreakpoints ? { initialBreakpoints: options.initialBreakpoints } : {}) } : undefined);
  };
  return {
    redactError: coordinator.redactError.bind(coordinator),
    launch: (mode, options) => mode === "normal" ? launchIntegrated("normal", options) : launchIntegrated("debug", options),
    stop: coordinator.stop.bind(coordinator), output: coordinator.output.bind(coordinator), sceneTree: coordinator.sceneTree.bind(coordinator), getNode: coordinator.getNode.bind(coordinator), input: coordinator.input.bind(coordinator), screenshot: coordinator.screenshot.bind(coordinator),
    debugLaunch: options => launchIntegrated("debug", options), debugSetBreakpoints: coordinator.debugSetBreakpoints.bind(coordinator), debugContinue: coordinator.debugContinue.bind(coordinator), debugStep: coordinator.debugStep.bind(coordinator), debugStack: coordinator.debugStack.bind(coordinator), debugInspect: coordinator.debugInspect.bind(coordinator), close: coordinator.close.bind(coordinator),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runServer().catch((error: unknown) => {
    createLogger("error").error("MCP server failed", { error: error instanceof Error ? error.message : String(error) });
    process.exitCode = 1;
  });
}
