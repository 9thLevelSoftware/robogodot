import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { ProcessRunner } from "../src/runtime/process.js";
import { RuntimeSessionCoordinator } from "../src/runtime/session.js";
import { redactRuntimeError } from "../src/errors.js";

async function harness(runtime?: any) { const server = createServer({ runtime }); const client = new Client({ name: "runtime", version: "1" }); const [ct, st] = InMemoryTransport.createLinkedPair(); await Promise.all([server.connect(st), client.connect(ct)]); return { client, close: async () => { await client.close(); await server.close(); } }; }

describe("public runtime process tools", () => {
  it("registers exactly three tools with reviewed annotations", async () => { const h = await harness(); try { const tools = (await h.client.listTools()).tools.filter(t => ["godot_run_project", "godot_stop_project", "godot_run_output"].includes(t.name)); expect(tools.map(t => t.name)).toEqual(["godot_run_project", "godot_stop_project", "godot_run_output"]); expect(tools.map(t => t.annotations)).toEqual([
      { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    ]); const error = await h.client.callTool({ name: "godot_run_project", arguments: {} }); expect(error.isError).toBe(true); expect(error.structuredContent).toBeUndefined(); expect(JSON.parse((error.content as any)[0].text)).toEqual({ code: "not_connected", message: "The runtime process service is not configured.", hint: "Configure Godot and the runtime session coordinator before using process tools." }); } finally { await h.close(); } });

  it("dispatches normalized inputs and outputs independently of editor and LSP", async () => {
    const runtime = { launch: vi.fn().mockResolvedValue({ id: "a".repeat(32), mode: "normal", state: "running", pid: 4, startedAt: 9, bridgeTransport: "socket" }), stop: vi.fn().mockResolvedValue({ sessionId: "a".repeat(32), alreadyStopped: false, graceful: true, forced: false }), output: vi.fn().mockResolvedValue({ sessionId: "a".repeat(32), running: true, records: [], next: 0, lost: 0, truncated: false }) };
    const h = await harness(runtime); try { expect(await h.client.callTool({ name: "godot_run_project", arguments: { scene: "res://main.tscn", arguments: ["--headless"] } })).toMatchObject({ structuredContent: { sessionId: "a".repeat(32), mode: "normal", pid: 4 } }); expect(runtime.launch).toHaveBeenCalledWith("normal", { scene: "res://main.tscn", args: ["--headless"] });
      expect(await h.client.callTool({ name: "godot_run_output", arguments: { sessionId: "a".repeat(32), since: 0, limit: 500 } })).toMatchObject({ structuredContent: { running: true, records: [] } });
    } finally { await h.close(); }
  });

  it("rejects strict paths, argument byte limits, totals, cursors, and pages with stable errors", async () => { const h = await harness({ launch: vi.fn(), stop: vi.fn(), output: vi.fn() }); try { const bad = [
      ["godot_run_project", { scene: "main.tscn" }], ["godot_run_project", { arguments: Array(33).fill("x") }], ["godot_run_project", { arguments: ["é".repeat(513)] }], ["godot_run_project", { arguments: Array(9).fill("x".repeat(1024)) }],
      ["godot_run_output", { sessionId: "a".repeat(32), since: Number.MAX_SAFE_INTEGER + 1, limit: 1 }], ["godot_run_output", { sessionId: "a".repeat(32), since: 0, limit: 501 }],
    ] as const; for (const [name, args] of bad) expect(await h.client.callTool({ name, arguments: args as any }), `${name} ${JSON.stringify(args)}`).toMatchObject({ isError: true }); expect(await h.client.callTool({ name: "godot_run_project", arguments: { extra: true } })).toMatchObject({ isError: true }); } finally { await h.close(); } });

  it("publishes exact success-or-standard-error schemas and copies only guarded own data", async () => {
    const throwing = Object.create({ secret: "inherited" }); Object.defineProperty(throwing, "id", { get() { throw new Error("getter ran"); } });
    const runtime = { launch: vi.fn().mockResolvedValue(throwing), stop: vi.fn(), output: vi.fn() }; const bad = await harness(runtime); try { await bad.client.listTools(); const result = await bad.client.callTool({ name: "godot_run_project", arguments: {} }); expect(result.isError).toBe(true); expect(result.structuredContent).toBeUndefined(); expect(JSON.parse((result.content as any)[0].text)).toEqual({ code: "godot_error", message: "Runtime service returned an invalid response.", hint: "Check that the runtime coordinator and MCP server versions are compatible." }); } finally { await bad.close(); }
    const hostile = Object.assign(Object.create({ secret: "inherited" }), { id: "b".repeat(32), mode: "normal", state: "running", pid: 5, startedAt: 10, bridgeTransport: "file", secret: "own", extra: true });
    const good = await harness({ launch: vi.fn().mockResolvedValue(hostile), stop: vi.fn().mockResolvedValue({ sessionId: "b".repeat(32), alreadyStopped: false, graceful: true, forced: false, childId: "leak", secret: "leak" }), output: vi.fn().mockResolvedValue({ sessionId: "b".repeat(32), running: false, exit: { code: 0, signal: null, at: 11 }, records: [{ cursor: 0, stream: "stdout", at: 10, text: "ok", truncated: false, secret: "leak" }], next: 1, lost: 0, truncated: false, extra: true }) });
    try { for (const [name, args] of [["godot_run_project", {}], ["godot_stop_project", { sessionId: "b".repeat(32) }], ["godot_run_output", { sessionId: "b".repeat(32), since: 0, limit: 1 }]] as const) { const result = await good.client.callTool({ name, arguments: args }); expect(JSON.parse((result.content as any)[0].text)).toEqual(result.structuredContent); expect(JSON.stringify(result.structuredContent)).not.toMatch(/secret|childId|extra/); } } finally { await good.close(); }
  });

  it("advertises exact required success fields without registry error fields and permits absent bridge transport", async () => {
    const runtime = { launch: vi.fn().mockResolvedValue({ id: "c".repeat(32), mode: "normal", state: "running", pid: 6, startedAt: 12 }), stop: vi.fn(), output: vi.fn() }; const h = await harness(runtime);
    try { const tools = (await h.client.listTools()).tools.filter(tool => tool.name.startsWith("godot_run_")); const launch = tools.find(tool => tool.name === "godot_run_project")!; const output = tools.find(tool => tool.name === "godot_run_output")!;
      expect(launch.outputSchema).toMatchObject({ type: "object", required: expect.arrayContaining(["sessionId", "mode", "pid", "startedAt"]), additionalProperties: false }); expect((launch.outputSchema as any).required).not.toContain("bridgeTransport"); expect((launch.outputSchema as any).properties).not.toHaveProperty("code");
      expect(output.outputSchema).toMatchObject({ required: expect.arrayContaining(["sessionId", "running", "records", "next", "lost", "truncated"]), additionalProperties: false }); expect((output.outputSchema as any).properties).not.toHaveProperty("hint");
      const result = await h.client.callTool({ name: "godot_run_project", arguments: {} }); expect(result).toMatchObject({ structuredContent: { sessionId: "c".repeat(32), pid: 6 } }); expect(result.structuredContent).not.toHaveProperty("bridgeTransport");
    } finally { await h.close(); }
  });

  it("redacts a generated runtime token from structured public exit metadata", async () => {
    const token = "runtime-token-012345678901234567890123456789";
    const child = new EventEmitter() as EventEmitter & { pid: number; stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn>; exitCode: number | null; signalCode: NodeJS.Signals | null };
    child.pid = 4321; child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = vi.fn(() => true); child.exitCode = null; child.signalCode = null;
    const runner = new ProcessRunner({ spawn: vi.fn(() => child) as any, validate: vi.fn().mockResolvedValue(undefined), verifyTree: vi.fn().mockResolvedValue(undefined) } as any);
    const coordinator = new RuntimeSessionCoordinator({ runner, secret: () => token });
    const h = await harness(coordinator);
    let sessionId: string | undefined;
    try {
      const launching = h.client.callTool({ name: "godot_run_project", arguments: {} });
      await vi.waitFor(() => expect(child.listenerCount("spawn")).toBe(1));
      child.emit("spawn");
      const launch = await launching;
      sessionId = (launch.structuredContent as any).sessionId;
      child.emit("error", new Error(`spawn failed with ${token}`));
      child.exitCode = 1; child.emit("exit", 1, null); child.stdout.emit("close"); child.stderr.emit("close");
      const output = await h.client.callTool({ name: "godot_run_output", arguments: { sessionId, since: 0, limit: 10 } });
      expect(JSON.stringify(output.structuredContent)).not.toContain(token);
      expect((output.structuredContent as any).exit.error).toBe("spawn failed with [redacted]");
    } finally {
      if (sessionId) await coordinator.stop(sessionId).catch(() => undefined);
      await h.close();
    }
  });

  it("redacts a generated runtime token from a synchronous startup failure at the public boundary", async () => {
    const token = "startup-token-012345678901234567890123456789";
    const runner = new ProcessRunner({
      spawn: vi.fn(() => { throw new Error(`spawn failed with ${token}`); }),
      validate: vi.fn().mockResolvedValue(undefined),
    } as any);
    const runtime = new RuntimeSessionCoordinator({ runner, secret: () => token });
    const h = await harness(runtime);
    try {
      const result = await h.client.callTool({ name: "godot_run_project", arguments: {} });
      const body = JSON.stringify(result);
      expect(body).not.toContain(token);
      expect(body).toContain("spawn failed with [redacted]");
    } finally { await h.close(); }
  });

  it("redacts bootstrap and connect failures at the MCP registry boundary", async () => {
    const token = "bootstrap-connect-token-012345678901234567890123";
    const runtime = {
      redactError: (error: unknown) => redactRuntimeError(error, [token]),
      launch: vi.fn()
        .mockRejectedValueOnce(new Error(`safe bootstrap failure: ${token}`))
        .mockRejectedValueOnce(new Error(`safe connect failure: ${token}`)),
    };
    const h = await harness(runtime);
    try {
      for (const safeMessage of ["safe bootstrap failure", "safe connect failure"]) {
        const result = await h.client.callTool({ name: "godot_run_project", arguments: {} });
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result)).not.toContain(token);
        expect((result.content as any)[0].text).toContain(safeMessage);
        expect(result.structuredContent).toBeUndefined();
      }
    } finally { await h.close(); }
  });

  it("redacts retained final-stop failures at the MCP registry boundary", async () => {
    const token = "retained-stop-token-012345678901234567890123";
    const runtime = {
      redactError: (error: unknown) => redactRuntimeError(error, [token]),
      stop: vi.fn().mockRejectedValue(new Error(`safe retained cleanup failure: ${token}`)),
    };
    const h = await harness(runtime);
    try {
      const result = await h.client.callTool({ name: "godot_stop_project", arguments: { sessionId: "a".repeat(32) } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain(token);
      expect((result.content as any)[0].text).toContain("safe retained cleanup failure");
      expect(result.structuredContent).toBeUndefined();
    } finally { await h.close(); }
  });
});
