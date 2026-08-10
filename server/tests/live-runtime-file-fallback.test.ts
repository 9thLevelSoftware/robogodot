import { spawn, type ChildProcess } from "node:child_process";
import { createServer as createNetServer, type Server } from "node:net";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { JsonRpcClient } from "../src/bridge/ws-client.js";
import { resolveConfig } from "../src/config.js";
import { createRuntimeService } from "../src/index.js";
import { createLogger } from "../src/logger.js";
import { createServer } from "../src/server.js";
import { terminateWindowsProcessTree } from "../src/lsp/host.js";
import { acquireWithCleanup, allocateLoopbackPort, captureBoundedOutput, cleanupLiveProject, createIsolatedGodotProject, createMinimalGodotEnvironment, installAddonIntoIsolatedProject, launchWithPortRetry, liveTimeoutBudget, runCleanupSteps, terminateProcessTree, waitForPidExit, waitForProcessConnection } from "./live-support.js";

interface RuntimeSceneTree { sessionId: string; nodes: Array<{ path: string; name: string; type: string; depth: number }>; truncated: { nodes: boolean; depth: boolean; bytes: boolean; children: boolean } }
interface ManagedEditor { child: ChildProcess; capture: ReturnType<typeof captureBoundedOutput>; bridge: JsonRpcClient; port: number; diagnostics(): string }
interface LiveProject { projectPath: string; isolatedProjectPath: string; editor: ManagedEditor; editorPort: number; runtimePort: number; environment: NodeJS.ProcessEnv }

const godotPath = process.env.GODOT_PATH;
const liveDescribe = godotPath ? describe : describe.skip;
const repository = resolve("..");
const fixtureProjectSource = join(repository, "tests", "fixtures", "godot_project");
const token = "phase5-file-live-token-0123456789abcdef";
const LAUNCH_ATTEMPTS = 3;
const CONNECT_TIMEOUT_MS = 20_000;
const TERMINATE_TIMEOUT_MS = 7_000;
const KILL_TIMEOUT_MS = 2_000;
const PREPARE_TIMEOUT_MS = liveTimeoutBudget({ attempts: LAUNCH_ATTEMPTS, connectMs: CONNECT_TIMEOUT_MS, terminateMs: TERMINATE_TIMEOUT_MS, killMs: KILL_TIMEOUT_MS, proofMs: process.platform === "win32" ? TERMINATE_TIMEOUT_MS : 0, reconnectMs: 0, marginMs: 5_000 });
let liveProject: LiveProject | undefined;
let blocker: Server | undefined;

function redactedDiagnostics(editor: ManagedEditor): string { return editor.capture.diagnostics().replaceAll(token, "[redacted]"); }

async function terminateEditor(editor: ManagedEditor): Promise<void> {
  editor.bridge.stop();
  await terminateProcessTree({ child: editor.child, pid: editor.child.pid, platform: process.platform, terminateMs: TERMINATE_TIMEOUT_MS, killMs: KILL_TIMEOUT_MS, terminateWindowsProcessTree: async (pid, timeoutMs) => terminateWindowsProcessTree(pid, timeoutMs) });
  editor.capture.dispose();
}

async function prepareLiveProject(sourceProject: string, godotBinary: string): Promise<LiveProject> {
  const isolatedProjectPath = await createIsolatedGodotProject(sourceProject);
  let latestEditor: ManagedEditor | undefined;
  let latestRawChild: ChildProcess | undefined;
  let latestRawCapture: ReturnType<typeof captureBoundedOutput> | undefined;
  try {
    const { projectPath } = await installAddonIntoIsolatedProject(join(repository, "addons", "godot_control_mcp"), isolatedProjectPath);
    await cp(join(repository, "server", "tests", "fixtures", "godot_project", "phase5_3d"), join(projectPath, "phase5_3d"), { recursive: true });
    const runtimePort = await allocateLoopbackPort();
    const editor = await launchWithPortRetry({
      attempts: LAUNCH_ATTEMPTS,
      allocatePort: allocateLoopbackPort,
      launch: async (port): Promise<ManagedEditor> => {
        const environment = await createMinimalGodotEnvironment(projectPath, token, port, process.env, process.platform, { runtimePort });
        const child = spawn(godotBinary, ["--editor", "--headless", "--path", projectPath], { env: environment, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
        latestRawChild = child;
        if (!child.stdout || !child.stderr) throw new Error("Godot diagnostic pipes were not created.");
        const capture = captureBoundedOutput(child.stdout, child.stderr, 16_384, [token]);
        latestRawCapture = capture;
        const bridge = new JsonRpcClient({ url: `ws://127.0.0.1:${port}`, token, logger: createLogger("error") });
        const managed: ManagedEditor = { child, capture, bridge, port, diagnostics: () => redactedDiagnostics({ child, capture, bridge, port, diagnostics: () => "" }) };
        latestEditor = managed;
        latestRawChild = undefined;
        bridge.start();
        return managed;
      },
      waitUntilConnected: async managed => waitForProcessConnection({ child: managed.child, isConnected: () => managed.bridge.getStatus().state === "connected", diagnostics: managed.diagnostics, timeoutMs: CONNECT_TIMEOUT_MS }),
      terminate: async managed => terminateEditor(managed),
      diagnostics: managed => managed.diagnostics(),
      shouldRetry: (_error, managed) => /address already in use|ERR_ALREADY_IN_USE|could not listen[^\n]*error 22/i.test(managed.diagnostics()),
    });
    editor.bridge.stop();
    const environment = await createMinimalGodotEnvironment(projectPath, token, editor.port, process.env, process.platform, { runtimePort });
    return { projectPath, isolatedProjectPath, editor, editorPort: editor.port, runtimePort, environment };
  } catch (error) {
    await runCleanupSteps(error, [async () => {
      if (latestEditor) await cleanupLiveProject(isolatedProjectPath, () => terminateEditor(latestEditor!));
      else if (latestRawChild) {
        await terminateProcessTree({ child: latestRawChild, pid: latestRawChild.pid, platform: process.platform, terminateMs: TERMINATE_TIMEOUT_MS, killMs: KILL_TIMEOUT_MS, terminateWindowsProcessTree: async (pid, timeoutMs) => terminateWindowsProcessTree(pid, timeoutMs) });
        latestRawCapture?.dispose();
      }
    }]);
    throw error;
  }
}

async function createHarness(project: LiveProject) {
  const acquired = await acquireWithCleanup(async owner => {
    const bridge = new JsonRpcClient({ url: `ws://127.0.0.1:${project.editorPort}`, token, logger: createLogger("error") });
    owner.defer(() => { bridge.stop(); });
    bridge.start();
    await waitForProcessConnection({ child: project.editor.child, isConnected: () => bridge.getStatus().state === "connected", diagnostics: () => redactedDiagnostics(project.editor), timeoutMs: CONNECT_TIMEOUT_MS });
    const config = resolveConfig({ GODOT_MCP_TOKEN: token, GODOT_PATH: godotPath, GODOT_PROJECT_PATH: project.projectPath, GODOT_MCP_PORT: String(project.editorPort), GODOT_RUNTIME_PORT: String(project.runtimePort) }, project.projectPath, process.platform);
    const runtime = createRuntimeService(config, bridge, { environment: project.environment, runtimePort: project.runtimePort });
    owner.defer(() => runtime.close());
    const server = createServer({ bridge, runtime, debug: runtime });
    owner.defer(() => server.close());
    const client = new Client({ name: "phase5-file-fallback-live", version: "1" });
    owner.defer(() => client.close());
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return { client, close: () => owner.close() };
  });
  return { client: acquired.client, close: acquired.close };
}

async function call<T = any>(client: Client, name: string, args: Record<string, unknown>): Promise<T> {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) throw new Error(String((((result as any).content ?? [])[0] as any)?.text ?? "Runtime tool failed."));
  return result.structuredContent as T;
}

async function verifyScreenshotArtifact(shot: any, sessionId: string): Promise<string> {
  expect(isAbsolute(shot.path)).toBe(false);
  expect(isAbsolute(shot.absolutePath)).toBe(true);
  const segments = shot.path.split("/");
  expect(segments.every((part: string) => part && part !== "." && part !== "..")).toBe(true);
  const root = resolve(shot.absolutePath, ...segments.map(() => ".."));
  const canonicalRoot = await realpath(root);
  const absolute = await realpath(shot.absolutePath);
  expect(basename(canonicalRoot)).toBe(sessionId);
  expect(basename(dirname(canonicalRoot))).toBe(".mcp");
  expect(await realpath(resolve(canonicalRoot, ...segments))).toBe(absolute);
  const bytes = await readFile(absolute);
  expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  expect(bytes.toString("ascii", 12, 16)).toBe("IHDR");
  expect(bytes.readUInt32BE(16)).toBe(shot.width);
  expect(bytes.readUInt32BE(20)).toBe(shot.height);
  expect(bytes.length).toBe(shot.bytes);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(shot.sha256);
  return canonicalRoot;
}

liveDescribe("explicit forced file-fallback runtime matrix", () => {
  beforeAll(async () => {
    liveProject = await prepareLiveProject(fixtureProjectSource, godotPath!);
    blocker = createNetServer(socket => socket.destroy());
    await new Promise<void>((resolveListen, reject) => { blocker!.once("error", reject); blocker!.listen(liveProject!.runtimePort, "127.0.0.1", () => resolveListen()); });
  }, PREPARE_TIMEOUT_MS);

  afterAll(async () => {
    if (blocker?.listening) await new Promise<void>(resolveClose => blocker!.close(() => resolveClose()));
    if (liveProject) await cleanupLiveProject(liveProject.isolatedProjectPath, () => terminateEditor(liveProject!.editor));
  }, PREPARE_TIMEOUT_MS);

  test("proves launch-health-tree-snapshot-input-physics-viewport-cleanup over file transport", async () => {
    const h = await createHarness(liveProject!);
    let sessionId: string | undefined;
    let pid: number | undefined;
    let artifactRoot: string | undefined;
    let subArtifactRoot: string | undefined;
    let primary: unknown;
    try {
      const launch = await call<any>(h.client, "godot_run_project", { scene: "res://phase5_3d/main.tscn" });
      sessionId = launch.sessionId;
      pid = launch.pid;
      expect(launch.bridgeTransport).toBe("file");
      const health = await call<any>(h.client, "godot_runtime_status", { sessionId });
      expect(health).toMatchObject({ sessionId, ready: true, manifestVersion: 2, protocolVersion: 2, capabilities: expect.objectContaining({ scene_tree: true, snapshot: true, input_observe: true, physics_probe: true, viewports: true, screenshot: true }) });
      const tree = await call<RuntimeSceneTree>(h.client, "godot_runtime_scene_tree", { sessionId, maxDepth: 8 });
      expect(tree).toMatchObject({ sessionId, truncated: { nodes: false, depth: false, bytes: false, children: false } });
      expect(tree.nodes).toEqual(expect.arrayContaining([
        { path: ".", name: "RuntimeFixture3D", type: "Node3D", depth: 0 },
        { path: "CharacterBody3D", name: "CharacterBody3D", type: "CharacterBody3D", depth: 1 },
        { path: "StaticBody3D", name: "StaticBody3D", type: "StaticBody3D", depth: 1 },
        { path: "SubViewport", name: "SubViewport", type: "SubViewport", depth: 1 },
      ]));
      await call(h.client, "godot_runtime_wait_physics", { sessionId, frames: 2 });
      const snapshot = await call<any>(h.client, "godot_runtime_snapshot", { sessionId, nodes: [{ path: "CharacterBody3D", fields: ["position", "velocity", "is_on_floor"] }] });
      expect(snapshot.nodes).toEqual(expect.arrayContaining([{ path: "CharacterBody3D", class: "CharacterBody3D", values: expect.objectContaining({ position: { type: "Vector3", x: 0, y: 1, z: 0 }, velocity: { type: "Vector3", x: 0, y: 0, z: 0 }, is_on_floor: expect.any(Boolean) }) }]));
      const vector = (x: number, y: number, z: number) => ({ type: "Vector3", x, y, z });
      const probe = await call<any>(h.client, "godot_runtime_physics_probe", { sessionId, type: "ray", from: vector(0, 2, 0), to: vector(0, -1, 0), collision_mask: 1, exclude: ["CharacterBody3D"] });
      expect(probe).toMatchObject({ sessionId, hit: true, collider_path: "StaticBody3D", collider_class: "StaticBody3D", normal: { type: "Vector3", y: 1 } });
      const observed = await call<any>(h.client, "godot_runtime_input_observe", { sessionId, input: { kind: "action", action: "phase5_3d_jump", mode: "release" }, waitPhysicsFrames: 60, snapshotNodes: [{ path: "CharacterBody3D", fields: ["is_on_floor"] }] });
      expect(observed).toMatchObject({ sessionId, receipt: { sessionId, accepted: true }, waitedPhysicsFrames: 60 });
      expect(observed.after.physicsFrame - observed.before.physicsFrame).toBeGreaterThanOrEqual(60);
      expect(observed.after.nodes).toEqual(expect.arrayContaining([expect.objectContaining({ path: "CharacterBody3D", values: expect.objectContaining({ is_on_floor: expect.any(Boolean) }) })]));
      const diagnostics = await call<any>(h.client, "godot_runtime_events", { sessionId, since: 0, limit: 500 });
      const nextDiagnostics = await call<any>(h.client, "godot_runtime_events", { sessionId, since: diagnostics.next, limit: 500 });
      expect(nextDiagnostics.events.every((event: any) => event.cursor >= diagnostics.next)).toBe(true);
      const invalidPhysics = await h.client.callTool({ name: "godot_runtime_physics_probe", arguments: { sessionId, type: "ray", from: vector(0, 0, 0), to: vector(20_000, 0, 0) } });
      expect(invalidPhysics.isError).toBe(true);
      expect(String((((invalidPhysics as any).content ?? [])[0] as any)?.text ?? "")).not.toContain(token);
      const unknownField = await call<any>(h.client, "godot_runtime_snapshot", { sessionId, nodes: [{ path: "CharacterBody3D", fields: ["not_a_runtime_field"] }] });
      expect(unknownField.nodes[0].values).toEqual({});
      const shot = await call<any>(h.client, "godot_runtime_screenshot", { sessionId, name: "file-fallback.png", afterRenderFrames: 3 });
      artifactRoot = await verifyScreenshotArtifact(shot, sessionId!);
      const subShot = await call<any>(h.client, "godot_runtime_screenshot", { sessionId, name: "file-fallback-subviewport.png", viewportPath: "SubViewport", afterRenderFrames: 3 });
      subArtifactRoot = await verifyScreenshotArtifact(subShot, sessionId!);
      const seededUnsafe = await call<any>(h.client, "godot_runtime_screenshot", { sessionId, name: "unsafe.png", afterRenderFrames: 0 });
      expect(seededUnsafe.path).toBe("shots/unsafe.png");
      const unsafeScreenshot = await h.client.callTool({ name: "godot_runtime_screenshot", arguments: { sessionId, name: "unsafe.png" } });
      expect(unsafeScreenshot.structuredContent).toBeUndefined();
      const unsafeScreenshotText = String((((unsafeScreenshot as any).content ?? [])[0] as any)?.text ?? "");
      expect(unsafeScreenshotText.length).toBeGreaterThan(0);
      expect(unsafeScreenshotText).not.toContain(token);
      const heldInput = await call<any>(h.client, "godot_runtime_input", { sessionId, kind: "action", action: "phase5_3d_jump", mode: "press_release", holdPhysicsFrames: 120 });
      expect(heldInput).toMatchObject({ sessionId, accepted: true, actionState: true, acceptedPhysicsFrame: expect.any(Number) });
      await call(h.client, "godot_stop_project", { sessionId });
      sessionId = undefined;
      await waitForPidExit(pid!, 7000);
      await expect(stat(artifactRoot!)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(stat(subArtifactRoot!)).rejects.toMatchObject({ code: "ENOENT" });
    } catch (error) {
      primary = error;
      if (error instanceof Error) error.message += `\n${redactedDiagnostics(liveProject!.editor)}`;
      throw error;
    } finally {
      await runCleanupSteps(primary, [async () => { if (sessionId) await call(h.client, "godot_stop_project", { sessionId }); }, () => h.close(), async () => { if (pid) await waitForPidExit(pid, 7000); }]);
    }
  }, 60_000);
});
