import { spawn, type ChildProcess } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { JsonRpcClient } from "../src/bridge/ws-client.js";
import { resolveConfig } from "../src/config.js";
import { createRuntimeService } from "../src/index.js";
import { createLogger } from "../src/logger.js";
import { createServer } from "../src/server.js";
import { terminateWindowsProcessTree } from "../src/lsp/host.js";
import { RuntimeSessionCoordinator } from "../src/runtime/session.js";
import { RUNTIME_ADDON_FINGERPRINT, RUNTIME_CAPABILITIES } from "../src/runtime/contract.js";
import { acquireWithCleanup, allocateLoopbackPort, captureBoundedOutput, createIsolatedGodotProject, createMinimalGodotEnvironment, launchWithPortRetry, liveTimeoutBudget, removeVerifiedIsolatedProject, runCleanupSteps, terminateProcessTree, waitForPidExit } from "./live-support.js";

const godotPath = process.env.GODOT_PATH;
const sourceProject = resolve(process.env.GODOT_PROJECT_PATH ?? "../tests/fixtures/godot_project");
const repository = resolve("..");
const token = "phase5-live-token-0123456789abcdef";
interface RuntimeSceneTree { sessionId: string; nodes: Array<{ path: string; name: string; type: string; depth: number }>; truncated: { nodes: boolean; depth: boolean; bytes: boolean; children: boolean } }
const liveDescribe = godotPath ? describe : describe.skip;
let projectPath = sourceProject, isolated: string | undefined, editor: ChildProcess | undefined, capture: ReturnType<typeof captureBoundedOutput> | undefined, childEnvironment: NodeJS.ProcessEnv | undefined;
let editorPort = 0, runtimePort = 0, dapPort = 0, remoteDebugPort = 0;
let editorOwner: SuiteOwner | undefined;
interface SuiteOwner { close(): Promise<void> }
const suiteOwners = new Set<SuiteOwner>();
function retainSuiteOwner(close: () => Promise<void>): SuiteOwner { const owner: SuiteOwner = { async close() { await close(); suiteOwners.delete(owner); } }; suiteOwners.add(owner); return owner; }
const TEARDOWN_TIMEOUT_MS = liveTimeoutBudget({ attempts: 1, connectMs: 0, terminateMs: 7_000, killMs: 2_000, proofMs: process.platform === "win32" ? 7_000 : 0, reconnectMs: 0, marginMs: 5_000 });

liveDescribe("Phase 5 public MCP runtime and attach-only DAP acceptance", () => {
  beforeAll(async () => {
    isolated = await createIsolatedGodotProject(sourceProject); projectPath = resolve(isolated);
    editorOwner = retainSuiteOwner(async () => {
      if (editor) {
        await terminateProcessTree({ child: editor, pid: editor.pid, platform: process.platform, terminateMs: 7_000, killMs: 2_000, terminateWindowsProcessTree: async (pid, timeoutMs) => terminateWindowsProcessTree(pid, timeoutMs) });
        capture?.dispose(); editor = undefined;
      }
      await removeVerifiedIsolatedProject(isolated!);
    });
    await mkdir(join(projectPath, "addons"), { recursive: true });
    await cp(join(repository, "addons", "godot_control_mcp"), join(projectPath, "addons", "godot_control_mcp"), { recursive: true });
    await cp(join(repository, "server", "tests", "fixtures", "godot_project", "phase5_3d"), join(projectPath, "phase5_3d"), { recursive: true });
    [editorPort, runtimePort, dapPort, remoteDebugPort] = await Promise.all([allocateLoopbackPort(), allocateLoopbackPort(), allocateLoopbackPort(), allocateLoopbackPort()]);
    childEnvironment = await createMinimalGodotEnvironment(projectPath, token, editorPort, process.env, process.platform, { runtimePort });
    editor = spawn(godotPath!, ["--editor", "--headless", "--path", projectPath, "--dap-port", String(dapPort), "--debug-server", `tcp://127.0.0.1:${remoteDebugPort}`], { env: childEnvironment, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
    capture = captureBoundedOutput(editor.stdout!, editor.stderr!, 16_384, [token]);
  }, 30_000);
  afterAll(async () => {
    let first: unknown;
    for (const owner of [...suiteOwners].reverse()) {
      if (owner === editorOwner && suiteOwners.size > 1) continue;
      try { await owner.close(); } catch (error) { first ??= error; }
    }
    if (first !== undefined || suiteOwners.size > 0) throw first ?? new Error("Runtime/editor cleanup ownership remains unproven; preserving staged project.");
  }, TEARDOWN_TIMEOUT_MS);

  async function harness(runtimePortForSession = runtimePort) {
    const acquired = await acquireWithCleanup(async owner => {
      const bridge = new JsonRpcClient({ url: `ws://127.0.0.1:${editorPort}`, token, logger: createLogger("error"), reconnectBaseMs: 20, reconnectMaxMs: 100 });
      owner.defer(async () => { await bridge.stop(); }); bridge.start();
      await expect.poll(() => bridge.getStatus().state, { timeout: 20_000, interval: 50 }).toBe("connected");
      const config = resolveConfig({ GODOT_MCP_TOKEN: token, GODOT_PATH: godotPath, GODOT_PROJECT_PATH: projectPath, GODOT_MCP_PORT: String(editorPort), GODOT_DAP_PORT: String(dapPort), GODOT_RUNTIME_PORT: String(runtimePortForSession) }, projectPath, process.platform);
      const environment = { ...childEnvironment!, GODOT_RUNTIME_PORT: String(runtimePortForSession) };
      const runtime = createRuntimeService(config, bridge, { environment, runtimePort: runtimePortForSession, remoteDebugPort }); owner.defer(() => runtime.close());
      const server = createServer({ bridge, runtime, debug: runtime }); owner.defer(() => server.close());
      const client = new Client({ name: "phase5-live", version: "1" }); owner.defer(() => client.close());
      const [ct, st] = InMemoryTransport.createLinkedPair(); await Promise.all([server.connect(st), client.connect(ct)]);
      return { client, close: () => owner.close() };
    });
    const suiteOwner = retainSuiteOwner(acquired.close);
    return { client: acquired.client, close: () => suiteOwner.close() };
  }
  async function call<T = any>(client: Client, name: string, args: Record<string, unknown>): Promise<T> { const result = await client.callTool({ name, arguments: args }); if (result.isError) throw new Error((result.content[0] as any).text); return result.structuredContent as T; }
  async function waitCall<T = any>(client: Client, name: string, args: Record<string, unknown>, timeout = 10_000): Promise<T> { const deadline = Date.now() + timeout; let last: unknown; while (Date.now() < deadline) { try { return await call<T>(client, name, args); } catch (error) { last = error; await new Promise(resolve => setTimeout(resolve, 50)); } } throw last; }
  async function verifyScreenshotArtifact(shot: any, sessionId: string): Promise<string> {
    expect(typeof shot.path).toBe("string"); expect(isAbsolute(shot.path)).toBe(false); expect(isAbsolute(shot.absolutePath)).toBe(true);
    const segments = shot.path.split("/"); expect(segments.every((part: string) => part && part !== "." && part !== "..")).toBe(true);
    const expectedRoot = resolve(shot.absolutePath, ...segments.map(() => ".."));
    const root = await realpath(expectedRoot); const absolute = await realpath(shot.absolutePath); const relativeCandidate = await realpath(resolve(root, ...segments));
    expect(basename(root)).toBe(sessionId); expect(basename(dirname(root))).toBe(".mcp"); expect(relativeCandidate).toBe(absolute);
    const contained = relative(root, absolute); expect(contained && contained !== ".." && !contained.startsWith(`..${sep}`) && !isAbsolute(contained)).toBe(true);
    expect(contained.split(sep).join("/")).toBe(shot.path);
    const bytes = await readFile(absolute); expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])); expect(bytes.toString("ascii", 12, 16)).toBe("IHDR");
    expect(bytes.readUInt32BE(16)).toBe(shot.width); expect(bytes.readUInt32BE(20)).toBe(shot.height); expect(bytes.length).toBe(shot.bytes);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(shot.sha256);
    return root;
  }

  test("normal run proves output, tree, property, input, viewport inventory, screenshots, and exact cleanup", async () => {
    const h = await harness(); let sessionId: string | undefined, pid: number | undefined, artifactRoot: string | undefined, subArtifactRoot: string | undefined, primary: unknown;
    try {
      const launch = await call<any>(h.client, "godot_run_project", { scene: "res://phase5_3d/main.tscn" }); sessionId = launch.sessionId; pid = launch.pid;
      expect(launch.bridgeTransport).toBe("socket");
      expect(await call<any>(h.client, "godot_runtime_status", { sessionId })).toMatchObject({ sessionId, ready: true, manifestVersion: 2, protocolVersion: 2, capabilities: expect.objectContaining({ scene_tree: true, snapshot: true, input_observe: true, physics_probe: true, viewports: true, screenshot: true }) });
      await expect.poll(async () => JSON.stringify(await call(h.client, "godot_run_output", { sessionId, since: 0, limit: 500 })), { timeout: 10_000 }).toContain("PHASE5_3D_READY");
      const tree = await call<RuntimeSceneTree>(h.client, "godot_runtime_scene_tree", { sessionId, maxDepth: 8 });
      expect(tree.sessionId).toBe(sessionId);
      expect(tree.truncated).toEqual({ nodes: false, depth: false, bytes: false, children: false });
      expect(tree.nodes.every(node => typeof node.path === "string" && typeof node.name === "string" && typeof node.type === "string" && Number.isInteger(node.depth) && node.depth >= 0 && node.depth <= 32)).toBe(true);
      expect(tree.nodes).toEqual(expect.arrayContaining([
        { path: ".", name: "RuntimeFixture3D", type: "Node3D", depth: 0 },
        { path: "CharacterBody3D", name: "CharacterBody3D", type: "CharacterBody3D", depth: 1 },
        { path: "CharacterBody3D/CollisionShape3D", name: "CollisionShape3D", type: "CollisionShape3D", depth: 2 },
        { path: "StaticBody3D", name: "StaticBody3D", type: "StaticBody3D", depth: 1 },
        { path: "StaticBody3D/CollisionShape3D", name: "CollisionShape3D", type: "CollisionShape3D", depth: 2 },
      ]));
      const viewportInventory = await call<any>(h.client, "godot_runtime_viewports", { sessionId });
      expect(viewportInventory.viewports).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: ".", width: 320, height: 180, renderTargetEnabled: true }),
        expect.objectContaining({ path: "SubViewport", width: 320, height: 180, renderTargetEnabled: true }),
      ]));
      expect(await call<any>(h.client, "godot_runtime_get_node", { sessionId, path: ".", properties: ["position"] })).toMatchObject({ properties: { position: { type: "Vector3", x: 0, y: 0, z: 0 } } });
      const settled = await call<any>(h.client, "godot_runtime_wait_physics", { sessionId, frames: 2 });
      expect(settled).toMatchObject({ sessionId, waitedFrames: 2, physicsFrame: expect.any(Number), renderFrame: expect.any(Number) });
      const snapshot = await call<any>(h.client, "godot_runtime_snapshot", { sessionId, nodes: [
        { path: "CharacterBody3D", fields: ["position", "velocity", "is_on_floor"] },
        { path: "StaticBody3D", fields: ["collision_layer", "collision_mask"] },
        { path: "StaticBody3D/CollisionShape3D", fields: ["disabled"] },
      ] });
      expect(snapshot).toMatchObject({ sessionId, physicsFrame: expect.any(Number), renderFrame: expect.any(Number), nodes: expect.arrayContaining([
        { path: "CharacterBody3D", class: "CharacterBody3D", values: { position: { type: "Vector3", x: 0, y: 1, z: 0 }, velocity: { type: "Vector3", x: 0, y: 0, z: 0 }, is_on_floor: expect.any(Boolean) } },
        { path: "StaticBody3D", class: "StaticBody3D", values: { collision_layer: 1, collision_mask: 1 } },
        { path: "StaticBody3D/CollisionShape3D", class: "CollisionShape3D", values: { disabled: false } },
      ]) });
      const probeVector = (x: number, y: number, z: number) => ({ type: "Vector3", x, y, z });
      const probeTransform = (origin = probeVector(0, 0, 0)) => ({ type: "Transform3D", basis: { x: probeVector(1, 0, 0), y: probeVector(0, 1, 0), z: probeVector(0, 0, 1) }, origin });
      const rayProbe = await call<any>(h.client, "godot_runtime_physics_probe", { sessionId, type: "ray", from: probeVector(0, 2, 0), to: probeVector(0, -1, 0), collision_mask: 1, exclude: ["CharacterBody3D"] });
      expect(rayProbe).toMatchObject({ sessionId, hit: true, collider_path: "StaticBody3D", collider_class: "StaticBody3D", shape_index: 0, point: { type: "Vector3" }, normal: { type: "Vector3", y: 1 } });
      const overlapProbe = await call<any>(h.client, "godot_runtime_physics_probe", { sessionId, type: "overlap_box", transform: probeTransform(), half_extents: probeVector(4, 0.2, 4), collision_mask: 1 });
      expect(overlapProbe.results).toEqual(expect.arrayContaining([expect.objectContaining({ collider_path: "StaticBody3D", collider_class: "StaticBody3D" })]));
      expect(overlapProbe.results.length).toBeLessThanOrEqual(32);
      const bodyProbe = await call<any>(h.client, "godot_runtime_physics_probe", { sessionId, type: "body_state", path: "StaticBody3D" });
      expect(bodyProbe).toMatchObject({ sessionId, collision_layer: 1, collision_mask: 1, shapes: [{ shape_type: "BoxShape3D", disabled: false, transform: { type: "Transform3D" } }] });
      const custom = await call<any>(h.client, "godot_runtime_snapshot", { sessionId, nodes: [{ path: ".", fields: ["jump_count", "position"] }] });
      expect(custom.nodes[0].values).toEqual({ position: { type: "Vector3", x: 0, y: 0, z: 0 } });
      const unknownField = await call<any>(h.client, "godot_runtime_snapshot", { sessionId, nodes: [{ path: "CharacterBody3D", fields: ["not_a_runtime_field"] }] });
      expect(unknownField.nodes[0].values).toEqual({});
      expect(JSON.stringify(unknownField)).not.toContain(token);
      const waited = await call<any>(h.client, "godot_runtime_wait_physics", { sessionId, frames: 2 });
      expect(waited).toMatchObject({ sessionId, waitedFrames: 2, physicsFrame: expect.any(Number), renderFrame: expect.any(Number) });
      const observed = await call<any>(h.client, "godot_runtime_input_observe", { sessionId, input: { kind: "action", action: "phase5_3d_jump", mode: "release" }, waitPhysicsFrames: 60, snapshotNodes: [{ path: "CharacterBody3D", fields: ["position", "velocity", "is_on_floor"] }] });
      expect(observed).toMatchObject({ sessionId, receipt: { sessionId, accepted: true, inputSequence: expect.any(Number), acceptedPhysicsFrame: expect.any(Number), actionState: false }, waitedPhysicsFrames: 60, before: { sessionId, physicsFrame: expect.any(Number) }, after: { sessionId, physicsFrame: expect.any(Number) } });
      expect(observed.after.physicsFrame - observed.before.physicsFrame).toBeGreaterThanOrEqual(60);
      expect(observed.after.nodes).toEqual(expect.arrayContaining([{ path: "CharacterBody3D", class: "CharacterBody3D", values: expect.objectContaining({ is_on_floor: expect.any(Boolean) }) }]));
      const missing = await h.client.callTool({ name: "godot_runtime_snapshot", arguments: { sessionId, nodes: [{ path: "MissingNode", fields: ["position"] }] } });
      expect(missing.isError).toBe(true);
      expect(missing.structuredContent).toBeUndefined();
      expect(String((((missing as any).content ?? [])[0] as any)?.text ?? "")).not.toContain(token);
      const escaped = await h.client.callTool({ name: "godot_runtime_snapshot", arguments: { sessionId, nodes: [{ path: "../escape", fields: ["position"] }] } });
      expect(escaped.isError).toBe(true);
      expect(escaped.structuredContent).toBeUndefined();
      expect(String((((escaped as any).content ?? [])[0] as any)?.text ?? "")).not.toContain(token);
      const diagnostics = await call<any>(h.client, "godot_runtime_events", { sessionId, since: 0, limit: 500 });
      expect(diagnostics).toMatchObject({ events: expect.any(Array), next: expect.any(Number), lost: expect.any(Number), truncated: expect.any(Boolean) });
      expect(diagnostics.events).toEqual(expect.arrayContaining([expect.objectContaining({ component: "bridge", operation: "runtime.snapshot", code: expect.any(String), cursor: expect.any(Number) })]));
      const afterDiagnostics = await call<any>(h.client, "godot_runtime_events", { sessionId, since: diagnostics.next, limit: 500 });
      expect(afterDiagnostics.events.every((event: any) => event.cursor >= diagnostics.next)).toBe(true);
      const inputReceipt = await call<any>(h.client, "godot_runtime_input", { sessionId, kind: "action", action: "phase5_3d_jump", mode: "press_release", holdPhysicsFrames: 2 });
      expect(inputReceipt).toMatchObject({ sessionId, accepted: true, inputSequence: expect.any(Number), acceptedPhysicsFrame: expect.any(Number), releasePhysicsFrame: inputReceipt.acceptedPhysicsFrame + 2, actionState: true });
      await expect.poll(async () => JSON.stringify(await call(h.client, "godot_run_output", { sessionId, since: 0, limit: 500 })), { timeout: 5000 }).toContain("PHASE5_3D_JUMP:1");
      const invalidPhysics = await h.client.callTool({ name: "godot_runtime_physics_probe", arguments: { sessionId, type: "ray", from: { type: "Vector3", x: 0, y: 0, z: 0 }, to: { type: "Vector3", x: 20_000, y: 0, z: 0 } } });
      expect(invalidPhysics.isError).toBe(true);
      expect(invalidPhysics.structuredContent).toBeUndefined();
      expect(String((((invalidPhysics as any).content ?? [])[0] as any)?.text ?? "")).not.toContain(token);
      const seededUnsafe = await call<any>(h.client, "godot_runtime_screenshot", { sessionId, name: "unsafe.png", afterRenderFrames: 0 });
      expect(seededUnsafe.path).toBe("shots/unsafe.png");
      const unsafeScreenshot = await h.client.callTool({ name: "godot_runtime_screenshot", arguments: { sessionId, name: "unsafe.png" } });
      expect(unsafeScreenshot.structuredContent).toBeUndefined();
      const unsafeScreenshotText = String((((unsafeScreenshot as any).content ?? [])[0] as any)?.text ?? "");
      expect(unsafeScreenshotText.length).toBeGreaterThan(0);
      expect(unsafeScreenshotText).not.toContain(token);
      const shot = await call<any>(h.client, "godot_runtime_screenshot", { sessionId, name: "phase5.png" }); expect(shot).toMatchObject({ width: 320, height: 180, format: "png", viewportPath: "." }); artifactRoot = await verifyScreenshotArtifact(shot, sessionId!);
      const subShot = await call<any>(h.client, "godot_runtime_screenshot", { sessionId, name: "phase5-subviewport.png", viewportPath: "SubViewport", afterRenderFrames: 3 }); expect(subShot).toMatchObject({ width: 320, height: 180, format: "png", viewportPath: "SubViewport" }); subArtifactRoot = await verifyScreenshotArtifact(subShot, sessionId!);
      const heldInput = await call<any>(h.client, "godot_runtime_input", { sessionId, kind: "action", action: "phase5_3d_jump", mode: "press_release", holdPhysicsFrames: 120 });
      expect(heldInput).toMatchObject({ sessionId, accepted: true, actionState: true, acceptedPhysicsFrame: expect.any(Number), releasePhysicsFrame: expect.any(Number) });
      await call(h.client, "godot_stop_project", { sessionId }); sessionId = undefined; await waitForPidExit(pid!, 7000); await expect(stat(artifactRoot!)).rejects.toMatchObject({ code: "ENOENT" }); await expect(stat(subArtifactRoot!)).rejects.toMatchObject({ code: "ENOENT" });
    } catch (error) { primary = error; if (error instanceof Error) { if (sessionId) try { error.message += `\nruntime: ${JSON.stringify(await call(h.client, "godot_run_output", { sessionId, since: 0, limit: 500 }))}`; } catch { /* preserve primary failure */ } error.message += `\n${capture?.diagnostics()}`; } throw error; } finally { await runCleanupSteps(primary, [async () => { if (sessionId) await call(h.client, "godot_stop_project", { sessionId }); }, () => h.close(), async () => { if (pid) await waitForPidExit(pid, 7000); }]); }
  }, 45_000);

  test("transport loss after input dispatch fails closed without replaying or leaking the token", async () => {
    const h = await harness();
    let sessionId: string | undefined;
    let pid: number | undefined;
    let primary: unknown;
    try {
      const launch = await call<any>(h.client, "godot_run_project", { scene: "res://phase5_3d/main.tscn" });
      sessionId = launch.sessionId;
      pid = launch.pid;
      expect(launch.bridgeTransport).toBe("socket");
      const receipt = await call<any>(h.client, "godot_runtime_input", { sessionId, kind: "action", action: "phase5_3d_jump", mode: "press_release", holdPhysicsFrames: 120 });
      expect(receipt).toMatchObject({ sessionId, accepted: true, actionState: true });
      process.kill(pid!, "SIGKILL");
      await waitForPidExit(pid!, 7000);
      const lost = await h.client.callTool({ name: "godot_runtime_input", arguments: { sessionId, kind: "action", action: "phase5_3d_jump", mode: "release" } });
      expect(lost.isError).toBe(true);
      expect(lost.structuredContent).toBeUndefined();
      expect(String((((lost as any).content ?? [])[0] as any)?.text ?? "")).not.toContain(token);
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      await runCleanupSteps(primary, [async () => { if (sessionId) await call(h.client, "godot_stop_project", { sessionId }); }, () => h.close(), async () => { if (pid) await waitForPidExit(pid, 7000); }]);
    }
  }, 45_000);

  test("forced file transport proves the complete launch-health-tree-snapshot-input-physics-viewport-cleanup matrix", async () => {
    const filePort = await allocateLoopbackPort();
    const blocker = createNetServer(socket => socket.destroy());
    await new Promise<void>((resolveListen, reject) => { blocker.once("error", reject); blocker.listen(filePort, "127.0.0.1", () => resolveListen()); });
    const h = await harness(filePort);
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
      expect(await call<any>(h.client, "godot_runtime_status", { sessionId })).toMatchObject({ sessionId, ready: true, manifestVersion: 2, protocolVersion: 2, capabilities: expect.objectContaining({ scene_tree: true, snapshot: true, input_observe: true, physics_probe: true, viewports: true, screenshot: true }) });
      const tree = await call<RuntimeSceneTree>(h.client, "godot_runtime_scene_tree", { sessionId, maxDepth: 8 });
      expect(tree.sessionId).toBe(sessionId);
      expect(tree.truncated).toEqual({ nodes: false, depth: false, bytes: false, children: false });
      expect(tree.nodes).toEqual(expect.arrayContaining([
        { path: ".", name: "RuntimeFixture3D", type: "Node3D", depth: 0 },
        { path: "CharacterBody3D", name: "CharacterBody3D", type: "CharacterBody3D", depth: 1 },
        { path: "StaticBody3D", name: "StaticBody3D", type: "StaticBody3D", depth: 1 },
        { path: "SubViewport", name: "SubViewport", type: "SubViewport", depth: 1 },
      ]));
      await call(h.client, "godot_runtime_wait_physics", { sessionId, frames: 2 });
      const snapshot = await call<any>(h.client, "godot_runtime_snapshot", { sessionId, nodes: [{ path: "CharacterBody3D", fields: ["position", "velocity", "is_on_floor"] }] });
      expect(snapshot.nodes).toEqual(expect.arrayContaining([{ path: "CharacterBody3D", class: "CharacterBody3D", values: expect.objectContaining({ position: { type: "Vector3", x: 0, y: 1, z: 0 }, velocity: { type: "Vector3", x: 0, y: 0, z: 0 }, is_on_floor: expect.any(Boolean) }) }]));
      const probeVector = (x: number, y: number, z: number) => ({ type: "Vector3", x, y, z });
      const rayProbe = await call<any>(h.client, "godot_runtime_physics_probe", { sessionId, type: "ray", from: probeVector(0, 2, 0), to: probeVector(0, -1, 0), collision_mask: 1, exclude: ["CharacterBody3D"] });
      expect(rayProbe).toMatchObject({ sessionId, hit: true, collider_path: "StaticBody3D", collider_class: "StaticBody3D", normal: { type: "Vector3", y: 1 } });
      const observed = await call<any>(h.client, "godot_runtime_input_observe", { sessionId, input: { kind: "action", action: "phase5_3d_jump", mode: "release" }, waitPhysicsFrames: 60, snapshotNodes: [{ path: "CharacterBody3D", fields: ["is_on_floor"] }] });
      expect(observed).toMatchObject({ sessionId, receipt: { sessionId, accepted: true }, waitedPhysicsFrames: 60, before: { sessionId, physicsFrame: expect.any(Number) }, after: { sessionId, physicsFrame: expect.any(Number) } });
      expect(observed.after.physicsFrame - observed.before.physicsFrame).toBeGreaterThanOrEqual(60);
      expect(observed.after.nodes).toEqual(expect.arrayContaining([expect.objectContaining({ path: "CharacterBody3D", values: expect.objectContaining({ is_on_floor: expect.any(Boolean) }) })]));
      const diagnostics = await call<any>(h.client, "godot_runtime_events", { sessionId, since: 0, limit: 500 });
      const nextDiagnostics = await call<any>(h.client, "godot_runtime_events", { sessionId, since: diagnostics.next, limit: 500 });
      expect(nextDiagnostics.events.every((event: any) => event.cursor >= diagnostics.next)).toBe(true);
      const invalidPhysics = await h.client.callTool({ name: "godot_runtime_physics_probe", arguments: { sessionId, type: "ray", from: probeVector(0, 0, 0), to: probeVector(20_000, 0, 0) } });
      expect(invalidPhysics.isError).toBe(true);
      expect(String((((invalidPhysics as any).content ?? [])[0] as any)?.text ?? "")).not.toContain(token);
      const unknownField = await call<any>(h.client, "godot_runtime_snapshot", { sessionId, nodes: [{ path: "CharacterBody3D", fields: ["not_a_runtime_field"] }] });
      expect(unknownField.nodes[0].values).toEqual({});
      const seededUnsafe = await call<any>(h.client, "godot_runtime_screenshot", { sessionId, name: "unsafe.png", afterRenderFrames: 0 });
      expect(seededUnsafe.path).toBe("shots/unsafe.png");
      const unsafeScreenshot = await h.client.callTool({ name: "godot_runtime_screenshot", arguments: { sessionId, name: "unsafe.png" } });
      expect(unsafeScreenshot.structuredContent).toBeUndefined();
      const unsafeScreenshotText = String((((unsafeScreenshot as any).content ?? [])[0] as any)?.text ?? "");
      expect(unsafeScreenshotText.length).toBeGreaterThan(0);
      expect(unsafeScreenshotText).not.toContain(token);
      const shot = await call<any>(h.client, "godot_runtime_screenshot", { sessionId, name: "phase5-file.png", afterRenderFrames: 3 });
      artifactRoot = await verifyScreenshotArtifact(shot, sessionId!);
      const subShot = await call<any>(h.client, "godot_runtime_screenshot", { sessionId, name: "phase5-file-subviewport.png", viewportPath: "SubViewport", afterRenderFrames: 3 });
      subArtifactRoot = await verifyScreenshotArtifact(subShot, sessionId!);
      const heldInput = await call<any>(h.client, "godot_runtime_input", { sessionId, kind: "action", action: "phase5_3d_jump", mode: "press_release", holdPhysicsFrames: 120 });
      expect(heldInput).toMatchObject({ sessionId, accepted: true, actionState: true, acceptedPhysicsFrame: expect.any(Number), releasePhysicsFrame: expect.any(Number) });
      await call(h.client, "godot_stop_project", { sessionId });
      sessionId = undefined;
      await waitForPidExit(pid!, 7000);
      await expect(stat(artifactRoot!)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(stat(subArtifactRoot!)).rejects.toMatchObject({ code: "ENOENT" });
    } catch (error) {
      primary = error;
      if (error instanceof Error) error.message += `\n${capture?.diagnostics()}`;
      throw error;
    } finally {
      await runCleanupSteps(primary, [async () => { if (sessionId) await call(h.client, "godot_stop_project", { sessionId }); }, async () => { if (blocker.listening) await new Promise<void>(resolveClose => blocker.close(() => resolveClose())); }, () => h.close(), async () => { if (pid) await waitForPidExit(pid, 7000); }]);
    }
  }, 60_000);

  test("debug run attaches, breaks, inspects local 42, steps, continues, and stops", async () => {
    const h = await harness(); let sessionId: string | undefined, pid: number | undefined, primary: unknown;
    try {
      await call(h.client, "godot_scene_open", { path: "res://phase5/main.tscn", discardUnsaved: true });
      const launch = await call<any>(h.client, "godot_debug_launch", { scene: "res://phase5/main.tscn", initialBreakpoints: [{ path: "phase5/runtime_fixture.gd", lines: [14] }], timeoutMs: 20_000 }); sessionId = launch.sessionId; pid = launch.pid; expect(launch.state).toBe("debug_ready");
      const set = await call<any>(h.client, "godot_debug_set_breakpoints", { sessionId, path: "phase5/runtime_fixture.gd", lines: [14] }); expect(set.breakpoints).toEqual([expect.objectContaining({ verified: true, line: 14 })]);
      await expect.poll(async () => JSON.stringify(await call(h.client, "godot_run_output", { sessionId, since: 0, limit: 500 })), { timeout: 10_000 }).toContain("PHASE5_READY");
      await call(h.client, "godot_runtime_input", { sessionId, kind: "action", action: "phase5_jump", mode: "press_release", holdMs: 100 });
      let stack: any; let lastStackError: unknown; const stackDeadline = Date.now() + 15_000;
      while (Date.now() < stackDeadline && !stack) { try { stack = await call<any>(h.client, "godot_debug_stack", { sessionId, startFrame: 0 }); } catch (error) { lastStackError = error; await new Promise(resolve => setTimeout(resolve, 50)); } }
      if (!stack) throw new Error(`Verified breakpoint never produced a stopped DAP state; last stack error: ${lastStackError instanceof Error ? lastStackError.message : String(lastStackError)}`);
      const fixtureFrame = stack.frames.find((candidate: any) => candidate.source?.path?.endsWith("phase5/runtime_fixture.gd")); expect(fixtureFrame).toBeDefined(); const frame = fixtureFrame.ref, thread = stack.threads[0].ref;
      const scopes = await waitCall<any>(h.client, "godot_debug_inspect", { sessionId, frame, start: 0 }); let found = false; for (const scope of scopes.scopes) { const values = await waitCall<any>(h.client, "godot_debug_inspect", { sessionId, frame, variables: scope.ref, start: 0 }); if (values.variables.some((value: any) => value.name === "phase5_value" && value.value === "42")) found = true; } expect(found).toBe(true);
      await call(h.client, "godot_debug_step", { sessionId, thread, kind: "over" }); const stepped = await waitCall<any>(h.client, "godot_debug_stack", { sessionId, startFrame: 0 }); await call(h.client, "godot_debug_continue", { sessionId, thread: stepped.threads[0].ref });
      await call(h.client, "godot_stop_project", { sessionId }); sessionId = undefined; await waitForPidExit(pid!, 7000);
    } catch (error) { primary = error; if (error instanceof Error) error.message += `\n${capture?.diagnostics()}`; throw error; } finally { await runCleanupSteps(primary, [async () => { if (sessionId) await call(h.client, "godot_stop_project", { sessionId }); }, () => h.close(), async () => { if (pid) await waitForPidExit(pid, 7000); }]); }
  }, 60_000);
});

describe("phase5 destructive-negative runtime contracts", () => {
  const sessionId = "d".repeat(32);
  const failureToken = "phase5-negative-token-0123456789abcdef";
  const healthy = () => ({
    manifestVersion: 2,
    protocolVersion: 2,
    addonFingerprint: RUNTIME_ADDON_FINGERPRINT,
    engine: { major: 4, minor: 6, patch: 2, status: "stable" },
    capabilities: Object.fromEntries(RUNTIME_CAPABILITIES.map(capability => [capability, true])),
    physicsFrame: 1,
    renderFrame: 1,
  });
  function coordinatorFor(request: (id: string, method: string, params: unknown, timeout: number) => Promise<unknown>) {
    const child = { childId: "phase5-negative-child", pid: 42, startedAt: 1, running: true, output: vi.fn() };
    const runner = { start: vi.fn().mockResolvedValue(child), stop: vi.fn().mockResolvedValue({ childId: child.childId, graceful: true, forced: false }) };
    const bridge = { request: vi.fn(request), close: vi.fn().mockResolvedValue(undefined) };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => sessionId });
    const launch = coordinator.launch("normal", { godotPath: "godot", projectPath: "fixture" }, undefined, true);
    coordinator.attachBridge(sessionId, bridge as any);
    return { launch, runner };
  }

  test("wrong fingerprint fails closed and does not leak the token", async () => {
    const response = { ...healthy(), addonFingerprint: "f".repeat(64) };
    const { launch, runner } = coordinatorFor(async () => response);
    const failure = await launch.catch(error => error);
    expect(failure).toMatchObject({ code: "godot_error" });
    expect(JSON.stringify(failure)).not.toContain(failureToken);
    expect(runner.stop).toHaveBeenCalledWith("phase5-negative-child");
  });

  test("malformed response envelope fails closed without structured data or token leakage", async () => {
    const { launch, runner } = coordinatorFor(async () => ({ type: "response", version: 2, sessionId, id: 1 }));
    const failure = await launch.catch(error => error);
    expect(failure).toMatchObject({ code: "godot_error" });
    expect(JSON.stringify(failure)).not.toContain(failureToken);
    expect(runner.stop).toHaveBeenCalledWith("phase5-negative-child");
  });

  test("delayed response timeout fails closed without leaking the token", async () => {
    const { launch, runner } = coordinatorFor(async () => { throw new Error(`Runtime bridge request deadline exceeded: ${failureToken}`); });
    const failure = await launch.catch(error => error);
    expect(failure).toMatchObject({ code: "timeout" });
    expect(JSON.stringify(failure)).not.toContain(failureToken);
    expect(runner.stop).toHaveBeenCalledWith("phase5-negative-child");
  });
});