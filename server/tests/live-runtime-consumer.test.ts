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
import { acquireWithCleanup, allocateLoopbackPort, captureBoundedOutput, cleanupLiveProject as cleanupIsolatedProject, createIsolatedGodotProject, createMinimalGodotEnvironment, installAddonIntoIsolatedProject, launchWithPortRetry, liveTimeoutBudget, removeVerifiedIsolatedProject, runCleanupSteps, terminateProcessTree, waitForPidExit, waitForProcessConnection } from "./live-support.js";

interface LaunchResult { sessionId: string; mode: "normal"; pid: number; startedAt: number; bridgeTransport?: "socket" | "file" }
interface RuntimeSceneTree { sessionId: string; nodes: Array<{ path: string; name: string; type: string; depth: number }>; truncated: { nodes: boolean; depth: boolean; bytes: boolean; children: boolean } }
interface ManagedEditor {
  child: ChildProcess;
  capture: ReturnType<typeof captureBoundedOutput>;
  bridge: JsonRpcClient;
  port: number;
  diagnostics(): string;
}
interface LiveProject { projectPath: string; isolatedProjectPath: string; editor: ManagedEditor; editorPort: number; runtimePort: number; environment: NodeJS.ProcessEnv; suiteOwned?: true }

const godotPath = process.env.GODOT_PATH;
const consumerProjectInput = process.env.GODOT_CONSUMER_PROJECT_PATH;
const consumerScene = process.env.GODOT_CONSUMER_SCENE ?? "res://main.tscn";
const consumerExpectedRoot = process.env.GODOT_CONSUMER_EXPECT_ROOT ?? ".";
const consumerDescribe = consumerProjectInput ? describe : describe.skip;
const fixtureDescribe = godotPath ? describe : describe.skip;
const repository = resolve("..");
const fixtureProjectSource = join(repository, "server", "tests", "fixtures", "godot_project", "phase5_3d");
const token = "consumer-live-token-0123456789abcdef";
const LAUNCH_ATTEMPTS = 3;
const CONNECT_TIMEOUT_MS = 20_000;
const TERMINATE_TIMEOUT_MS = 7_000;
const KILL_TIMEOUT_MS = 2_000;
const PREPARE_TIMEOUT_MS = liveTimeoutBudget({ attempts: LAUNCH_ATTEMPTS, connectMs: CONNECT_TIMEOUT_MS, terminateMs: TERMINATE_TIMEOUT_MS, killMs: KILL_TIMEOUT_MS, proofMs: process.platform === "win32" ? TERMINATE_TIMEOUT_MS : 0, reconnectMs: 0, marginMs: 5_000 });
const EXPECTED_SCENE_TREE_FAILURE = {
  code: "godot_error",
  message: "Runtime bridge returned an invalid response.",
  hint: "Launch a new runtime session with compatible bridge resources.",
};
let consumerProject: LiveProject | undefined;
let fixtureProject: LiveProject | undefined;
interface SuiteCleanupOwner { close(): Promise<void> }
const suiteCleanupOwners = new Set<SuiteCleanupOwner>();

function retainSuiteCleanup(close: () => Promise<void>): SuiteCleanupOwner {
  const owner: SuiteCleanupOwner = { async close() { await close(); suiteCleanupOwners.delete(owner); } };
  suiteCleanupOwners.add(owner);
  return owner;
}

async function closeOutstandingSuiteCleanup(): Promise<void> {
  let first: unknown;
  for (const owner of [...suiteCleanupOwners]) {
    try { await owner.close(); } catch (error) { first ??= error; }
  }
  if (first !== undefined) throw first;
}

function isContainedResPath(value: string): boolean {
  return value.startsWith("res://") && !value.includes("\\") && value.slice(6).split("/").every(part => part !== "" && part !== "." && part !== "..");
}

function validateConsumerConfiguration(): void {
  if (!consumerProjectInput) throw new Error("GODOT_CONSUMER_PROJECT_PATH must be set for consumer contract tests.");
  if (!godotPath) throw new Error("GODOT_PATH must be set when consumer inputs are provided.");
  if (!isContainedResPath(consumerScene)) throw new Error("GODOT_CONSUMER_SCENE must be a contained res:// path.");
  if (consumerExpectedRoot !== "." && !isContainedResPath(`res://${consumerExpectedRoot}`)) throw new Error("GODOT_CONSUMER_EXPECT_ROOT must be a relative scene-tree path.");
}

function redactedDiagnostics(editor: { capture: ReturnType<typeof captureBoundedOutput> }): string {
  return editor.capture.diagnostics().replaceAll(token, "[redacted]");
}

async function terminateEditor(editor: ManagedEditor): Promise<void> {
  const { child } = editor;
  editor.bridge.stop();
  await terminateProcessTree({ child, pid: child.pid, platform: process.platform, terminateMs: TERMINATE_TIMEOUT_MS, killMs: KILL_TIMEOUT_MS, terminateWindowsProcessTree: async (pid, timeoutMs) => terminateWindowsProcessTree(pid, timeoutMs) });
  editor.capture.dispose();
}

async function prepareLiveProject(sourceProject: string, godotBinary: string): Promise<LiveProject> {
  const isolatedProjectPath = await createIsolatedGodotProject(sourceProject);
  let latestEditor: ManagedEditor | undefined;
  let latestRawChild: ChildProcess | undefined;
  let latestRawCapture: ReturnType<typeof captureBoundedOutput> | undefined;
  const stagedOwner = retainSuiteCleanup(async () => {
    if (latestEditor) await cleanupIsolatedProject(isolatedProjectPath, () => terminateEditor(latestEditor!));
    else if (latestRawChild) {
      await terminateProcessTree({ child: latestRawChild, pid: latestRawChild.pid, platform: process.platform, terminateMs: TERMINATE_TIMEOUT_MS, killMs: KILL_TIMEOUT_MS, terminateWindowsProcessTree: async (pid, timeoutMs) => terminateWindowsProcessTree(pid, timeoutMs) });
      latestRawCapture?.dispose();
    } else await removeVerifiedIsolatedProject(isolatedProjectPath);
  });
  try {
    const { projectPath } = await installAddonIntoIsolatedProject(join(repository, "addons", "godot_control_mcp"), isolatedProjectPath);
    const runtimePort = await allocateLoopbackPort();
    const editor = await launchWithPortRetry({
      attempts: LAUNCH_ATTEMPTS,
      allocatePort: allocateLoopbackPort,
      launch: async (port): Promise<ManagedEditor> => {
        const childEnvironment = await createMinimalGodotEnvironment(projectPath, token, port, process.env, process.platform, { runtimePort });
        const child = spawn(godotBinary, ["--editor", "--headless", "--path", projectPath], {
          env: childEnvironment,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          detached: process.platform !== "win32",
        });
        latestRawChild = child;
        if (!child.stdout || !child.stderr) throw new Error("Godot diagnostic pipes were not created.");
        const capture = captureBoundedOutput(child.stdout, child.stderr, 16_384, [token]);
        latestRawCapture = capture;
        const bridge = new JsonRpcClient({ url: `ws://127.0.0.1:${port}`, token, logger: createLogger("error") });
        const managed: ManagedEditor = { child, capture, bridge, port, diagnostics: () => redactedDiagnostics({ capture }) };
        latestEditor = managed;
        latestRawChild = undefined;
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
    const environment = await createMinimalGodotEnvironment(projectPath, token, editor.port, process.env, process.platform, { runtimePort });
    return { projectPath, isolatedProjectPath, editor, editorPort: editor.port, runtimePort, environment, suiteOwned: true };
  } catch (error) {
    await runCleanupSteps(error, [() => stagedOwner.close()]);
    throw error;
  }
}

async function cleanupLiveProject(liveProject: LiveProject | undefined): Promise<void> {
  await closeOutstandingSuiteCleanup();
  if (suiteCleanupOwners.size > 0) throw new Error("Runtime/editor cleanup ownership remains unproven; preserving staged project.");
  if (!liveProject || liveProject.suiteOwned) return;
  await cleanupIsolatedProject(liveProject.isolatedProjectPath, () => terminateEditor(liveProject.editor));
}

async function createHarness(liveProject: LiveProject, clientName: string) {
  const acquired = await acquireWithCleanup(async owner => {
    const bridge = new JsonRpcClient({ url: `ws://127.0.0.1:${liveProject.editorPort}`, token, logger: createLogger("error") });
    owner.defer(async () => { bridge.stop(); });
    bridge.start();
    await waitForProcessConnection({
      child: liveProject.editor.child,
      isConnected: () => bridge.getStatus().state === "connected",
      diagnostics: () => redactedDiagnostics(liveProject.editor),
      timeoutMs: CONNECT_TIMEOUT_MS,
    });
    const configEnvironment = { GODOT_MCP_TOKEN: token, GODOT_PATH: godotPath, GODOT_PROJECT_PATH: liveProject.projectPath, GODOT_MCP_PORT: String(liveProject.editorPort), GODOT_RUNTIME_PORT: String(liveProject.runtimePort) };
    const config = resolveConfig(configEnvironment, liveProject.projectPath, process.platform);
    const runtime = createRuntimeService(config, bridge, { environment: liveProject.environment, runtimePort: liveProject.runtimePort });
    owner.defer(() => runtime.close());
    const server = createServer({ bridge, runtime, debug: runtime });
    owner.defer(() => server.close());
    const client = new Client({ name: clientName, version: "1" });
    owner.defer(() => client.close());
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return { client, close: () => owner.close() };
  });
  const suiteOwner = retainSuiteCleanup(acquired.close);
  return { client: acquired.client, close: () => suiteOwner.close() };
}

function retainRuntimeCleanup(h: { client: Client; close: () => Promise<void> }, session: () => string | undefined, pid: () => number | undefined): SuiteCleanupOwner {
  const steps = [
    async () => { const id = session(); if (id) await call(h.client, "godot_stop_project", { sessionId: id }); },
    async () => { await h.close(); },
    async () => { const value = pid(); if (value) await waitForPidExit(value, 7_000); },
  ];
  const entries = steps.map(run => ({ run, done: false }));
  let closed = false; let closing: Promise<void> | undefined;
  const owner: SuiteCleanupOwner = {
    async close() {
      if (closed) return;
      if (closing) return closing;
      closing = (async () => {
        let first: unknown;
        for (const entry of entries) {
          if (entry.done) continue;
          try { await entry.run(); entry.done = true; } catch (error) { first ??= error; }
        }
        if (first !== undefined) throw first;
        closed = true; suiteCleanupOwners.delete(owner);
      })();
      try { await closing; } finally { closing = undefined; }
    },
  };
  suiteCleanupOwners.add(owner);
  return owner;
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
  expect(tree.truncated).toEqual({ nodes: false, depth: false, bytes: false, children: false });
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

  afterAll(async () => { await cleanupLiveProject(consumerProject); }, PREPARE_TIMEOUT_MS);

  test("launches the configured consumer scene and proves health, expected root tree, snapshot, and cleanup", async () => {
    const h = await createHarness(consumerProject!, "runtime-consumer-live");
    let sessionId: string | undefined;
    let pid: number | undefined;
    const ownership = retainRuntimeCleanup(h, () => sessionId, () => pid);
    let primary: unknown;
    try {
      const launch = await call<LaunchResult>(h.client, "godot_run_project", { scene: consumerScene });
      sessionId = launch.sessionId;
      pid = launch.pid;
      expect(launch.mode).toBe("normal");
      expect(pid).toBeGreaterThan(0);
      const health = await call<any>(h.client, "godot_runtime_status", { sessionId });
      expect(health).toMatchObject({ sessionId, ready: true, manifestVersion: 2, protocolVersion: 2 });
      const tree = await call<RuntimeSceneTree>(h.client, "godot_runtime_scene_tree", { sessionId, maxDepth: 8 });
      expect(tree.sessionId).toBe(sessionId);
      expect(tree.truncated).toEqual({ nodes: false, depth: false, bytes: false, children: false });
      const expectedRoot = tree.nodes.find(node => node.path === consumerExpectedRoot);
      expect(expectedRoot).toEqual(expect.objectContaining({ path: consumerExpectedRoot, name: expect.any(String), type: expect.any(String), depth: expect.any(Number) }));
      const snapshot = await call<any>(h.client, "godot_runtime_snapshot", { sessionId, nodes: [{ path: consumerExpectedRoot, fields: [] }] });
      expect(snapshot).toMatchObject({ sessionId, physicsFrame: expect.any(Number), renderFrame: expect.any(Number), nodes: [expect.objectContaining({ path: consumerExpectedRoot, class: expectedRoot!.type, values: {} })] });
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      await runCleanupSteps(primary, [() => ownership.close()]);
    }
  }, 45_000);
});

fixtureDescribe("phase5 3D fixture runtime scene-tree regression", () => {
  beforeAll(async () => {
    fixtureProject = await prepareLiveProject(fixtureProjectSource, godotPath!);
  }, PREPARE_TIMEOUT_MS);

  afterAll(async () => { await cleanupLiveProject(fixtureProject); }, PREPARE_TIMEOUT_MS);

  test("launches res://main.tscn and returns the normal scene tree", async () => {
    const h = await createHarness(fixtureProject!, "runtime-phase5-3d-live");
    let sessionId: string | undefined;
    let pid: number | undefined;
    const ownership = retainRuntimeCleanup(h, () => sessionId, () => pid);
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
      await runCleanupSteps(primary, [() => ownership.close()]);
    }
  }, 45_000);
});
