import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { DiagnosticRing, classifyBridgeError, redactSecrets } from "../src/runtime/diagnostics.js";
import { OutputRing } from "../src/runtime/output-ring.js";
import { RuntimeSessionCoordinator } from "../src/runtime/session.js";

const SESSION = "a".repeat(32);

function remoteError(code: string, retryable: boolean): Error & { bridgeCode: string; retryable: boolean } {
  return Object.assign(new Error(`Runtime bridge remote error ${code}.`), { bridgeCode: code, retryable });
}

async function harness(runtime: any) {
  const server = createServer({ runtime });
  const client = new Client({ name: "runtime-diagnostics", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

describe("bridge diagnostics", () => {
  it("classifies bridge failures into safe typed fault codes", () => {
    expect(classifyBridgeError(new Error("response proof HMAC authentication failed"))).toEqual({ code: "response_auth_invalid", retryable: false });
    expect(classifyBridgeError(new Error("invalid response schema envelope"))).toEqual({ code: "response_schema_invalid", retryable: false });
    expect(classifyBridgeError(new Error("addon fingerprint capability contract version mismatch"))).toEqual({ code: "response_contract_mismatch", retryable: false });
    expect(classifyBridgeError(remoteError("invalid_input", true))).toEqual({ code: "remote_rejected", retryable: true });
    expect(classifyBridgeError(remoteError("busy", false))).toEqual({ code: "remote_rejected", retryable: false });
    expect(classifyBridgeError({ code: "busy", retryable: true })).toEqual({ code: "remote_rejected", retryable: true });
    expect(classifyBridgeError(new Error("runtime bridge request timeout"))).toEqual({ code: "deadline_exceeded", retryable: true });
    expect(classifyBridgeError(new Error("runtime bridge socket closed"), "socket")).toEqual({ code: "transport_closed", retryable: true });
  });

  it("provides bounded immutable cursor-paged diagnostic events", () => {
    const ring = new DiagnosticRing();
    const first = ring.push({ severity: "error", component: "bridge", operation: "runtime.health", code: "response_auth_invalid", transport: "socket", retryable: false });
    expect(first).toMatchObject({ cursor: 0, severity: "error", code: "response_auth_invalid" });
    expect(Object.isFrozen(first)).toBe(true);
    expect(ring.read(0, 1)).toMatchObject({ events: [first], next: 1, lost: 0, truncated: false });
    for (let index = 1; index < 502; index += 1) ring.push({ severity: "warning", component: "session", operation: "runtime.health", code: "warning", retryable: true });
    expect(ring.read(0, 500)).toMatchObject({ events: expect.arrayContaining([expect.objectContaining({ cursor: 2 })]), lost: 2, truncated: false });
    expect(() => ring.push({ severity: "error", component: "bridge", operation: "runtime.health", code: "response_schema_invalid", rawResponse: "token-secret" } as any)).toThrow();
    expect(JSON.stringify(ring.read(0, 500))).not.toContain("token-secret");
  });

  it("redacts secrets before output storage and on public diagnostic redaction", () => {
    const token = "runtime-token-012345678901234567890123";
    const proof = "abcdef0123456789".repeat(4);
    const output = new OutputRing({ secrets: [token, proof] });
    output.append("stderr", Buffer.from(`${token} ${proof}\n`));
    expect(output.read(0, 10).records[0]?.text).toBe("[redacted] [redacted]");
    expect(JSON.stringify((output as any).records)).not.toContain(token);
    expect(JSON.stringify((output as any).records)).not.toContain(proof);
    expect(redactSecrets(`${token} ${proof} ${token}`, [token, proof])).toBe("[REDACTED] [REDACTED] [REDACTED]");
    expect(JSON.stringify(output.read(0, 10))).not.toContain(token);
    expect(JSON.stringify(output.read(0, 10))).not.toContain(proof);
  });

  it("records a typed diagnostic and safe bridgeCode when a bridge request fails", async () => {
    const managed = { childId: "child", pid: 42, startedAt: 100, running: true, exit: undefined, output: vi.fn().mockReturnValue({ records: [], next: 0, lost: 0, truncated: false }) };
    const runner = { start: vi.fn().mockResolvedValue(managed), stop: vi.fn().mockResolvedValue({ childId: "child", alreadyStopped: false, graceful: true, forced: false }) };
    const bridge = { request: vi.fn().mockRejectedValue(new Error("response HMAC proof verification failed with token-shaped data")), close: vi.fn().mockResolvedValue(undefined) };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => SESSION });
    const session = await coordinator.launch("normal", { godotPath: "godot", projectPath: "game" });
    coordinator.attachBridge(session.id, bridge as any);
    await expect(coordinator.sceneTree(SESSION, 1)).rejects.toMatchObject({ code: "godot_error", data: { bridgeCode: "response_auth_invalid" } });
    expect(coordinator.diagnostics(SESSION, 0, 10)).toMatchObject({ events: [{ operation: "runtime.scene_tree", code: "response_auth_invalid", retryable: false }] });
    await coordinator.stop(SESSION);
  });

  it("exposes cursor-paged diagnostic events through godot_runtime_events", async () => {
    const diagnostics = vi.fn().mockResolvedValue({
      events: [{ cursor: 0, at: 10, severity: "error", component: "bridge", operation: "runtime.health", code: "response_schema_invalid", transport: "socket", retryable: false }],
      next: 1, lost: 0, truncated: false,
    });
    const runtime = { launch: vi.fn(), stop: vi.fn(), output: vi.fn(), healthCheck: vi.fn(), diagnostics };
    const h = await harness(runtime);
    try {
      const result = await h.client.callTool({ name: "godot_runtime_events", arguments: { sessionId: SESSION, since: 0, limit: 10 } });
      expect(result).toMatchObject({ structuredContent: { events: [{ cursor: 0, code: "response_schema_invalid" }], next: 1, lost: 0, truncated: false } });
      expect(diagnostics).toHaveBeenCalledWith(SESSION, 0, 10);
    } finally { await h.close(); }
  });
});
