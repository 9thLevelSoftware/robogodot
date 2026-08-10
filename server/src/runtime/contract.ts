import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const RUNTIME_MANIFEST_VERSION = 2 as const;
export const RUNTIME_PROTOCOL_VERSION = 2 as const;

// Keep this order stable: it is part of the inspectable wire contract.
export const RUNTIME_CAPABILITIES = [
  "scene_tree", "get_node", "input", "input_observe", "wait_physics", "screenshot", "snapshot", "physics_probe", "viewports",
] as const;

export type RuntimeCapability = typeof RUNTIME_CAPABILITIES[number];

export const BRIDGE_ERROR_CODES = [
  "invalid_request", "unsupported_method", "invalid_params",
  "node_not_found", "capability_unavailable", "deadline_exceeded",
  "render_unavailable", "internal_error",
] as const;

export type BridgeErrorCode = typeof BRIDGE_ERROR_CODES[number];

/**
 * The contract file is metadata, not executable bridge implementation. It is
 * deliberately excluded from the package fingerprint to avoid a self-hash:
 * the hardcoded fingerprint in runtime_contract.gd cannot hash its own bytes.
 */
export const RUNTIME_FINGERPRINT_FILES = [
  "bridge_manifest.gd",
  "input_bridge.gd",
  "runtime_bridge.gd",
  "runtime_launcher.gd",
  "physics_probe_bridge.gd",
  "scene_bridge.gd",
  "screenshot_bridge.gd",
  "snapshot_bridge.gd",
  "viewport_bridge.gd",
] as const;

// Updated whenever the canonical runtime addon source changes.
export const RUNTIME_ADDON_FINGERPRINT = "8b4d32e190a9f8b13d0cf315fe58402e12425f8f2c8324ced198e61bdf40d3ef" as const;

export const RESPONSE_PROOF_LABEL = "robogodot-response-v2" as const;
export const REQUEST_PROOF_LABEL_V1 = "robogodot-request-v1" as const;
export const REQUEST_PROOF_LABEL_V2 = "robogodot-request-v2" as const;

export interface RuntimeResponseResult {
  readonly status: "ok";
  readonly data: unknown;
}

export interface RuntimeResponseError {
  readonly code: BridgeErrorCode;
  readonly retryable: boolean;
}

export interface VerifiedV2Response {
  readonly result?: unknown;
  readonly error?: RuntimeResponseError;
}

export interface RuntimeHealthResponse {
  readonly manifestVersion: 2;
  readonly protocolVersion: 2;
  readonly addonFingerprint: string;
  readonly engine: { major: number; minor: number; patch: number; status: string };
  readonly capabilities: Record<RuntimeCapability, true>;
  readonly physicsFrame: number;
  readonly renderFrame: number;
}

export function getRuntimeAddonDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../../addons/godot_control_mcp/runtime");
}

export async function computeAddonFingerprint(addonDir: string): Promise<string> {
  const files = (await readdir(addonDir))
    .filter(file => file.endsWith(".gd") && file !== "runtime_contract.gd")
    .sort();
  const hash = createHash("sha256");
  for (const file of files) {
    const content = await readFile(join(addonDir, file));
    hash.update(file);
    hash.update(content);
  }
  return hash.digest("hex");
}

export function validateV2ProtocolVersion(value: unknown): asserts value is 2 {
  if (value !== RUNTIME_PROTOCOL_VERSION) throw new Error("Unsupported runtime v2 protocol version.");
}

export function validateRuntimeCapabilities(value: unknown): asserts value is readonly RuntimeCapability[] {
  if (!Array.isArray(value) || value.length !== RUNTIME_CAPABILITIES.length || value.some(capability => typeof capability !== "string") || value.some((capability, index) => capability !== RUNTIME_CAPABILITIES[index])) {
    throw new Error("Runtime capabilities do not match the v2 contract.");
  }
}

export function validateHealthResponse(value: unknown): RuntimeHealthResponse {
  const root = healthRecord(value, "response");
  if (healthOwn(root, "manifestVersion") !== RUNTIME_MANIFEST_VERSION) throw new Error("Runtime health manifest version mismatch.");
  if (healthOwn(root, "protocolVersion") !== RUNTIME_PROTOCOL_VERSION) throw new Error("Runtime health protocol version mismatch.");
  const addonFingerprint = healthOwn(root, "addonFingerprint");
  if (addonFingerprint !== RUNTIME_ADDON_FINGERPRINT) throw new Error("Runtime health addon fingerprint mismatch.");

  const engine = healthRecord(healthOwn(root, "engine"), "engine");
  const major = healthInteger(engine, "major");
  const minor = healthInteger(engine, "minor");
  const patch = healthInteger(engine, "patch");
  const status = healthOwn(engine, "status");
  if (typeof status !== "string" || status.length === 0 || status.length > 128) throw new Error("Runtime health engine status is invalid.");

  const rawCapabilities = healthOwn(root, "capabilities");
  const capabilities: Record<RuntimeCapability, true> = Object.create(null) as Record<RuntimeCapability, true>;
  if (Array.isArray(rawCapabilities)) {
    validateRuntimeCapabilities(rawCapabilities);
    for (const capability of RUNTIME_CAPABILITIES) capabilities[capability] = true;
  } else {
    const map = healthRecord(rawCapabilities, "capabilities");
    const keys = Object.keys(map);
    if (keys.length !== RUNTIME_CAPABILITIES.length || keys.some(key => !(RUNTIME_CAPABILITIES as readonly string[]).includes(key))) throw new Error("Runtime health capabilities do not match the v2 contract.");
    for (const capability of RUNTIME_CAPABILITIES) {
      if (healthOwn(map, capability) !== true) throw new Error("Runtime health capabilities do not match the v2 contract.");
      capabilities[capability] = true;
    }
  }

  const physicsFrame = healthFrame(root, "physicsFrame");
  const renderFrame = healthFrame(root, "renderFrame");
  return Object.freeze({
    manifestVersion: RUNTIME_MANIFEST_VERSION,
    protocolVersion: RUNTIME_PROTOCOL_VERSION,
    addonFingerprint,
    engine: Object.freeze({ major, minor, patch, status }),
    capabilities: Object.freeze(capabilities),
    physicsFrame,
    renderFrame,
  });
}

function healthRecord(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Runtime health ${field} is invalid.`);
  return value as Record<string, unknown>;
}
function healthOwn(value: Record<string, unknown>, field: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, field);
  if (!descriptor || !("value" in descriptor)) throw new Error(`Runtime health ${field} is missing.`);
  return descriptor.value;
}
function healthInteger(value: Record<string, unknown>, field: string): number {
  const result = healthOwn(value, field);
  if (!Number.isSafeInteger(result) || (result as number) < 0) throw new Error(`Runtime health engine ${field} is invalid.`);
  return result as number;
}
function healthFrame(value: Record<string, unknown>, field: string): number {
  const result = healthOwn(value, field);
  if (!Number.isSafeInteger(result) || (result as number) < 0) throw new Error(`Runtime health ${field} is invalid.`);
  return result as number;
}

export function computeResponseProof(token: string, sessionId: string, id: number, responseNonce: string, payloadJson: string): string {
  return createHmac("sha256", token)
    .update([RESPONSE_PROOF_LABEL, sessionId, String(RUNTIME_PROTOCOL_VERSION), String(id), responseNonce, payloadJson].join("\n"))
    .digest("hex");
}

export const responseProof = computeResponseProof;

export function verifyResponseProof(actual: unknown, expected: string): boolean {
  if (typeof actual !== "string" || !/^[a-f0-9]{64}$/.test(actual) || !/^[a-f0-9]{64}$/.test(expected)) return false;
  return timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}
