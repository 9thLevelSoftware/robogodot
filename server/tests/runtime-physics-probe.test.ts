import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { createServer } from "../src/server.js";
import { RuntimeSessionCoordinator } from "../src/runtime/session.js";

const SESSION = "p".repeat(32);
const vector = (x: number, y: number, z: number) => ({ type: "Vector3" as const, x, y, z });
const transform = (origin = vector(0, 0, 0)) => ({
  type: "Transform3D" as const,
  basis: { x: vector(1, 0, 0), y: vector(0, 1, 0), z: vector(0, 0, 1) },
  origin,
});
const baseRuntime = () => ({ launch: vi.fn(), stop: vi.fn(), output: vi.fn(), diagnostics: vi.fn(), healthCheck: vi.fn() });

async function coordinatorFor(request: (sessionId: string, method: string, params: unknown) => Promise<unknown>) {
  const runner = {
    start: vi.fn().mockResolvedValue({ childId: "child", pid: 42, startedAt: 100, running: true, output: vi.fn() }),
    stop: vi.fn().mockResolvedValue({ childId: "child", alreadyStopped: false, graceful: true, forced: false }),
  };
  const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => SESSION });
  await coordinator.launch("normal", { godotPath: "godot", projectPath: "game" });
  const bridge = { request: vi.fn(request), close: vi.fn().mockResolvedValue(undefined) };
  coordinator.attachBridge(SESSION, bridge);
  return { coordinator, bridge, close: () => coordinator.stop(SESSION) };
}

const rayResponse = {
  hit: true,
  point: vector(0, 0.1, 0),
  normal: vector(0, 1, 0),
  collider_path: "StaticBody3D",
  collider_class: "StaticBody3D",
  collider_instance_id: 11,
  shape_index: 0,
};
const overlapResponse = {
  results: [{ collider_path: "StaticBody3D", collider_class: "StaticBody3D", collider_instance_id: 11 }],
};
const bodyResponse = {
  collision_layer: 1,
  collision_mask: 1,
  shapes: [{ shape_type: "CapsuleShape3D", disabled: false, transform: transform() }],
};

describe("runtime physics probes", () => {
  it("dispatches ray, overlap-box, and body-state queries on the physics probe method", async () => {
    const { coordinator, bridge, close } = await coordinatorFor(async (_sessionId, method, params: any) => {
      expect(method).toBe("runtime.physics_probe");
      if (params.type === "ray") return rayResponse;
      if (params.type === "overlap_box") return overlapResponse;
      return bodyResponse;
    });
    try {
      await expect(coordinator.physicsProbe(SESSION, {
        type: "ray", from: vector(0, 2, 0), to: vector(0, -1, 0), collision_mask: 1, exclude: [],
      })).resolves.toMatchObject({ sessionId: SESSION, hit: true, collider_path: "StaticBody3D", shape_index: 0 });
      await expect(coordinator.physicsProbe(SESSION, {
        type: "overlap_box", transform: transform(), half_extents: vector(4, 1, 4), collision_mask: 1,
      })).resolves.toMatchObject({ sessionId: SESSION, results: overlapResponse.results });
      await expect(coordinator.physicsProbe(SESSION, { type: "body_state", path: "CharacterBody3D" })).resolves.toMatchObject({ sessionId: SESSION, collision_layer: 1, collision_mask: 1, shapes: bodyResponse.shapes });
      expect(bridge.request).toHaveBeenNthCalledWith(1, SESSION, "runtime.physics_probe", expect.objectContaining({ type: "ray" }), 5000);
      expect(bridge.request).toHaveBeenNthCalledWith(2, SESSION, "runtime.physics_probe", expect.objectContaining({ type: "overlap_box" }), 5000);
      expect(bridge.request).toHaveBeenNthCalledWith(3, SESSION, "runtime.physics_probe", expect.objectContaining({ type: "body_state" }), 5000);
    } finally {
      await close();
    }
  });

  it("rejects non-finite, overlarge, and escaped probe requests before dispatch", async () => {
    const { coordinator, bridge, close } = await coordinatorFor(async () => rayResponse);
    try {
      const invalid = [
        { type: "ray", from: vector(Number.NaN, 0, 0), to: vector(0, 0, 0) },
        { type: "ray", from: vector(0, 0, 0), to: vector(Number.POSITIVE_INFINITY, 0, 0) },
        { type: "ray", from: vector(0, 0, 0), to: vector(10000.01, 0, 0) },
        { type: "overlap_box", transform: transform(), half_extents: vector(1000.01, 1, 1) },
        { type: "overlap_box", transform: transform(vector(Number.NaN, 0, 0)), half_extents: vector(1, 1, 1) },
        { type: "body_state", path: "../escape" },
      ] as any[];
      for (const probe of invalid) await expect(coordinator.physicsProbe(SESSION, probe)).rejects.toMatchObject({ code: "invalid_args" });
      expect(bridge.request).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it("caps an oversized overlap result at 32 colliders", async () => {
    const results = Array.from({ length: 40 }, (_, index) => ({ collider_class: "StaticBody3D", collider_instance_id: index + 1 }));
    const { coordinator, close } = await coordinatorFor(async () => ({ results }));
    try {
      const result: any = await coordinator.physicsProbe(SESSION, { type: "overlap_box", transform: transform(), half_extents: vector(1, 1, 1) });
      expect(result.results).toHaveLength(32);
      expect(result.results[31].collider_instance_id).toBe(32);
    } finally {
      await close();
    }
  });

  it("publishes the godot_runtime_physics_probe tool and validates bounded inputs", async () => {
    const runtime = { ...baseRuntime(), physicsProbe: vi.fn().mockResolvedValue({ sessionId: SESSION, ...rayResponse }) };
    const server = createServer({ runtime });
    const client = new Client({ name: "runtime-physics-probe", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const result = await client.callTool({ name: "godot_runtime_physics_probe", arguments: {
        sessionId: SESSION,
        type: "ray",
        from: vector(0, 2, 0),
        to: vector(0, -1, 0),
        collision_mask: 1,
        exclude: [],
      } });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ sessionId: SESSION, hit: true, collider_class: "StaticBody3D" });
      expect(runtime.physicsProbe).toHaveBeenCalledWith(SESSION, expect.objectContaining({ type: "ray" }));

      const invalid = await client.callTool({ name: "godot_runtime_physics_probe", arguments: {
        sessionId: SESSION, type: "ray", from: vector(0, 0, 0), to: vector(10001, 0, 0), exclude: [],
      } });
      expect(invalid.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
