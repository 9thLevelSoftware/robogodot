import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const RUNTIME_MANIFEST_VERSION = 2 as const;
export const RUNTIME_PROTOCOL_VERSION = 2 as const;

// Keep this order stable: it is part of the inspectable wire contract.
export const RUNTIME_CAPABILITIES = [
  "scene_tree", "get_node", "input", "screenshot",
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
  "scene_bridge.gd",
  "screenshot_bridge.gd",
] as const;

// Updated whenever the canonical runtime addon source changes.
export const RUNTIME_ADDON_FINGERPRINT = "07335e783e162e6b64604c615d4b2173bb3c027ff26d75102a8667776ed280f6" as const;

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
