import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer } from "../src/server.js";
import { RuntimeSessionCoordinator } from "../src/runtime/session.js";

const SESSION = "s".repeat(32);
const VECTOR = (x: number, y: number, z: number) => ({ type: "Vector3", x, y, z });
const baseRuntime = () => ({ launch: vi.fn(), stop: vi.fn(), output: vi.fn(), diagnostics: vi.fn(), healthCheck: vi.fn() });
const snapshotData = () => ({
  sessionId: SESSION,
  nodes: [
    { path: "CharacterBody3D", class: "CharacterBody3D", values: { position: VECTOR(0, 1, 0), velocity: VECTOR(0, 0, 0), is_on_floor: false } },
    { path: "StaticBody3D", class: "StaticBody3D", values: { collision_layer: 1, collision_mask: 1 } },
    { path: "StaticBody3D/CollisionShape3D", class: "CollisionShape3D", values: { disabled: false } },
  ],
  physicsFrame: 12,
  renderFrame: 34,
});

const coordinators: RuntimeSessionCoordinator[] = [];
async function coordinatorFor(response: unknown) {
  const runner = { start: vi.fn().mockResolvedValue({ childId: "child", pid: 42, startedAt: 100, running: true, output: vi.fn() }), stop: vi.fn().mockResolvedValue({ childId: "child", alreadyStopped: false, graceful: true, forced: false }) };
  const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => SESSION });
  await coordinator.launch("normal", { godotPath: "godot", projectPath: "game" });
  const bridge = { request: vi.fn().mockResolvedValue(response), close: vi.fn().mockResolvedValue(undefined) };
  coordinator.attachBridge(SESSION, bridge);
  coordinators.push(coordinator);
  return { coordinator, bridge };
}

afterEach(async () => {
  await Promise.all(coordinators.splice(0).map(coordinator => coordinator.stop(SESSION)));
});

describe("runtime snapshots", () => {
  it("returns typed player, collision-object, and collision-shape observations with frame counters", async () => {
    const { coordinator, bridge } = await coordinatorFor(snapshotData());
    await expect(coordinator.snapshot(SESSION, [
      { path: "CharacterBody3D", fields: ["position", "velocity", "is_on_floor"] },
      { path: "StaticBody3D", fields: ["collision_layer", "collision_mask"] },
      { path: "StaticBody3D/CollisionShape3D", fields: ["disabled"] },
    ])).resolves.toEqual(snapshotData());
    expect(bridge.request).toHaveBeenCalledWith(SESSION, "runtime.snapshot", expect.objectContaining({ nodes: expect.any(Array) }), 5000);
  });

  it("preserves null for a non-finite vector while never publishing a custom script variable", async () => {
    const { coordinator } = await coordinatorFor({
      nodes: [{ path: ".", class: "Node3D", values: { position: null, custom_script_variable: 42 } }],
      physicsFrame: 1,
      renderFrame: 2,
    });
    const result: any = await coordinator.snapshot(SESSION, [{ path: ".", fields: ["position", "custom_script_variable"] }]);
    expect(result.nodes[0].values).toEqual({ position: null });
    expect(result.nodes[0].values).not.toHaveProperty("custom_script_variable");
  });

  it("turns a missing node into a safe bridge error", async () => {
    const { coordinator } = await coordinatorFor({ error: "node not found" });
    await expect(coordinator.snapshot(SESSION, [{ path: "Missing", fields: ["position"] }])).rejects.toMatchObject({ code: "godot_error" });
  });

  it("rejects non-descendant paths before dispatch", async () => {
    const { coordinator, bridge } = await coordinatorFor(snapshotData());
    await expect(coordinator.snapshot(SESSION, [{ path: "../escape", fields: ["position"] }])).rejects.toMatchObject({ code: "invalid_args" });
    expect(bridge.request).not.toHaveBeenCalled();
  });

  it("rejects more than 16 nodes or more than 16 fields per node", async () => {
    const { coordinator, bridge } = await coordinatorFor(snapshotData());
    const tooManyNodes = Array.from({ length: 17 }, (_, index) => ({ path: `Node${index}`, fields: ["position"] }));
    const tooManyFields = [{ path: "CharacterBody3D", fields: Array.from({ length: 17 }, (_, index) => `field${index}`) }];
    await expect(coordinator.snapshot(SESSION, tooManyNodes)).rejects.toMatchObject({ code: "invalid_args" });
    await expect(coordinator.snapshot(SESSION, tooManyFields)).rejects.toMatchObject({ code: "invalid_args" });
    expect(bridge.request).not.toHaveBeenCalled();
  });

  it("publishes the godot_runtime_snapshot tool and dispatches its bounded request", async () => {
    const runtime = { ...baseRuntime(), snapshot: vi.fn().mockResolvedValue(snapshotData()) };
    const server = createServer({ runtime });
    const client = new Client({ name: "runtime-snapshot", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const result = await client.callTool({ name: "godot_runtime_snapshot", arguments: { sessionId: SESSION, nodes: [{ path: "CharacterBody3D", fields: ["position", "velocity", "is_on_floor"] }] } });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual(snapshotData());
      expect(runtime.snapshot).toHaveBeenCalledWith(SESSION, [{ path: "CharacterBody3D", fields: ["position", "velocity", "is_on_floor"] }]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
