import { GodotMcpError } from "../errors.js";
import type { RuntimeHealthResponse } from "./contract.js";

export const SUPPORTED_GODOT_VERSIONS = [
  { major: 4, minor: 6, patch: 2 },
  { major: 4, minor: 7, patchRange: [0, 99] },
] as const;

const SUPPORTED_GODOT_RANGE = "4.6.2 or 4.7.0-4.7.99";

type EngineVersion = Pick<RuntimeHealthResponse["engine"], "major" | "minor" | "patch">;

export function isEngineSupported(engine: EngineVersion): boolean {
  if (![engine.major, engine.minor, engine.patch].every(Number.isSafeInteger)) return false;
  return SUPPORTED_GODOT_VERSIONS.some((supported) => {
    if (supported.major !== engine.major || supported.minor !== engine.minor) return false;
    if ("patch" in supported) return supported.patch === engine.patch;
    return engine.patch >= supported.patchRange[0] && engine.patch <= supported.patchRange[1];
  });
}

export function validateEngineCompatibility(health: Pick<RuntimeHealthResponse, "engine">): void {
  if (isEngineSupported(health.engine)) return;
  const { major, minor, patch } = health.engine;
  const version = `${major}.${minor}.${patch}`;
  throw new GodotMcpError(
    "feature_disabled",
    `Connected Godot engine ${version} is not supported by the runtime addon.`,
    `Use a supported Godot engine version: ${SUPPORTED_GODOT_RANGE}.`,
    { engine: health.engine, supported: SUPPORTED_GODOT_VERSIONS, supportedRange: SUPPORTED_GODOT_RANGE },
  );
}
