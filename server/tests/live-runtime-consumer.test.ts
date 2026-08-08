import { spawn, type ChildProcess } from "node:child_process";
import { resolve, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { JsonRpcClient } from "../src/bridge/ws-client.js";
import { resolveConfig } from "../src/config.js";
import { createRuntimeService } from "../src/index.js";
import { createLogger } from "../src/logger.js";
import { createServer } from "../src/server.js";
import { terminateWindowsProcessTree } from "../src/lsp/host.js";
import { acquireWithCleanup, allocateLoopbackPort, captureBoundedOutput, createIsolatedGodotProject, installAddonIntoIsolatedProject, launchWithPortRetry, liveTimeoutBudget, removeVerifiedIsolatedProject, runCleanupSteps, waitForPidExit, waitForProcessConnection, waitForProcessExit } from "./live-support.js";

interface LaunchResult { sessionId: string; mode: "normal"; pid: number; startedAt: number; bridgeTransport?: "socket" | "file" }
interface RuntimeSceneTree { sessionId: string; nodes: Array<{ path: string; name: string; type: string; depth: number }>; truncated: { nodes: boolean; depth: boolean } }
interface ManagedEditor {
  child: ChildProcess;
  capture: ReturnType<typeof captureBoundedOutput>;
  bridge: JsonRpcClient;
  port: number;
  diagnostics(): string;
}
interface LiveProject { projectPath: string; isolatedProjectPath: string; editor: ManagedEditor; editorPort: number }

const godotPath = process.env.GODOT_PATH;
const consumerProjectInput = process.env.GODOT_CONSUMER_PROJECT_PATH;
const consumerScene = process.env.GODOT_CONSUMER_SCENE;
// GODOT_CONSUMER_EXPECT_ROOT is intentionally not consumed here. Task 5 must introduce and assert this optional variable when scene-tree success is required.
const consumerInputsPresent = [consumerProjectInput, consumerScene].some(value => value !== undefined);
const consumerDescribe = consumerInputsPresent ? describe : describe.skip;
const fixtureDescribe = godotPath ? describe : describe.skip;
const repository = resolve("..");
const fixtureProjectSource = join(repository, "server", "tests", "fixtures", "godot_project", "phase5_3d");
const token = "consumer-live-token-0123456789abcdef";
const LAUNCH_ATTEMPTS = 3;
const CONNECT_TIMEOUT_MS = 20_000;
const TERMINATE_TIMEOUT_MS = 7_000;
const KILL_TIMEOUT_MS = 2_000;
const PREPARE_TIMEOUT_MS = liveTimeoutBudget({ attempts: LAUNCH_ATTEMPTS, connectMs: CONNECT_TIMEOUT_MS, terminateMs: TERMINATE_TIMEOUT_MS, reconnectMs: 0, marginMs: 5_000 });
const EXPECTED_SCENE_TREE_FAILURE = {
  code: "godot_error",
  message: "Runtime bridge returned an invalid response.",
  hint: "Launch a new runtime session with compatible bridge resources.",
};
let consumerProject: LiveProject | undefined;
let fixtureProject: LiveProject | undefined;

function isContainedResPath(value: string): boolean {
  return value.startsWith("res://") && !value.includes("\\") && value.slice(6).split("/").every(part => part !== "" && part !== "." && part !== "..");
}

function validateConsumerConfiguration(): void {
  if (!consumerProjectInput || !consumerScene) throw new Error("GODOT_CONSUMER_PROJECT_PATH and GODOT_CONSUMER_SCENE must be set together.");
  if (!godotPath) throw new Error("GODOT_PATH must be set when consumer inputs are provided.");
  if (!isContainedResPath(consumerScene)) throw new Error("GODOT_CONSUMER_SCENE must be a contained res:// path.");
}

function redactedDiagnostics(editor: { capture: ReturnType<typeof captureBoundedOutput> }): string {
  return editor.capture.diagnostics().replaceAll(token, "[redacted]");
}

function processGroupIsAlive(pid: number): boolean {
  try { process.kill(-pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try { process.kill(-pid, signal); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // The exact-child signal below remains authoritative when macOS refuses a
    // group signal after the leader has begun exiting; descendant liveness is
    // still checked before the isolated project is removed.
    if (code === "ESRCH" || code === "EPERM") return;
    throw error;
  }
}

async function terminateEditor(editor: ManagedEditor): Promise<void> {
  const { child } = editor;
  const pid = child.pid;
  try {
    editor.bridge.stop();
    if (pid === undefined) {
      if (child.exitCode === null) child.kill("SIGTERM");
      await waitForProcessExit(child, TERMINATE_TIMEOUT_MS);
      return;
    }
    if (process.platform === "win32") {
      if (child.exitCode === null) {
        try { await terminateWindowsProcessTree(pid, TERMINATE_TIMEOUT_MS); }
        catch {
          if (child.exitCode === null) child.kill("SIGTERM");
        }
        await waitForProcessExit(child, TERMINATE_TIMEOUT_MS);
      }
      await waitForPidExit(pid, TERMINATE_TIMEOUT_MS);
      return;
    }

    if (processGroupIsAlive(pid)) signalProcessGroup(pid, "SIGTERM");
    if (child.exitCode === null) child.kill("SIGTERM");
    try {
      if (child.exitCode === null) await waitForProcessExit(child, TERMINATE_TIMEOUT_MS);
      await waitForPidExit(pid, TERMINATE_TIMEOUT_MS, processGroupIsAlive);
    } catch (termError) {
      try { signalProcessGroup(pid, "SIGKILL"); }
      catch { if (child.exitCode === null) child.kill("SIGKILL"); }
      if (child.exitCode === null) child.kill("SIGKILL");
      try { await waitForProcessExit(child, KILL_TIMEOUT_MS); }
      catch { throw termError; }
      await waitForPidExit(pid, KILL_TIMEOUT_MS, processGroupIsAlive);
    }
  } finally {
    editor.capture.dispose();
  }
}

async function prepareLiveProject(sourceProject: string, godotBinary: string): Promise<LiveProject> {
  const isolatedProjectPath = await createIsolatedGodotProject(sourceProject);
  let latestEditor: ManagedEditor | undefined;
  try {
    const { projectPath } = await installAddonIntoIsolatedProject(join(repository, "addons", "godot_control_mcp"), isolatedProjectPath);
    const editor = await launchWithPortRetry({
      attempts: LAUNCH_ATTEMPTS,
      allocatePort: allocateLoopbackPort,
      launch: (port): ManagedEditor => {
        const child = spawn(godotBinary, ["--editor", "--headless", "--path", projectPath], {
          env: { ...process.env, GODOT_MCP_TOKEN: token, GODOT_MCP_PORT: String(port) },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          detached: process.platform !== "win32",
        });
        if (!child.stdout || !child.stderr) throw new Error("Godot diagnostic pipes were not created.");
        const capture = captureBoundedOutput(child.stdout, child.stderr);
        const bridge = new JsonRpcClient({ url: `ws://127.0.0.1:${port}`, token, logger: createLogger("error") });
        const managed: ManagedEditor = { child, capture, bridge, port, diagnostics: () => redactedDiagnostics({ capture }) };
        latestEditor = managed;
        bridge.start();
        return managed;
      },
      waitUntilConnected: async (managed) => waitForProcessConnection({
        child: managed.child,
        isConnected: () => managed.bridge.getStatus().state === "connected",
        diagnostics: managed.diagnostics,
        timeoutMs: CONNECT_TIMEOUT_MS,
      }),
      terminate: async (managed) => terminateEditor(managed),
      diagnostics: (managed) => managed.diagnostics(),
      shouldRetry: (_error, managed) => /address already in use|ERR_ALREADY_IN_USE|could not listen[^\n]*error 22/i.test(managed.diagnostics()),
    });
    editor.bridge.stop();
    return { projectPath, isolatedProjectPath: projectPath, editor, editorPort: editor.port };
  } catch (error) {
    await runCleanupSteps(error, [async () => {
      if (latestEditor) await terminateEditor(latestEditor);
      await removeVerifiedIsolatedProject(isolatedProjectPath);
    }]);
    throw error;
  }
}

async function cleanupLiveProject(liveProject: LiveProject | undefined): Promise<void> {
  if (!liveProject) return;
  await runCleanupSteps(undefined, [async () => {
    await terminateEditor(liveProject.editor);
    await removeVerifiedIsolatedProject(liveProject.isolatedProjectPath);
  }]);
}

async function createHarness(liveProject: LiveProject, clientName: string) {
  return acquireWithCleanup(async owner => {
    const runtimePort = await allocateLoopbackPort();
    const hadRuntime = Object.hasOwn(process.env, "GODOT_RUNTIME_PORT");
    const oldRuntime = process.env.GODOT_RUNTIME_PORT;
    owner.defer(async () => { hadRuntime ? process.env.GODOT_RUNTIME_PORT = oldRuntime! : delete process.env.GODOT_RUNTIME_PORT; });
    process.env.GODOT_RUNTIME_PORT = String(runtimePort);
    const bridge = new JsonRpcClient({ url: `ws://127.0.0.1:${liveProject.editorPort}`, token, logger: createLogger("error") });
    owner.defer(async () => { bridge.stop(); });
    bridge.start();
    await waitForProcessConnection({
      child: liveProject.editor.child,
      isConnected: () => bridge.getStatus().state === "connected",
      diagnostics: () => redactedDiagnostics(liveProject.editor),
      timeoutMs: CONNECT_TIMEOUT_MS,
    });
    const config = resolveConfig({ ...process.env, GODOT_MCP_TOKEN: token, GODOT_PATH: godotPath, GODOT_PROJECT_PATH: liveProject.projectPath, GODOT_MCP_PORT: String(liveProject.editorPort), GODOT_RUNTIME_PORT: String(runtimePort) }, liveProject.projectPath, process.platform);
    const runtime = createRuntimeService(config, bridge);
    owner.defer(() => runtime.close());
    const server = createServer({ bridge, runtime, debug: runtime });
    owner.defer(() => server.close());
    const client = new Client({ name: clientName, version: "1" });
    owner.defer(() => client.close());
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return { client, close: () => owner.close() };
  });
}

async function call<T>(client: Client, name: string, args: Record<string, unknown>): Promise<T> {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) {
    const first = Array.isArray(result.content) ? result.content[0] : undefined;
    const message = first && typeof first === "object" && "text" in first && typeof first.text === "string" ? first.text : JSON.stringify(result.structuredContent);
    throw new Error(message);
  }
  if (result.structuredContent === undefined) throw new Error(`MCP tool ${name} returned no structured content.`);
  return result.structuredContent as T;
}

async function assertCurrentSceneTreeFailure(client: Client, sessionId: string): Promise<void> {
  const result = await client.callTool({ name: "godot_runtime_scene_tree", arguments: { sessionId, maxDepth: 8 } });
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  const first = Array.isArray(result.content) ? result.content[0] : undefined;
  const text = first && typeof first === "object" && "text" in first && typeof first.text === "string" ? first.text : undefined;
  expect(text).toEqual(expect.any(String));
  const payload = JSON.parse(text!);
  expect(payload).toEqual(EXPECTED_SCENE_TREE_FAILURE);
}

async function assertCurrentSceneTreeSuccess(client: Client, sessionId: string): Promise<void> {
  const tree = await call<RuntimeSceneTree>(client, "godot_runtime_scene_tree", { sessionId, maxDepth: 8 });
  expect(tree.sessionId).toBe(sessionId);
  expect(tree.truncated).toEqual({ nodes: false, depth: false });
  expect(tree.nodes).toEqual(expect.arrayContaining([
    { path: ".", name: "RuntimeFixture3D", type: "Node3D", depth: 0 },
    { path: "CharacterBody3D", name: "CharacterBody3D", type: "CharacterBody3D", depth: 1 },
    { path: "CharacterBody3D/CollisionShape3D", name: "CollisionShape3D", type: "CollisionShape3D", depth: 2 },
    { path: "StaticBody3D", name: "StaticBody3D", type: "StaticBody3D", depth: 1 },
    { path: "StaticBody3D/CollisionShape3D", name: "CollisionShape3D", type: "CollisionShape3D", depth: 2 },
    { path: "SubViewport", name: "SubViewport", type: "SubViewport", depth: 1 },
  ]));
}

consumerDescribe("consumer runtime scene-tree regression", () => {
  beforeAll(async () => {
    validateConsumerConfiguration();
    consumerProject = await prepareLiveProject(resolve(consumerProjectInput!), godotPath!);
  }, PREPARE_TIMEOUT_MS);

  afterAll(async () => { await cleanupLiveProject(consumerProject); });

  test("launches the configured consumer scene through the public MCP path", async () => {
    const h = await createHarness(consumerProject!, "runtime-consumer-live");
    let sessionId: string | undefined;
    let pid: number | undefined;
    let primary: unknown;
    try {
      const launch = await call<LaunchResult>(h.client, "godot_run_project", { scene: consumerScene });
      sessionId = launch.sessionId;
      pid = launch.pid;
      expect(launch.mode).toBe("normal");
      expect(pid).toBeGreaterThan(0);
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      await runCleanupSteps(primary, [
        async () => { if (sessionId) await call(h.client, "godot_stop_project", { sessionId }); },
        () => h.close(),
        async () => { if (pid) await waitForPidExit(pid, 7_000); },
      ]);
    }
  }, 45_000);

  test("returns the exact current invalid scene-tree response", async () => {
    const h = await createHarness(consumerProject!, "runtime-consumer-live");
    let sessionId: string | undefined;
    let pid: number | undefined;
    let primary: unknown;
    try {
      const launch = await call<LaunchResult>(h.client, "godot_run_project", { scene: consumerScene });
      sessionId = launch.sessionId;
      pid = launch.pid;
      expect(launch.mode).toBe("normal");
      expect(pid).toBeGreaterThan(0);
      await assertCurrentSceneTreeFailure(h.client, sessionId);
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      await runCleanupSteps(primary, [
        async () => { if (sessionId) await call(h.client, "godot_stop_project", { sessionId }); },
        () => h.close(),
        async () => { if (pid) await waitForPidExit(pid, 7_000); },
      ]);
    }
  }, 45_000);
  // Task 5 will turn this known-failure regression into a normal successful full-contract assertion.
});

fixtureDescribe("phase5 3D fixture runtime scene-tree regression", () => {
  beforeAll(async () => {
    fixtureProject = await prepareLiveProject(fixtureProjectSource, godotPath!);
  }, PREPARE_TIMEOUT_MS);

  afterAll(async () => { await cleanupLiveProject(fixtureProject); });

  test("launches res://main.tscn and returns the normal scene tree", async () => {
    const h = await createHarness(fixtureProject!, "runtime-phase5-3d-live");
    let sessionId: string | undefined;
    let pid: number | undefined;
    let primary: unknown;
    try {
      const launch = await call<LaunchResult>(h.client, "godot_run_project", { scene: "res://main.tscn" });
      sessionId = launch.sessionId;
      pid = launch.pid;
      expect(launch.mode).toBe("normal");
      expect(pid).toBeGreaterThan(0);
      await assertCurrentSceneTreeSuccess(h.client, sessionId);
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      await runCleanupSteps(primary, [
        async () => { if (sessionId) await call(h.client, "godot_stop_project", { sessionId }); },
        () => h.close(),
        async () => { if (pid) await waitForPidExit(pid, 7_000); },
      ]);
    }
  }, 45_000);
});
