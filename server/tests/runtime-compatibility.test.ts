import { describe, expect, it } from "vitest";
import { GodotMcpError } from "../src/errors.js";
import {
  SUPPORTED_GODOT_VERSIONS,
  isEngineSupported,
  validateEngineCompatibility,
} from "../src/runtime/compatibility.js";

const engine = (major: number, minor: number, patch: number) => ({ major, minor, patch });

describe("runtime engine compatibility", () => {
  it("publishes the supported Godot version matrix", () => {
    expect(SUPPORTED_GODOT_VERSIONS).toEqual([
      { major: 4, minor: 6, patch: 2 },
      { major: 4, minor: 7, patchRange: [0, 99] },
    ]);
  });

  it.each([
    ["Godot 4.6.2", engine(4, 6, 2)],
    ["Godot 4.7.0", engine(4, 7, 0)],
    ["Godot 4.7.99", engine(4, 7, 99)],
  ])("accepts %s", (_name, version) => {
    expect(isEngineSupported(version)).toBe(true);
  });

  it.each([
    ["Godot 4.5.0", engine(4, 5, 0)],
    ["Godot 4.6.1", engine(4, 6, 1)],
    ["Godot 4.6.3", engine(4, 6, 3)],
    ["Godot 4.7.100", engine(4, 7, 100)],
    ["Godot 4.8.0", engine(4, 8, 0)],
    ["Godot 3.5.0", engine(3, 5, 0)],
  ])("rejects %s", (_name, version) => {
    expect(isEngineSupported(version)).toBe(false);
  });

  it("throws a structured feature_disabled error for an unsupported health response", () => {
    const unsupported = engine(4, 8, 0);
    let thrown: unknown;
    try {
      validateEngineCompatibility({ engine: unsupported });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(GodotMcpError);
    expect(thrown).toMatchObject({
      code: "feature_disabled",
      data: {
        engine: unsupported,
        supported: SUPPORTED_GODOT_VERSIONS,
      },
    });
    expect((thrown as GodotMcpError).message).toContain("4.8.0");
    expect((thrown as GodotMcpError).hint).toContain("4.6.2");
    expect((thrown as GodotMcpError).hint).toContain("4.7.0-4.7.99");
  });
});
