import { link, lstat, mkdir, mkdtemp, readdir, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readStableResponse, RuntimeBridgeClient, verifyPublishedRequest } from "../src/runtime/bridge-client.js";
import { encodeFrame, FrameDecoder, plainJson, computeResponseProof } from "../src/runtime/bridge-protocol.js";
import { computeAddonFingerprint, getRuntimeAddonDir, RUNTIME_CAPABILITIES } from "../src/runtime/contract.js";
import { isRuntimeSocketFallbackEligible } from "../src/runtime/bootstrap.js";
import { MockRuntimeBridge } from "./mock-runtime-bridge.js";

const roots: string[] = [];
const SESSION = "0123456789abcdef0123456789abcdef";
const TOKEN = "t".repeat(64);

async function fixture(port: number) {
  const userRoot = await realpath(await mkdtemp(join(tmpdir(), "robogodot-runtime-"))); roots.push(userRoot);
  const sessionRoot = join(userRoot, ".mcp", SESSION); await mkdir(sessionRoot, { recursive: true });
  const configPath = join(sessionRoot, "bridge-config-v1.json");
  await writeFile(configPath, JSON.stringify({ version: 1, protocolVersion: 1, sessionId: SESSION, token: TOKEN, preferredPort: port }));
  return { sessionId: SESSION, userRoot, sessionRoot, configPath, manifestVersion: 1, launcherResource: "res://addons/godot_control_mcp/runtime/runtime_launcher.gd", bridgeResource: "res://addons/godot_control_mcp/runtime/bridge_manifest.gd", args: ["--script", "x", "--", "--mcp-runtime-config", configPath] } as const;
}

async function fixtureV2(port: number) {
  const userRoot = await realpath(await mkdtemp(join(tmpdir(), "robogodot-runtime-v2-"))); roots.push(userRoot);
  const sessionRoot = join(userRoot, ".mcp", SESSION); await mkdir(sessionRoot, { recursive: true });
  const configPath = join(sessionRoot, "bridge-config-v2.json");
  const addonFingerprint = await computeAddonFingerprint(getRuntimeAddonDir());
  const capabilities = [...RUNTIME_CAPABILITIES];
  await writeFile(configPath, JSON.stringify({ version: 2, protocolVersion: 2, sessionId: SESSION, token: TOKEN, preferredPort: port, addonFingerprint, capabilities }));
  return { sessionId: SESSION, userRoot, sessionRoot, configPath, manifestVersion: 2, protocolVersion: 2, addonFingerprint, capabilities, launcherResource: "res://addons/godot_control_mcp/runtime/runtime_launcher.gd", bridgeResource: "res://addons/godot_control_mcp/runtime/bridge_manifest.gd", args: ["--script", "x", "--", "--mcp-runtime-config", configPath] } as const;
}

afterEach(async () => { await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))); });

describe("runtime bridge protocol", () => {
  it("rejects a response inode with another hard-link name", async () => {
    const root = await mkdtemp(join(tmpdir(), "robogodot-hardlink-")); roots.push(root); const response = join(root, "resp-1.json");
    await writeFile(response, JSON.stringify({ type: "response", id: 1 })); await link(response, join(root, "alias.json"));
    await expect(readStableResponse(response)).resolves.toBeUndefined();
  });
  it("decodes partial and coalesced bounded frames", () => {
    const decoder = new FrameDecoder(); const a = encodeFrame({ a: 1 }); const b = encodeFrame({ b: 2 });
    expect(decoder.push(a.subarray(0, 3))).toEqual([]);
    const coalesced = decoder.push(Buffer.concat([a.subarray(3), b]));
    expect(coalesced.map(f => f.parsed)).toEqual([{ a: 1 }, { b: 2 }]);
    expect(() => new FrameDecoder().push(Buffer.from([0, 16, 0, 1]))).toThrow(/frame/i);
  });

  it("rejects zero, oversized, invalid UTF-8, and receive-buffer overflow frames", () => {
    expect(() => new FrameDecoder().push(Buffer.alloc(4))).toThrow(/length/i);
    const oversized = Buffer.alloc(4); oversized.writeUInt32BE(1024 * 1024 + 1); expect(() => new FrameDecoder().push(oversized)).toThrow(/length/i);
    const utf8 = Buffer.from([0, 0, 0, 3, 0x22, 0xff, 0x22]); expect(() => new FrameDecoder().push(utf8)).toThrow();
    expect(() => new FrameDecoder().push(Buffer.alloc(2 * 1024 * 1024 + 1))).toThrow(/buffer/i);
  });

  it("classifies only pre-auth loopback unavailability as socket-fallback eligible", () => {
    expect(isRuntimeSocketFallbackEligible({ code: "ECONNREFUSED" }, "before_peer_auth")).toBe(true);
    expect(isRuntimeSocketFallbackEligible({ code: "EHOSTUNREACH" }, "before_peer_auth")).toBe(true);
    expect(isRuntimeSocketFallbackEligible({ code: "ECONNRESET" }, "before_peer_auth")).toBe(true);
    expect(isRuntimeSocketFallbackEligible({ code: "ECONNREFUSED" }, "connected")).toBe(false);
    expect(isRuntimeSocketFallbackEligible({ code: "ECONNREFUSED" }, "peer_responded")).toBe(false);
    expect(isRuntimeSocketFallbackEligible({ code: "EPROTO" }, "before_connect")).toBe(false);
  });

  it("normalizes only own data properties within JSON structural bounds", () => {
    let reads = 0; const getter = Object.defineProperty({}, "secret", { enumerable: true, get() { reads++; return "bad"; } });
    expect(() => plainJson(getter)).toThrow(/data property/i); expect(reads).toBe(0);
    expect(() => plainJson(new Proxy({}, { ownKeys() { throw new Error("trap"); } }))).toThrow(/bridge result/i);
    const cycle: any = {}; cycle.self = cycle; expect(() => plainJson(cycle)).toThrow(/cycle/i);
    let deep: any = null; for (let i = 0; i < 34; i++) deep = [deep]; expect(() => plainJson(deep)).toThrow(/depth/i);
    expect(() => plainJson(Number.NaN)).toThrow(/finite/i);
    expect(() => plainJson("x".repeat(8193))).toThrow(/string/i);
    expect(() => plainJson(Array.from({ length: 501 }))).toThrow(/array/i);
    expect(plainJson(Array.from({ length: 501 }, () => 0), { maxArrayLength: 1000 })).toHaveLength(501);
    expect(() => plainJson(Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`k${i}`, i])))).toThrow(/keys/i);
    let arrayReads = 0; const accessor = [1]; Object.defineProperty(accessor, "0", { enumerable: true, get() { arrayReads++; return 1; } });
    expect(() => plainJson(accessor)).toThrow(/data property/i); expect(arrayReads).toBe(0);
    expect(() => plainJson(new Proxy([], { getOwnPropertyDescriptor() { throw new Error("array trap"); } }))).toThrow(/bridge result/i);
  });
});

describe("RuntimeBridgeClient", () => {
  it("uses the prepared one-shot config after the launcher consumes it", async () => {
    const bridge = await MockRuntimeBridge.socket({ sessionId: SESSION, token: TOKEN }); const config = await fixture(bridge.port); const client = new RuntimeBridgeClient();
    await client.prepare(config); await unlink(config.configPath); await expect(client.connect(config)).resolves.toBe("socket");
    await client.close(); await bridge.close();
  });

  it("accepts a request publication consumed before post-link verification", async () => {
    const root = await mkdtemp(join(tmpdir(), "robogodot-consumed-")); roots.push(root); const source = join(root, "source.tmp"); const published = join(root, "req-1.json");
    await writeFile(source, "{}"); await link(source, published); const identity = await lstat(source); await unlink(published);
    await expect(verifyPublishedRequest(published, identity)).resolves.toBeUndefined();
  });

  it("authenticates a versioned socket and ignores stale, duplicate, and wrong-session replies", async () => {
    const bridge = await MockRuntimeBridge.socket({ sessionId: SESSION, token: TOKEN });
    const client = new RuntimeBridgeClient(); expect(await client.connect(await fixture(bridge.port))).toBe("socket");
    bridge.beforeResponse = request => [{ ...request, type: "response", id: request.id - 1, result: "stale" }, { ...request, type: "response", sessionId: "f".repeat(32), result: "wrong" }];
    await expect(client.request(SESSION, "runtime.scene_tree", {}, 1000)).resolves.toEqual({ ok: true });
    await client.close(); await bridge.close();
  });

  it("authenticates v2 request proofs and unwraps an authenticated response envelope", async () => {
    const bridge = await MockRuntimeBridge.socket({ sessionId: SESSION, token: TOKEN, protocolVersion: 2 });
    const client = new RuntimeBridgeClient();
    const config = await fixtureV2(bridge.port);
    expect(await client.connect(config)).toBe("socket");
    await expect(client.request(SESSION, "runtime.scene_tree", {}, 1000)).resolves.toEqual({ ok: true });
    expect(bridge.requests).toHaveLength(1);
    expect(bridge.requests[0]).toMatchObject({ version: 2, requestNonce: expect.stringMatching(/^[a-f0-9]{64}$/), requestProof: expect.stringMatching(/^[a-f0-9]{64}$/) });
    await client.close(); await bridge.close();
  });

  it("authenticates a v2 runtime health request and returns contract capabilities", async () => {
    const bridge = await MockRuntimeBridge.socket({ sessionId: SESSION, token: TOKEN, protocolVersion: 2 });
    const client = new RuntimeBridgeClient();
    await client.connect(await fixtureV2(bridge.port));
    await expect(client.request(SESSION, "runtime.health", {}, 1000)).resolves.toMatchObject({ manifestVersion: 2, protocolVersion: 2, addonFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/), capabilities: { scene_tree: true, get_node: true, input: true, screenshot: true, snapshot: true }, engine: expect.objectContaining({ major: expect.any(Number), minor: expect.any(Number), patch: expect.any(Number), status: expect.any(String) }), physicsFrame: expect.any(Number), renderFrame: expect.any(Number) });
    await client.close(); await bridge.close();
  });

  it("rejects a tampered v2 response payload even when the response arrives before a valid reply", async () => {
    const bridge = await MockRuntimeBridge.socket({ sessionId: SESSION, token: TOKEN, protocolVersion: 2 });
    const client = new RuntimeBridgeClient();
    const config = await fixtureV2(bridge.port);
    await client.connect(config);
    bridge.beforeResponse = request => {
      const responseNonce = "c".repeat(64);
      const original = { status: "ok", data: { ok: true } };
      return [{ type: "response", version: 2, sessionId: SESSION, id: request.id, responseNonce, responseProof: computeResponseProof(TOKEN, SESSION, request.id, responseNonce, JSON.stringify(original)), result: { status: "ok", data: { ok: false } } }];
    };
    await expect(client.request(SESSION, "runtime.scene_tree", {}, 1000)).rejects.toThrow(/proof|auth/i);
    await client.close(); await bridge.close();
  });

  it.each([
    ["invalid", { invalidResponseHmac: true }],
    ["missing", { missingResponseHmac: true }],
  ] as const)("rejects a %s v2 response HMAC without retrying", async (_name, fault) => {
    const bridge = await MockRuntimeBridge.socket({ sessionId: SESSION, token: TOKEN, protocolVersion: 2, ...fault });
    const client = new RuntimeBridgeClient(); await client.connect(await fixtureV2(bridge.port));
    await expect(client.request(SESSION, "runtime.scene_tree", {}, 1000)).rejects.toThrow(/proof|envelope/i);
    expect(bridge.requests).toHaveLength(1); await client.close(); await bridge.close();
  });

  it("settles a duplicated response once and ignores the duplicate response ID", async () => {
    const bridge = await MockRuntimeBridge.socket({ sessionId: SESSION, token: TOKEN, protocolVersion: 2, duplicateResponse: true });
    const client = new RuntimeBridgeClient(); await client.connect(await fixtureV2(bridge.port));
    await expect(client.request(SESSION, "runtime.scene_tree", {}, 1000)).resolves.toEqual({ ok: true });
    expect(bridge.requests).toHaveLength(1); await client.close(); await bridge.close();
  });

  it("falls back only for an unavailable loopback endpoint and never replays a published request", async () => {
    const config = await fixture(65534); const bridge = await MockRuntimeBridge.file({ sessionId: SESSION, token: TOKEN, sessionRoot: config.sessionRoot });
    const client = new RuntimeBridgeClient(); expect(await client.connect(config)).toBe("file");
    await expect(client.request(SESSION, "runtime.get_node", {}, 1000)).resolves.toEqual({ ok: true });
    expect(bridge.requests).toHaveLength(1);
    expect(bridge.requests[0]).not.toHaveProperty("token");
    expect(bridge.requests[0]).toMatchObject({ requestNonce: expect.stringMatching(/^[a-f0-9]{64}$/), requestProof: expect.stringMatching(/^[a-f0-9]{64}$/), paramsJson: "{}" });
    await client.close(); await bridge.close();
  });

  it("serializes file requests so later IDs are not published while an earlier request is outstanding", async () => {
    const config = await fixture(65534); const bridge = await MockRuntimeBridge.file({ sessionId: SESSION, token: TOKEN, sessionRoot: config.sessionRoot, hold: true }); const client = new RuntimeBridgeClient(); await client.connect(config);
    const first = client.request(SESSION, "runtime.scene_tree", {}, 1000); const second = client.request(SESSION, "runtime.get_node", {}, 1000); void first.catch(() => undefined); void second.catch(() => undefined);
    await expect.poll(() => bridge.requests.length).toBe(1); await new Promise(resolve => setTimeout(resolve, 30)); expect(bridge.ids).toEqual([1]);
    await client.close(); await expect(first).rejects.toThrow(/closed/i); await expect(second).rejects.toThrow(/closed/i); await bridge.close();
  });

  it("allows a new connection attempt after an unpublished attempt rejects", async () => {
    const client = new RuntimeBridgeClient();
    const invalid = await fixture(1); await writeFile(invalid.configPath, "not json");
    await expect(client.connect(invalid)).rejects.toThrow();
    const bridge = await MockRuntimeBridge.socket({ sessionId: SESSION, token: TOKEN });
    await expect(client.connect(await fixture(bridge.port))).resolves.toBe("socket");
    await client.close(); await bridge.close();
  });

  it("bounds pending requests, uses monotonic IDs, normalizes output, and cancels on close", async () => {
    const bridge = await MockRuntimeBridge.socket({ sessionId: SESSION, token: TOKEN, hold: true });
    const client = new RuntimeBridgeClient(); await client.connect(await fixture(bridge.port));
    const pending = Array.from({ length: 32 }, () => client.request(SESSION, "runtime.scene_tree", {}, 5000));
    await expect(client.request(SESSION, "runtime.scene_tree", {}, 5000)).rejects.toThrow(/pending/i);
    for (let i = 0; i < 50 && bridge.ids.length < 32; i++) await new Promise(resolve => setTimeout(resolve, 2));
    await client.close(); await expect(Promise.all(pending)).rejects.toThrow(/closed/i);
    expect(bridge.ids).toEqual(Array.from({ length: 32 }, (_, i) => i + 1)); await bridge.close();
  });

  it("coalesces concurrent connect and rejects forged mutual-auth acknowledgements", async () => {
    const bridge = await MockRuntimeBridge.socket({ sessionId: SESSION, token: TOKEN }); const config = await fixture(bridge.port);
    const client = new RuntimeBridgeClient(); const [a, b] = await Promise.all([client.connect(config), client.connect(config)]);
    expect([a, b]).toEqual(["socket", "socket"]); expect(bridge.connections).toBe(1); await client.close(); await bridge.close();
    const forged = await MockRuntimeBridge.socket({ sessionId: SESSION, token: TOKEN, forgedAck: true }); const bad = new RuntimeBridgeClient();
    await expect(bad.connect(await fixture(forged.port))).rejects.toThrow(/proof|handshake|auth/i); await bad.close(); await forged.close();
  });

  it("does not fall back after a connected peer misses the handshake deadline", async () => {
    const provisional = await fixture(1);
    const bridge = await MockRuntimeBridge.socket({ sessionId: SESSION, token: TOKEN, sessionRoot: provisional.sessionRoot, ackDelayMs: 400 });
    const config = { ...provisional, args: ["--script", "x", "--", "--mcp-runtime-config", provisional.configPath] } as const;
    const stored = JSON.parse(await (await import("node:fs/promises")).readFile(config.args[4], "utf8")); stored.preferredPort = bridge.port; await writeFile(config.args[4], JSON.stringify(stored));
    const client = new RuntimeBridgeClient({ handshakeTimeoutMs: 250 }); await expect(client.connect(config)).rejects.toThrow(/deadline|handshake/i);
    expect(bridge.confirmations).toBe(0); expect(bridge.requests).toHaveLength(0); await client.close(); await bridge.close();
  });

  it("fails instead of falling back when authenticated peer readiness is delayed", async () => {
    const provisional = await fixture(1);
    const bridge = await MockRuntimeBridge.socket({ sessionId: SESSION, token: TOKEN, sessionRoot: provisional.sessionRoot, readyDelayMs: 400 });
    const stored = JSON.parse(await (await import("node:fs/promises")).readFile(provisional.configPath, "utf8")); stored.preferredPort = bridge.port; await writeFile(provisional.configPath, JSON.stringify(stored));
    const client = new RuntimeBridgeClient({ handshakeTimeoutMs: 250 }); await expect(client.connect(provisional)).rejects.toThrow(/deadline|handshake/i);
    expect(bridge.requests).toHaveLength(0); await client.close(); await bridge.close();
  });

  it("fails instead of falling back when peer readiness is omitted", async () => {
    const provisional = await fixture(1); const bridge = await MockRuntimeBridge.socket({ sessionId: SESSION, token: TOKEN, sessionRoot: provisional.sessionRoot, omitReady: true });
    const stored = JSON.parse(await (await import("node:fs/promises")).readFile(provisional.configPath, "utf8")); stored.preferredPort = bridge.port; await writeFile(provisional.configPath, JSON.stringify(stored));
    const client = new RuntimeBridgeClient({ handshakeTimeoutMs: 250 }); await expect(client.connect(provisional)).rejects.toThrow(/deadline|handshake/i);
    expect(bridge.requests).toHaveLength(0); await client.close(); await bridge.close();
  });

  it("fails instead of falling back when readiness is lost after publication", async () => {
    const provisional = await fixture(1); const bridge = await MockRuntimeBridge.socket({ sessionId: SESSION, token: TOKEN, sessionRoot: provisional.sessionRoot, loseReadyAfterSend: true });
    const stored = JSON.parse(await (await import("node:fs/promises")).readFile(provisional.configPath, "utf8")); stored.preferredPort = bridge.port; await writeFile(provisional.configPath, JSON.stringify(stored));
    const client = new RuntimeBridgeClient({ handshakeTimeoutMs: 250 }); await expect(client.connect(provisional)).rejects.toThrow(/deadline|handshake/i); expect(bridge.readinessWrites).toBe(1);
    expect(bridge.requests).toHaveLength(0); await client.close(); await bridge.close();
  });

  it("labels every runtime request with its operation class", async () => {
    const bridge = await MockRuntimeBridge.socket({ sessionId: SESSION, token: TOKEN });
    const client = new RuntimeBridgeClient(); await client.connect(await fixture(bridge.port));
    await client.request(SESSION, "runtime.health", {}, 1000);
    await client.request(SESSION, "runtime.wait_physics", { frames: 1 }, 1000);
    await client.request(SESSION, "runtime.input", { kind: "action", action: "jump", mode: "release" }, 1000);
    expect(bridge.requests.map(request => request.operation)).toEqual(["read", "wait", "mutating"]);
    await client.close(); await bridge.close();
  });

  it("cancels a queued wait before dispatch without publishing or replaying it", async () => {
    const config = await fixture(65534); const bridge = await MockRuntimeBridge.file({ sessionId: SESSION, token: TOKEN, sessionRoot: config.sessionRoot, hold: true });
    const client = new RuntimeBridgeClient(); await client.connect(config);
    const first = client.request(SESSION, "runtime.wait_physics", { frames: 1 }, 1000); const controller = new AbortController();
    const second = client.request(SESSION, "runtime.wait_physics", { frames: 1 }, 1000, { signal: controller.signal });
    await expect.poll(() => bridge.ids).toEqual([1]); controller.abort(); await expect(second).rejects.toThrow(/cancel/i);
    expect(bridge.ids).toEqual([1]); await client.close(); await expect(first).rejects.toThrow(/closed/i); await bridge.close();
  });

  it("expires a queued request before file dispatch and leaves no bridge artifacts", async () => {
    const config = await fixture(65534); const bridge = await MockRuntimeBridge.file({ sessionId: SESSION, token: TOKEN, sessionRoot: config.sessionRoot, hold: true });
    const client = new RuntimeBridgeClient(); await client.connect(config);
    const first = client.request(SESSION, "runtime.wait_physics", { frames: 1 }, 1000); void first.catch(() => undefined);
    const second = client.request(SESSION, "runtime.scene_tree", {}, 20); const secondFailure = expect(second).rejects.toThrow(/deadline/i); await expect.poll(() => bridge.ids).toEqual([1]);
    await secondFailure; expect(bridge.ids).toEqual([1]);
    await client.close(); await expect(first).rejects.toThrow(/closed/i); await bridge.close();
    expect((await readdir(config.sessionRoot)).filter(name => /^(?:req|resp)-|^\.(?:req|resp)-/.test(name))).toEqual([]);
  });

  it("handles delayed and interrupted file publication without leaking request or response files", async () => {
    const config = await fixture(65534); const bridge = await MockRuntimeBridge.file({ sessionId: SESSION, token: TOKEN, sessionRoot: config.sessionRoot, responseDelayMs: 20, interruptFilePublicationMs: 20 });
    const client = new RuntimeBridgeClient(); await client.connect(config);
    await expect(client.request(SESSION, "runtime.scene_tree", {}, 1000)).resolves.toEqual({ ok: true });
    expect((await readdir(config.sessionRoot)).filter(name => /^(?:req|resp)-|^\.(?:req|resp)-/.test(name))).toEqual([]);
    await client.close(); await bridge.close();
  });

  it("does not replay a mutating request after the selected socket is lost", async () => {
    const bridge = await MockRuntimeBridge.socket({ sessionId: SESSION, token: TOKEN, loseSocketAfterRequest: true });
    const client = new RuntimeBridgeClient(); await client.connect(await fixture(bridge.port));
    await expect(client.request(SESSION, "runtime.input", { kind: "action", action: "jump", mode: "press" }, 1000)).rejects.toThrow(/closed|publication/i);
    expect(bridge.requests).toHaveLength(1); expect(bridge.requests[0]?.operation).toBe("mutating"); await client.close(); await bridge.close();
  });

  it("normalizes complete request params without invoking getters or toJSON before publication", async () => {
    const bridge = await MockRuntimeBridge.socket({ sessionId: SESSION, token: TOKEN }); const client = new RuntimeBridgeClient(); await client.connect(await fixture(bridge.port));
    let invoked = 0; const params = Object.defineProperties({}, { value: { enumerable: true, get() { invoked++; return 1; } }, toJSON: { enumerable: false, value() { invoked++; return {}; } } });
    await expect(client.request(SESSION, "runtime.scene_tree", params, 1000)).rejects.toThrow(/data property/i);
    expect(invoked).toBe(0); expect(bridge.requests).toHaveLength(0); expect((client as any).nextId).toBe(1); await client.close(); await bridge.close();
  });

  it("issues MAX_SAFE_INTEGER once and rejects before mutating exhausted state", async () => {
    const bridge = await MockRuntimeBridge.socket({ sessionId: SESSION, token: TOKEN }); const client = new RuntimeBridgeClient(); await client.connect(await fixture(bridge.port));
    (client as any).nextId = Number.MAX_SAFE_INTEGER;
    await expect(client.request(SESSION, "runtime.scene_tree", {}, 1000)).resolves.toEqual({ ok: true });
    await expect(client.request(SESSION, "runtime.scene_tree", {}, 1000)).rejects.toThrow(/exhausted/i);
    expect((client as any).nextId).toBe(Number.MAX_SAFE_INTEGER); await client.close(); await bridge.close();
  });
});
