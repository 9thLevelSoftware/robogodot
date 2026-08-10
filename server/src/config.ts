import fs from "node:fs";
import path from "node:path";

export type SafetyMode = "full" | "read_only" | "confirm_destructive";

export interface ResolvedConfig {
  token: string;
  godotPath?: string;
  projectPath?: string;
  editorHost: "127.0.0.1";
  editorPort: number;
  runtimePort: number;
  lspPort: number;
  dapPort: number;
  mode: SafetyMode;
  debug: boolean;
  lspAutoStart: boolean;
  exportRoots: string[];
  assetProviderEnabled: boolean;
}

export interface ResolveConfigProbes {
  pathValue?: string;
  isFile?: (candidate: string) => boolean;
  isExecutable?: (candidate: string) => boolean;
}

const WINDOWS_EXECUTABLES = [
  "godot4_console.exe",
  "godot4.exe",
  "godot_console.exe",
  "godot.exe",
];

const UNIX_EXECUTABLES = ["godot4", "godot"];

export const SUPPORTED_GODOT_MINOR = [6, 7] as const;

function readPort(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535`);
  }
  return value;
}

function readMode(raw: string | undefined): SafetyMode {
  if (raw === undefined) return "full";
  if (raw === "full" || raw === "read_only" || raw === "confirm_destructive") return raw;
  throw new Error("GODOT_MCP_MODE must be full, read_only, or confirm_destructive");
}

function readLspAutoStart(raw: string | undefined): boolean {
  if (raw === undefined || raw === "false" || raw === "0") return false;
  if (raw === "true" || raw === "1") return true;
  throw new Error("GODOT_MCP_LSP_AUTO_START must be true, false, 1, or 0");
}

function readBoolFlag(raw: string | undefined, name: string): boolean {
  if (raw === undefined || raw === "false" || raw === "0") return false;
  if (raw === "true" || raw === "1") return true;
  throw new Error(`${name} must be true, false, 1, or 0`);
}

function readExportRoots(raw: string | undefined, platform: NodeJS.Platform): string[] {
  if (raw === undefined || raw.trim() === "") return [];
  const delimiter = platform === "win32" ? ";" : ":";
  return raw.split(delimiter).map((part) => part.trim()).filter(Boolean);
}

function findProject(cwd: string, isFile: (candidate: string) => boolean, pathApi: typeof path.win32): string | undefined {
  let current = pathApi.resolve(cwd);
  while (true) {
    if (isFile(pathApi.join(current, "project.godot"))) return current;
    const parent = pathApi.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function findGodot(platform: NodeJS.Platform, pathValue: string, isExecutable: (candidate: string) => boolean, pathApi: typeof path.win32): string | undefined {
  const names = platform === "win32" ? WINDOWS_EXECUTABLES : UNIX_EXECUTABLES;
  const delimiter = platform === "win32" ? ";" : ":";
  for (const directory of pathValue.split(delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = pathApi.normalize(pathApi.join(directory, name));
      if (isExecutable(candidate)) return candidate;
    }
  }
  return undefined;
}

export function resolveConfig(
  env: NodeJS.ProcessEnv,
  cwd: string,
  platform: NodeJS.Platform,
  pathValue: string | ResolveConfigProbes = env.PATH ?? "",
): ResolvedConfig {
  const token = env.GODOT_MCP_TOKEN;
  const tokenBytes = token === undefined ? 0 : Buffer.byteLength(token, "utf8");
  if (token === undefined || tokenBytes < 32 || tokenBytes > 256) {
    throw new Error("GODOT_MCP_TOKEN must contain between 32 and 256 UTF-8 bytes");
  }
  const probes = typeof pathValue === "string" ? { pathValue } : pathValue;
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const isFile = probes.isFile ?? ((candidate: string) => fs.statSync(candidate, { throwIfNoEntry: false })?.isFile() === true);
  const isExecutable = probes.isExecutable ?? isFile;
  const discoveredGodot = env.GODOT_PATH === undefined
    ? findGodot(platform, probes.pathValue ?? env.PATH ?? "", isExecutable, pathApi)
    : undefined;
  const discoveredProject = env.GODOT_PROJECT_PATH === undefined ? findProject(cwd, isFile, pathApi) : undefined;
  const editorPort = readPort(env, "GODOT_MCP_PORT", 9200);
  const config: ResolvedConfig = {
    token,
    editorHost: "127.0.0.1",
    editorPort,
    runtimePort: readPort(env, "GODOT_RUNTIME_PORT", editorPort + 1),
    lspPort: readPort(env, "GODOT_LSP_PORT", 6005),
    dapPort: readPort(env, "GODOT_DAP_PORT", 6006),
    mode: readMode(env.GODOT_MCP_MODE),
    debug: env.DEBUG === "true" || env.DEBUG === "1",
    lspAutoStart: readLspAutoStart(env.GODOT_MCP_LSP_AUTO_START),
    exportRoots: readExportRoots(env.GODOT_MCP_EXPORT_ROOTS, platform),
    assetProviderEnabled: readBoolFlag(env.GODOT_MCP_ASSET_PROVIDER, "GODOT_MCP_ASSET_PROVIDER"),
  };
  const godotPath = env.GODOT_PATH ?? discoveredGodot;
  const projectPath = env.GODOT_PROJECT_PATH ?? discoveredProject;
  if (godotPath !== undefined) config.godotPath = godotPath;
  if (projectPath !== undefined) config.projectPath = projectPath;
  return config;
}
