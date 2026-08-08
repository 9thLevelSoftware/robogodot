import { access, constants, lstat, realpath, stat } from "node:fs/promises";
import { execFile as nodeExecFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, isAbsolute, join } from "node:path";

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BUFFER_BYTES = 32 * 1024;
const DEFAULT_HELPER_PATH = fileURLToPath(new URL("../../assets/runtime-source-copy", import.meta.url));

export interface RuntimeSourceCopyIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

export interface RuntimeSourceCopyRequest {
  readonly sourceRoot: string;
  readonly stageProjectRoot: string;
  readonly sourceRootIdentity: RuntimeSourceCopyIdentity;
  readonly sourceProjectIdentity: RuntimeSourceCopyIdentity;
  readonly stageParentIdentity: RuntimeSourceCopyIdentity;
  readonly stageProjectIdentity: RuntimeSourceCopyIdentity;
}

export interface RuntimeSourceCopyExecOptions {
  readonly shell: false;
  readonly timeout: number;
  readonly maxBuffer: number;
  readonly windowsHide: true;
}

export type RuntimeSourceCopyExecFile = (
  file: string,
  args: readonly string[],
  options: RuntimeSourceCopyExecOptions,
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export interface RuntimeSourceCopyDependencies {
  readonly platform?: NodeJS.Platform;
  readonly helperPath?: string;
  readonly execFile?: RuntimeSourceCopyExecFile;
  readonly timeoutMs?: number;
  readonly maxBufferBytes?: number;
}

export class RuntimeSourceStageError extends Error {
  readonly code = "runtime_source_stage_failed" as const;

  constructor() {
    super("Runtime source staging failed.");
    this.name = "RuntimeSourceStageError";
  }
}

export async function copyRuntimeProject(
  request: RuntimeSourceCopyRequest,
  dependencies: RuntimeSourceCopyDependencies = {},
): Promise<void> {
  try {
    if ((dependencies.platform ?? process.platform) !== "darwin") throw new Error("platform");
    await validateRequest(request);
    const helper = await validateHelper(dependencies.helperPath ?? DEFAULT_HELPER_PATH);
    const args = [
      request.sourceRoot,
      request.stageProjectRoot,
      request.sourceRootIdentity.dev.toString(10),
      request.sourceRootIdentity.ino.toString(10),
      request.sourceProjectIdentity.dev.toString(10),
      request.sourceProjectIdentity.ino.toString(10),
      request.stageParentIdentity.dev.toString(10),
      request.stageParentIdentity.ino.toString(10),
      request.stageProjectIdentity.dev.toString(10),
      request.stageProjectIdentity.ino.toString(10),
    ];
    const execFile = dependencies.execFile ?? executeFile;
    await execFile(helper, args, {
      shell: false,
      timeout: clampTimeout(dependencies.timeoutMs),
      maxBuffer: clampBuffer(dependencies.maxBufferBytes),
      windowsHide: true,
    });
  } catch {
    throw new RuntimeSourceStageError();
  }
}

async function validateRequest(request: RuntimeSourceCopyRequest): Promise<void> {
  assertIdentity(request.sourceRootIdentity);
  assertIdentity(request.sourceProjectIdentity);
  assertIdentity(request.stageParentIdentity);
  assertIdentity(request.stageProjectIdentity);
  assertPath(request.sourceRoot);
  assertPath(request.stageProjectRoot);
  if (dirname(request.stageProjectRoot) === request.stageProjectRoot) throw new Error("stage parent");

  await validateCanonicalDirectory(request.sourceRoot, request.sourceRootIdentity);
  await validateCanonicalRegular(join(request.sourceRoot, "project.godot"), request.sourceProjectIdentity);
  await validateCanonicalDirectory(dirname(request.stageProjectRoot), request.stageParentIdentity);
  await validateCanonicalDirectory(request.stageProjectRoot, request.stageProjectIdentity);
}

async function validateCanonicalDirectory(path: string, expected: RuntimeSourceCopyIdentity): Promise<void> {
  const entry = await lstat(path);
  if (entry.isSymbolicLink() || !entry.isDirectory() || await realpath(path) !== path) throw new Error("directory");
  const current = await stat(path, { bigint: true });
  if (!sameIdentity(current, expected)) throw new Error("directory identity");
}

async function validateCanonicalRegular(path: string, expected: RuntimeSourceCopyIdentity): Promise<void> {
  const entry = await lstat(path);
  if (entry.isSymbolicLink() || !entry.isFile() || await realpath(path) !== path) throw new Error("regular file");
  const current = await stat(path, { bigint: true });
  if (!sameIdentity(current, expected)) throw new Error("regular file identity");
}

async function validateHelper(path: string): Promise<string> {
  assertPath(path);
  const entry = await lstat(path);
  if (entry.isSymbolicLink() || !entry.isFile() || (entry.mode & 0o111) === 0) throw new Error("helper");
  if (await realpath(path) !== path) throw new Error("helper canonicality");
  await access(path, constants.X_OK);
  return path;
}

function assertPath(path: string): void {
  if (typeof path !== "string" || !isAbsolute(path) || CONTROL_CHARACTERS.test(path)) throw new Error("path");
}

function assertIdentity(identity: RuntimeSourceCopyIdentity): void {
  if (typeof identity?.dev !== "bigint" || typeof identity.ino !== "bigint" || identity.dev < 0n || identity.ino < 0n) throw new Error("identity");
}

function sameIdentity(actual: { readonly dev: bigint; readonly ino: bigint }, expected: RuntimeSourceCopyIdentity): boolean {
  return actual.dev === expected.dev && actual.ino === expected.ino;
}

function clampTimeout(value: number | undefined): number {
  return Number.isFinite(value) && value !== undefined ? Math.max(1, Math.min(DEFAULT_TIMEOUT_MS, Math.trunc(value))) : DEFAULT_TIMEOUT_MS;
}

function clampBuffer(value: number | undefined): number {
  return Number.isFinite(value) && value !== undefined ? Math.max(1024, Math.min(DEFAULT_MAX_BUFFER_BYTES, Math.trunc(value))) : DEFAULT_MAX_BUFFER_BYTES;
}

const executeFile: RuntimeSourceCopyExecFile = (file, args, options) => new Promise((resolve, reject) => {
  nodeExecFile(file, [...args], options, (error, stdout, stderr) => {
    if (error) {
      reject(error);
      return;
    }
    resolve({ stdout, stderr });
  });
});
