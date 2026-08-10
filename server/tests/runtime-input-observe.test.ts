import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { RuntimeSessionCoordinator } from "../src/runtime/session.js";
import { RUNTIME_ADDON_FINGERPRINT, RUNTIME_CAPABILITIES } from "../src/runtime/contract.js";

const SESSION = "a".repeat(32);
const NODES = [{ path: ".", fields: ["position"] }];
const INPUT = { kind: "action" as const, action: "jump", mode: "press_release" as const, holdPhysicsFrames: 2 };

async function toolHarness(runtime: any) {
  const server = createServer({ runtime });
  const client = new Client({ name: "runtime-input-observe", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

function health() {
  return {
    manifestVersion: 2,
    protocolVersion: 2,
    addonFingerprint: RUNTIME_ADDON_FINGERPRINT,
    engine: { major: 4, minor: 6, patch: 0, status: "stable" },
    capabilities: Object.fromEntries(RUNTIME_CAPABILITIES.map(capability => [capability, true])),
    physicsFrame: 10,
    renderFrame: 11,
  };
}

describe("deterministic runtime input observations", () => {
  it("composes before, input, physics wait, and after in order", async () => {
    const order: string[] = [];
    const before = { sessionId: SESSION, nodes: [], physicsFrame: 10, renderFrame: 11 };
    const after = { sessionId: SESSION, nodes: [], physicsFrame: 12, renderFrame: 13 };
    const runtime: any = {
      launch: vi.fn(), stop: vi.fn(), output: vi.fn(), diagnostics: vi.fn(), healthCheck: vi.fn(),
      snapshot: vi.fn(async () => { order.push("snapshot"); return order.length === 1 ? before : after; }),
      input: vi.fn(async () => { order.push("input"); return { sessionId: SESSION, accepted: true, inputSequence: 7, acceptedPhysicsFrame: 10, releasePhysicsFrame: 12, actionState: true }; }),
      waitPhysics: vi.fn(async () => { order.push("wait"); return { sessionId: SESSION, waitedFrames: 2, physicsFrame: 12, renderFrame: 13 }; }),
    };
    const harness = await toolHarness(runtime);
    try {
      const result = await harness.client.callTool({ name: "godot_runtime_input_observe", arguments: { sessionId: SESSION, input: INPUT, waitPhysicsFrames: 2, snapshotNodes: NODES } });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ sessionId: SESSION, receipt: { inputSequence: 7, acceptedPhysicsFrame: 10, releasePhysicsFrame: 12, actionState: true }, before, after, waitedPhysicsFrames: 2 });
      expect(order).toEqual(["snapshot", "input", "wait", "snapshot"]);
      expect(runtime.snapshot).toHaveBeenNthCalledWith(1, SESSION, NODES);
      expect(runtime.snapshot).toHaveBeenNthCalledWith(2, SESSION, NODES);
      expect(runtime.input).toHaveBeenCalledWith(SESSION, { ...INPUT, holdMs: 0 });
      expect(runtime.waitPhysics).toHaveBeenCalledWith(SESSION, 2);
    } finally { await harness.close(); }
  });

  it("exposes monotonic receipts through direct input and bounds physics waits", async () => {
    const runtime = {
      launch: vi.fn(), stop: vi.fn(), output: vi.fn(), diagnostics: vi.fn(), healthCheck: vi.fn(),
      input: vi.fn()
        .mockResolvedValueOnce({ sessionId: SESSION, accepted: true, inputSequence: 1, acceptedPhysicsFrame: 20, actionState: true })
        .mockResolvedValueOnce({ sessionId: SESSION, accepted: true, inputSequence: 2, acceptedPhysicsFrame: 20, actionState: false }),
      waitPhysics: vi.fn().mockResolvedValue({ sessionId: SESSION, waitedFrames: 1, physicsFrame: 21, renderFrame: 22 }),
    };
    const harness = await toolHarness(runtime);
    try {
      const first = await harness.client.callTool({ name: "godot_runtime_input", arguments: { sessionId: SESSION, kind: "action", action: "jump", mode: "press" } });
      const second = await harness.client.callTool({ name: "godot_runtime_input", arguments: { sessionId: SESSION, kind: "action", action: "jump", mode: "release" } });
      expect((first.structuredContent as any).inputSequence).toBeLessThan((second.structuredContent as any).inputSequence);
      for (const frames of [0, 241]) {
        const result = await harness.client.callTool({ name: "godot_runtime_wait_physics", arguments: { sessionId: SESSION, frames } });
        expect(result.isError).toBe(true);
      }
      expect(runtime.waitPhysics).not.toHaveBeenCalled();
    } finally { await harness.close(); }
  });

  it("does not retry after input dispatch loses the transport", async () => {
    const managed = { childId: "child", pid: 42, startedAt: 100, running: true, output: vi.fn() };
    const runner = { start: vi.fn().mockResolvedValue(managed), stop: vi.fn().mockResolvedValue({ childId: "child", graceful: true, forced: false }) };
    const calls: string[] = [];
    const bridge = {
      close: vi.fn(),
      request: vi.fn(async (_sessionId: string, method: string) => {
        calls.push(method);
        if (method === "runtime.health") return health();
        if (method === "runtime.scene_tree") return { nodes: [], truncated: { nodes: false, depth: false, bytes: false, children: false } };
        if (method === "runtime.snapshot") return { nodes: [], physicsFrame: 1, renderFrame: 1 };
        throw new Error("transport closed");
      }),
    };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => SESSION });
    const session = await coordinator.launch("normal", { godotPath: "godot", projectPath: "game" });
    coordinator.attachBridge(SESSION, bridge as any);
    try {
      await expect(coordinator.inputObserve(SESSION, INPUT, 1, NODES)).rejects.toMatchObject({ code: "not_connected" });
      expect(calls).toEqual(["runtime.snapshot", "runtime.input"]);
      expect(bridge.request).toHaveBeenCalledTimes(2);
    } finally { await coordinator.stop(session.id); }
  });
});
