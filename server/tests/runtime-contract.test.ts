import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BRIDGE_ERROR_CODES,
  RUNTIME_CAPABILITIES,
  RUNTIME_MANIFEST_VERSION,
  RUNTIME_PROTOCOL_VERSION,
  computeAddonFingerprint,
  getRuntimeAddonDir,
  validateHealthResponse,
  validateV2ProtocolVersion,
} from "../src/runtime/contract.js";
import { verifyV2ResponseEnvelope, computeResponseProof } from "../src/runtime/bridge-protocol.js";
import { RuntimeBootstrap } from "../src/runtime/bootstrap.js";

const roots: string[] = [];
const SESSION = "0123456789abcdef0123456789abcdef";
const TOKEN = "t".repeat(64);
const SCENE = "res://test_scene.tscn";
const ADDON_DIR = getRuntimeAddonDir();

async function fixture() {
  const userRoot = await mkdtemp(join(tmpdir(), "robogodot-contract-"));
  const sessionRoot = join(userRoot, ".mcp", SESSION);
  await mkdir(sessionRoot, { recursive: true });
  const fingerprint = await computeAddonFingerprint(ADDON_DIR);
  const launcherPath = resolve("../addons/godot_control_mcp/runtime/runtime_launcher.gd");
  const bridgePath = resolve("../addons/godot_control_mcp/runtime/bridge_manifest.gd");
  const response = {
    userRoot,
    sessionRoot,
    manifestVersion: RUNTIME_MANIFEST_VERSION,
    launcherPath,
    bridgePath,
    scene: SCENE,
    addonFingerprint: fingerprint,
    capabilities: [...RUNTIME_CAPABILITIES],
  };
  const bridge = { call: vi.fn().mockResolvedValue(response) };
  roots.push(userRoot);
  return { userRoot, sessionRoot, response, bridge, fingerprint };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

describe("runtime v2 contract", () => {
  it("defines v2 manifest and protocol constants", () => {
    expect(RUNTIME_MANIFEST_VERSION).toBe(2);
    expect(RUNTIME_PROTOCOL_VERSION).toBe(2);
  });

  it("defines non-empty deterministic capabilities", () => {
    expect(RUNTIME_CAPABILITIES.every(value => typeof value === "string" && value.length > 0)).toBe(true);
    expect(RUNTIME_CAPABILITIES).toEqual(["scene_tree", "get_node", "input", "input_observe", "wait_physics", "screenshot", "snapshot", "physics_probe", "viewports"]);
  });

  it("defines non-empty exhaustive bridge error codes", () => {
    expect(BRIDGE_ERROR_CODES.every(value => typeof value === "string" && value.length > 0)).toBe(true);
    expect(BRIDGE_ERROR_CODES).toEqual([
      "invalid_request", "unsupported_method", "invalid_params", "node_not_found",
      "capability_unavailable", "deadline_exceeded", "render_unavailable", "internal_error",
    ]);
  });

  it("computes the deterministic addon fingerprint", async () => {
    const fingerprint = await computeAddonFingerprint(ADDON_DIR);
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(fingerprint).toBe("8b4d32e190a9f8b13d0cf315fe58402e12425f8f2c8324ced198e61bdf40d3ef");
  });

  it("rejects v1 when validating the v2 protocol contract", () => {
    expect(() => validateV2ProtocolVersion(1)).toThrow(/protocol/i);
    expect(() => validateV2ProtocolVersion(2)).not.toThrow();
  });

  it("validates an authenticated runtime health response", () => {
    const health = {
      manifestVersion: 2,
      protocolVersion: 2,
      addonFingerprint: "8b4d32e190a9f8b13d0cf315fe58402e12425f8f2c8324ced198e61bdf40d3ef",
      engine: { major: 4, minor: 5, patch: 0, status: "stable" },
      capabilities: { scene_tree: true, get_node: true, input: true, input_observe: true, wait_physics: true, screenshot: true, snapshot: true, physics_probe: true, viewports: true },
      physicsFrame: 11,
      renderFrame: 12,
    };
    expect(validateHealthResponse(health)).toEqual(health);
    expect(() => validateHealthResponse({ ...health, addonFingerprint: "f".repeat(64) })).toThrow(/fingerprint/i);
    expect(() => validateHealthResponse({ ...health, capabilities: undefined })).toThrow(/capabilities/i);
  });

  it("publishes addon fingerprint and capabilities in a v2 config", async () => {
    const f = await fixture();
    const config = await new RuntimeBootstrap(f.bridge).prepare({
      sessionId: SESSION, token: TOKEN, protocolVersion: 2, preferredPort: 9301, scene: SCENE,
    });
    expect(config).toMatchObject({ manifestVersion: 2, addonFingerprint: f.fingerprint, capabilities: RUNTIME_CAPABILITIES });
    expect(config.configPath).toMatch(/bridge-config-v2\.json$/);
    expect(JSON.parse(await readFile(config.configPath, "utf8"))).toEqual({
      version: 2,
      sessionId: SESSION,
      token: TOKEN,
      protocolVersion: 2,
      preferredPort: 9301,
      scene: SCENE,
      launcherResource: config.launcherResource,
      bridgeResource: config.bridgeResource,
      addonFingerprint: f.fingerprint,
      capabilities: [...RUNTIME_CAPABILITIES],
    });
  });

  it("rejects tampered v2 response payloads before normalization", () => {
    const responseNonce = "a".repeat(64);
    const result = { status: "ok", data: { accepted: true } };
    const response = {
      type: "response", version: 2, sessionId: SESSION, id: 1, responseNonce, result,
      responseProof: computeResponseProof(TOKEN, SESSION, 1, responseNonce, JSON.stringify(result)),
    };
    expect(verifyV2ResponseEnvelope(response, { token: TOKEN, sessionId: SESSION })).toEqual({ result: result.data });
    expect(() => verifyV2ResponseEnvelope({ ...response, result: { ...result, data: { accepted: false } } }, { token: TOKEN, sessionId: SESSION })).toThrow(/proof|auth/i);
  });

  it("rejects a v2 response proof generated with the wrong token", () => {
    const responseNonce = "b".repeat(64);
    const result = { status: "ok", data: { accepted: true } };
    const response = {
      type: "response", version: 2, sessionId: SESSION, id: 2, responseNonce, result,
      responseProof: computeResponseProof("w".repeat(64), SESSION, 2, responseNonce, JSON.stringify(result)),
    };
    expect(() => verifyV2ResponseEnvelope(response, { token: TOKEN, sessionId: SESSION })).toThrow(/proof|auth/i);
  });
});
