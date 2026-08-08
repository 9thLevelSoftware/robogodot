import { lstat, mkdir, readFile, readdir, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeBootstrap } from "../src/runtime/bootstrap.js";
import { toToolError } from "../src/errors.js";

const roots: string[] = [];
const SESSION = "0123456789abcdef0123456789abcdef";
const TOKEN = "t".repeat(64);
const SCENE = "res://test_scene.tscn";

async function fixture() {
  const userRoot = await realpath(await mkdtemp(join(tmpdir(), "robogodot-bootstrap-"))); roots.push(userRoot);
  const approvedRoot = join(userRoot, ".mcp"); const sessionRoot = join(approvedRoot, SESSION);
  await mkdir(sessionRoot, { recursive: true });
  const launcherPath = resolve("../addons/godot_control_mcp/runtime/runtime_launcher.gd");
  const bridgePath = resolve("../addons/godot_control_mcp/runtime/bridge_manifest.gd");
  const result = { userRoot, sessionRoot, manifestVersion: 1, launcherPath, bridgePath, scene: SCENE };
  const bridge = { call: vi.fn().mockResolvedValue(result) };
  return { userRoot, approvedRoot, sessionRoot, result, bridge };
}

afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

describe("RuntimeBootstrap", () => {
  it("uses the authenticated bounded RPC and returns token-free fixed launcher arguments", async () => {
    const f = await fixture(); const bootstrap = new RuntimeBootstrap(f.bridge);
    const config = await bootstrap.prepare({ sessionId: SESSION, token: TOKEN, protocolVersion: 1, preferredPort: 9301, scene: SCENE });
    expect(f.bridge.call).toHaveBeenCalledWith("runtime.prepare", { sessionId: SESSION, token: TOKEN, protocolVersion: 1, preferredPort: 9301, scene: SCENE }, { timeoutMs: 15_000, maxRequestBytes: 32_768 });
    expect(config).toEqual(expect.objectContaining({ sessionId: SESSION, userRoot: f.userRoot, sessionRoot: f.sessionRoot, configPath: expect.stringMatching(/bridge-config-v1\.json$/), manifestVersion: 1, launcherResource: "res://addons/godot_control_mcp/runtime/runtime_launcher.gd", bridgeResource: "res://addons/godot_control_mcp/runtime/bridge_manifest.gd" }));
    expect(config.args).toEqual(["--script", "res://addons/godot_control_mcp/runtime/runtime_launcher.gd", "--", "--mcp-runtime-config", expect.any(String)]);
    expect(JSON.stringify(config)).not.toContain(TOKEN);
    expect(config.args.join(" ")).not.toContain(TOKEN);
    expect(config.configPath).toBe(config.args[4]);
    const stored = JSON.parse(await readFile(config.configPath, "utf8"));
    expect(stored).toEqual({ version: 1, sessionId: SESSION, token: TOKEN, protocolVersion: 1, preferredPort: 9301, scene: SCENE, launcherResource: config.launcherResource, bridgeResource: config.bridgeResource });
  });

  it("uses the project's configured main scene when launch omits a scene", async () => {
    const f = await fixture(); const bootstrap = new RuntimeBootstrap(f.bridge);
    const config = await bootstrap.prepare({ sessionId: SESSION, token: TOKEN, protocolVersion: 1, preferredPort: 9301 });
    expect(f.bridge.call).toHaveBeenCalledWith("runtime.prepare", { sessionId: SESSION, token: TOKEN, protocolVersion: 1, preferredPort: 9301 }, { timeoutMs: 15_000, maxRequestBytes: 32_768 });
    expect(JSON.parse(await readFile(config.configPath, "utf8"))).toMatchObject({ scene: SCENE });
  });

  it("redacts the runtime token from an asynchronous bootstrap failure at the serialized error boundary", async () => {
    const f = await fixture();
    const safeMessage = "safe bootstrap connection failure";
    f.bridge.call.mockRejectedValueOnce(new Error(`${safeMessage}: ${TOKEN}`));
    const error = await new RuntimeBootstrap(f.bridge).prepare({ sessionId: SESSION, token: TOKEN, protocolVersion: 1, preferredPort: 9301, scene: SCENE }).catch(value => value);
    const serialized = toToolError(error).content[0]!.text;
    expect(serialized).toContain(safeMessage);
    expect(serialized).not.toContain(TOKEN);
  });

  it.each([
    ["session traversal", { sessionId: "../escape", token: TOKEN }],
    ["short session", { sessionId: "short", token: TOKEN }],
    ["short token", { sessionId: SESSION, token: "short" }],
    ["oversized token", { sessionId: SESSION, token: "x".repeat(257) }],
  ])("rejects %s before RPC", async (_name, values) => {
    const f = await fixture(); const bootstrap = new RuntimeBootstrap(f.bridge);
    await expect(bootstrap.prepare({ ...values, protocolVersion: 1, preferredPort: 9301, scene: SCENE })).rejects.toThrow();
    expect(f.bridge.call).not.toHaveBeenCalled();
  });

  it("strictly parses the response and rejects a manifest mismatch", async () => {
    const f = await fixture(); const bootstrap = new RuntimeBootstrap(f.bridge);
    f.bridge.call.mockResolvedValueOnce({ ...f.result, extra: true });
    await expect(bootstrap.prepare({ sessionId: SESSION, token: TOKEN, protocolVersion: 1, preferredPort: 9301, scene: SCENE })).rejects.toThrow("response");
  });

  it("cleans the exact plugin-created session after a manifest mismatch", async () => {
    const f = await fixture(); const bootstrap = new RuntimeBootstrap(f.bridge);
    f.bridge.call.mockResolvedValueOnce({ ...f.result, manifestVersion: 2 });
    await expect(bootstrap.prepare({ sessionId: SESSION, token: TOKEN, protocolVersion: 1, preferredPort: 9301, scene: SCENE })).rejects.toThrow("manifest");
    await expect(lstat(f.sessionRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("denies returned roots outside canonical .mcp containment", async () => {
    const f = await fixture(); const bootstrap = new RuntimeBootstrap(f.bridge);
    f.bridge.call.mockResolvedValueOnce({ ...f.result, sessionRoot: f.userRoot });
    await expect(bootstrap.prepare({ sessionId: SESSION, token: TOKEN, protocolVersion: 1, preferredPort: 9301, scene: SCENE })).rejects.toThrow("containment");
  });

  it("rejects unverified launcher or bridge resource paths", async () => {
    const f = await fixture(); const bootstrap = new RuntimeBootstrap(f.bridge);
    f.bridge.call.mockResolvedValueOnce({ ...f.result, launcherPath: f.sessionRoot });
    await expect(bootstrap.prepare({ sessionId: SESSION, token: TOKEN, protocolVersion: 1, preferredPort: 9301, scene: SCENE })).rejects.toThrow(/launcher|resource/);
  });

  it("denies a symlinked session directory", async () => {
    const f = await fixture(); await rm(f.sessionRoot, { recursive: true });
    const outside = await mkdtemp(join(tmpdir(), "robogodot-outside-")); roots.push(outside);
    await symlink(outside, f.sessionRoot, process.platform === "win32" ? "junction" : "dir");
    const bootstrap = new RuntimeBootstrap(f.bridge);
    await expect(bootstrap.prepare({ sessionId: SESSION, token: TOKEN, protocolVersion: 1, preferredPort: 9301, scene: SCENE })).rejects.toThrow(/symbolic|canonical|containment/);
  });

  it("cleans a partial config write and cleanup is exact and idempotent", async () => {
    const f = await fixture(); const neighbor = join(f.approvedRoot, "fedcba9876543210fedcba9876543210"); await mkdir(neighbor);
    const bootstrap = new RuntimeBootstrap(f.bridge, { publishConfig: async path => { await writeFile(`${path}.tmp-injected`, "partial"); throw new Error("disk full"); } });
    await expect(bootstrap.prepare({ sessionId: SESSION, token: TOKEN, protocolVersion: 1, preferredPort: 9301, scene: SCENE })).rejects.toThrow("disk full");
    await expect(lstat(f.sessionRoot)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await lstat(neighbor)).isDirectory()).toBe(true);
    const f2 = await fixture(); const config = await new RuntimeBootstrap(f2.bridge).prepare({ sessionId: SESSION, token: TOKEN, protocolVersion: 1, preferredPort: 9301, scene: SCENE });
    await new RuntimeBootstrap(f2.bridge).cleanup(config); await new RuntimeBootstrap(f2.bridge).cleanup(config);
    await expect(lstat(f2.sessionRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("denies cleanup after the exact session is replaced by a link", async () => {
    const f = await fixture(); const bootstrap = new RuntimeBootstrap(f.bridge);
    const config = await bootstrap.prepare({ sessionId: SESSION, token: TOKEN, protocolVersion: 1, preferredPort: 9301, scene: SCENE });
    await rm(f.sessionRoot, { recursive: true });
    const outside = await mkdtemp(join(tmpdir(), "robogodot-cleanup-outside-")); roots.push(outside);
    await writeFile(join(outside, "keep"), "safe");
    await symlink(outside, f.sessionRoot, process.platform === "win32" ? "junction" : "dir");
    await expect(bootstrap.cleanup(config)).rejects.toThrow(/symbolic|canonical/);
    expect(await readFile(join(outside, "keep"), "utf8")).toBe("safe");
  });

  it("fails closed when the verified private parent is swapped before quarantine", async () => {
    const f = await fixture();
    const config = await new RuntimeBootstrap(f.bridge).prepare({ sessionId: SESSION, token: TOKEN, protocolVersion: 1, preferredPort: 9301, scene: SCENE });
    const outside = await mkdtemp(join(tmpdir(), "robogodot-cleanup-swap-outside-")); roots.push(outside);
    await writeFile(join(outside, "keep"), "sentinel");
    const original = `${f.approvedRoot}.original`;
    const bootstrap = new RuntimeBootstrap(f.bridge, { beforeQuarantine: async (approved: string) => { await rename(approved, original); await symlink(outside, approved, process.platform === "win32" ? "junction" : "dir"); } } as any);
    await expect(bootstrap.cleanup(config)).rejects.toThrow(/identity|symbolic|canonical/);
    expect(await readFile(join(outside, "keep"), "utf8")).toBe("sentinel");
    expect((await lstat(join(original, SESSION))).isDirectory()).toBe(true);
  });

  it("retains a quarantined owner after removal failure and retries the same owner", async () => {
    const f = await fixture(); const removeQuarantine = vi.fn().mockRejectedValueOnce(new Error("quarantine busy")).mockResolvedValueOnce(undefined);
    const bootstrap = new RuntimeBootstrap(f.bridge, { removeQuarantine } as any);
    const config = await bootstrap.prepare({ sessionId: SESSION, token: TOKEN, protocolVersion: 1, preferredPort: 9301, scene: SCENE });
    await expect(bootstrap.cleanup(config)).rejects.toThrow("quarantine busy");
    expect((await readdir(f.approvedRoot)).some(name => name.startsWith(`.mcp-runtime-quarantine-${SESSION}-`))).toBe(true);
    await expect(bootstrap.cleanup(config)).resolves.toBeUndefined();
    expect(removeQuarantine).toHaveBeenCalledTimes(2);
  });

  it("refuses nested links during exact cleanup without touching their targets", async () => {
    const f = await fixture(); const bootstrap = new RuntimeBootstrap(f.bridge);
    const config = await bootstrap.prepare({ sessionId: SESSION, token: TOKEN, protocolVersion: 1, preferredPort: 9301, scene: SCENE });
    const outside = await mkdtemp(join(tmpdir(), "robogodot-nested-outside-")); roots.push(outside);
    await writeFile(join(outside, "keep"), "safe");
    await symlink(outside, join(f.sessionRoot, "nested"), process.platform === "win32" ? "junction" : "dir");
    await expect(bootstrap.cleanup(config)).rejects.toThrow(/symbolic|canonical|link/);
    expect(await readFile(join(outside, "keep"), "utf8")).toBe("safe");
    expect((await lstat(f.sessionRoot)).isDirectory()).toBe(true);
  });

  it("never overwrites a colliding final config and leaves no publication temp", async () => {
    const f = await fixture(); const final = join(f.sessionRoot, "bridge-config-v1.json");
    await writeFile(final, "owned-by-someone-else");
    await expect(new RuntimeBootstrap(f.bridge).prepare({ sessionId: SESSION, token: TOKEN, protocolVersion: 1, preferredPort: 9301, scene: SCENE })).rejects.toThrow();
    expect(await readFile(final, "utf8")).toBe("owned-by-someone-else");
    expect((await readdir(f.sessionRoot)).filter(name => name.includes(".tmp"))).toEqual([]);
  });
});
