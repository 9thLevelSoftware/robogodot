import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, rmdir, stat } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { copyRuntimeProject, type RuntimeSourceCopyIdentity, type RuntimeSourceCopyRequest } from "./source-copy.js";

export interface RuntimeSourceMap {
  readonly originalRoot: string;
  readonly stagedRoot: string;
  toStaged(path: string): string;
  toOriginal(path: string): string;
}

export interface RuntimeProjectStage {
  readonly parentRoot: string;
  readonly projectRoot: string;
  readonly sourceMap: RuntimeSourceMap;
  createChildDirectory(name: string): Promise<string>;
  removeChildDirectory(path: string): Promise<void>;
  close(): Promise<void>;
}

interface Identity { readonly dev: number; readonly ino: number }
interface OwnedChild { readonly originalPath: string; readonly identity: Identity; currentPath: string }

export interface RuntimeProjectStageOptions {
  readonly platform?: NodeJS.Platform;
  readonly copy?: (request: RuntimeSourceCopyRequest) => Promise<void>;
}

export interface RuntimePartialStageCleanup {
  readonly currentPath: string;
  close(): Promise<void>;
}

export class RuntimeProjectStageCreationError extends AggregateError {
  readonly code = "runtime_project_stage_creation_failed" as const;
  readonly partialCleanup: RuntimePartialStageCleanup;

  constructor(primary: unknown, cleanup: unknown, partialCleanup: RuntimePartialStageCleanup) {
    super([primary, cleanup], "Runtime project staging failed and its private partial stage could not be cleaned safely.");
    this.name = "RuntimeProjectStageCreationError";
    this.partialCleanup = partialCleanup;
  }
}

const STAGE_PREFIX = ".robogodot-runtime-";
const CHILD_NAME = /^[A-Za-z0-9._-]{1,96}$/;

export async function createRuntimeProjectStage(sourceRoot: string, options: RuntimeProjectStageOptions = {}): Promise<RuntimeProjectStage> {
  if ((options.platform ?? process.platform) !== "darwin") throw new Error("Runtime project staging is only available for the macOS sandbox policy.");
  const originalRoot = await canonicalSourceRoot(sourceRoot);
  const temporaryRoot = await canonicalDirectory(tmpdir(), "Temporary root");
  const parentRoot = await realpath(await mkdtemp(join(temporaryRoot, STAGE_PREFIX)));
  const parentStat = await lstat(parentRoot);
  assertDirectory(parentRoot, parentStat, "Private runtime staging parent");
  let projectRoot: string | undefined;
  try {
    projectRoot = join(parentRoot, "project");
    await mkdir(projectRoot, { mode: 0o700 });
    const [sourceRootStat, sourceProjectStat, stageParentStat, stageProjectStat] = await Promise.all([
      stat(originalRoot, { bigint: true }),
      stat(join(originalRoot, "project.godot"), { bigint: true }),
      stat(parentRoot, { bigint: true }),
      stat(projectRoot, { bigint: true }),
    ]);
    const copy = options.copy ?? ((request: RuntimeSourceCopyRequest) => copyRuntimeProject(request));
    await copy({
      sourceRoot: originalRoot,
      stageProjectRoot: projectRoot,
      sourceRootIdentity: identityFromStat(sourceRootStat),
      sourceProjectIdentity: identityFromStat(sourceProjectStat),
      stageParentIdentity: identityFromStat(stageParentStat),
      stageProjectIdentity: identityFromStat(stageProjectStat),
    });
    await assertCanonicalTree(projectRoot, projectRoot);
    const projectStat = await lstat(projectRoot);
    assertDirectory(projectRoot, projectStat, "Staged project root");
    const map = makeSourceMap(originalRoot, await realpath(projectRoot));
    const children = new Map<string, OwnedChild>();
    const retiredPaths = new Set<string>();
    let projectCurrentPath: string | undefined = projectRoot;
    let closed = false;
    let closing: Promise<void> | undefined;
    const verifyParent = async () => {
      const current = await lstat(parentRoot);
      assertDirectory(parentRoot, current, "Private runtime staging parent");
      if (current.dev !== parentStat.dev || current.ino !== parentStat.ino || await realpath(parentRoot) !== parentRoot) throw new Error("Runtime staging parent identity changed; cleanup denied.");
    };
    const createChildDirectory = async (name: string): Promise<string> => {
      if (closed || !CHILD_NAME.test(name) || name === "." || name === "..") throw new Error("Invalid runtime isolation child directory name.");
      await verifyParent();
      const childPath = join(parentRoot, name);
      if (retiredPaths.has(childPath)) throw new Error("Runtime isolation child directory name has been retired.");
      if (relative(parentRoot, childPath) !== name) throw new Error("Runtime isolation child escaped its private parent.");
      await mkdir(childPath, { mode: 0o700 });
      const childStat = await lstat(childPath);
      assertDirectory(childPath, childStat, "Runtime isolation child directory");
      if (await realpath(childPath) !== childPath) throw new Error("Runtime isolation child directory is not canonical.");
      children.set(childPath, { originalPath: childPath, identity: { dev: childStat.dev, ino: childStat.ino }, currentPath: childPath });
      return childPath;
    };
    const removeChildDirectory = async (path: string): Promise<void> => {
      if (retiredPaths.has(path)) return;
      const owner = children.get(path);
      if (!owner) throw new Error("Runtime isolation child cleanup ownership is unavailable.");
      await verifyParent();
      if (owner.currentPath === owner.originalPath) {
        const current = await lstat(owner.currentPath);
        if (!sameIdentity(current, owner.identity) || !current.isDirectory() || current.isSymbolicLink() || await realpath(owner.currentPath) !== owner.currentPath) throw new Error("Runtime isolation child identity changed; cleanup denied.");
        const quarantine = join(parentRoot, `${basename(owner.originalPath)}.quarantine-${randomBytes(12).toString("hex")}`);
        await rename(owner.currentPath, quarantine);
        owner.currentPath = quarantine;
      }
      const moved = await lstat(owner.currentPath);
      if (!moved.isDirectory() || moved.isSymbolicLink() || !sameIdentity(moved, owner.identity) || await realpath(owner.currentPath) !== owner.currentPath) throw new Error("Runtime isolation child identity changed during cleanup.");
      await assertCanonicalTree(owner.currentPath, parentRoot);
      await rm(owner.currentPath, { recursive: true, force: false });
      children.delete(path);
      retiredPaths.add(path);
    };
    const close = async (): Promise<void> => {
      if (closed) return;
      if (closing) return closing;
      closing = (async () => {
        await verifyParent();
        if (children.size !== 0) throw new Error("Runtime project staging children must be closed before the project stage.");
        if (projectCurrentPath) {
          const current = await lstat(projectCurrentPath);
          if (!current.isDirectory() || current.isSymbolicLink() || !sameIdentity(current, projectStat) || await realpath(projectCurrentPath) !== projectCurrentPath) throw new Error("Staged project identity changed; cleanup denied.");
          if (projectCurrentPath === projectRoot) {
            const quarantine = join(parentRoot, `.project-quarantine-${randomBytes(12).toString("hex")}`);
            await rename(projectCurrentPath, quarantine);
            projectCurrentPath = quarantine;
          }
          const moved = await lstat(projectCurrentPath);
          if (!moved.isDirectory() || moved.isSymbolicLink() || !sameIdentity(moved, projectStat) || await realpath(projectCurrentPath) !== projectCurrentPath) throw new Error("Staged project identity changed during cleanup.");
          await assertCanonicalTree(projectCurrentPath, parentRoot);
          await rm(projectCurrentPath, { recursive: true, force: false });
          projectCurrentPath = undefined;
        }
        await verifyParent();
        if ((await readdir(parentRoot)).length !== 0) throw new Error("Private runtime staging parent is not empty; cleanup remains owned for retry.");
        await rmdir(parentRoot);
        closed = true;
      })();
      try { await closing; } finally { closing = undefined; }
    };
    return { parentRoot, projectRoot: map.stagedRoot, sourceMap: map, createChildDirectory, removeChildDirectory, close };
  } catch (error) {
    const partialCleanup = createPartialStageCleanup(parentRoot, parentStat);
    try {
      await partialCleanup.close();
    } catch (cleanupError) {
      throw new RuntimeProjectStageCreationError(error, cleanupError, partialCleanup);
    }
    throw error;
  }
}

function createPartialStageCleanup(parentRoot: string, parentIdentity: Identity): RuntimePartialStageCleanup {
  let currentPath = parentRoot;
  let closed = false;
  let closing: Promise<void> | undefined;
  const close = async (): Promise<void> => {
    if (closed) return;
    if (closing) return closing;
    const work = (async () => {
      const current = await lstat(currentPath);
      assertDirectory(currentPath, current, "Private runtime staging parent");
      if (!sameIdentity(current, parentIdentity) || await realpath(currentPath) !== currentPath) throw new Error("Runtime partial-stage parent identity changed; cleanup denied.");
      if (currentPath === parentRoot) {
        const quarantine = join(dirname(parentRoot), `${basename(parentRoot)}.partial-quarantine-${randomBytes(12).toString("hex")}`);
        await rename(parentRoot, quarantine);
        currentPath = quarantine;
      }
      const moved = await lstat(currentPath);
      if (!moved.isDirectory() || moved.isSymbolicLink() || !sameIdentity(moved, parentIdentity) || await realpath(currentPath) !== currentPath) throw new Error("Runtime partial-stage quarantine identity changed; cleanup denied.");
      await assertCanonicalTree(currentPath, currentPath);
      await rm(currentPath, { recursive: true, force: false });
      closed = true;
    })();
    closing = work;
    try { await work; } finally { if (closing === work) closing = undefined; }
  };
  return { get currentPath() { return currentPath; }, close };
}

async function canonicalSourceRoot(sourceRoot: string): Promise<string> {
  if (!isAbsolute(sourceRoot) || /[\u0000-\u001f\u007f]/.test(sourceRoot)) throw new Error("Runtime source project root must be an absolute path without controls.");
  const entry = await lstat(sourceRoot);
  assertDirectory(sourceRoot, entry, "Runtime source project root");
  const canonical = await realpath(sourceRoot);
  const marker = await lstat(join(canonical, "project.godot"));
  if (!marker.isFile() || marker.isSymbolicLink() || await realpath(join(canonical, "project.godot")) !== join(canonical, "project.godot")) throw new Error("Runtime source project must contain a canonical project.godot file.");
  return canonical;
}

async function canonicalDirectory(path: string, label: string): Promise<string> {
  const entry = await lstat(path);
  assertDirectory(path, entry, label);
  const canonical = await realpath(path);
  return canonical;
}

async function assertCanonicalTree(root: string, approvedRoot: string): Promise<void> {
  const inspect = async (path: string): Promise<void> => {
    const entry = await lstat(path);
    if (entry.isSymbolicLink()) throw new Error(`Runtime isolation tree contains a symlink at ${path}.`);
    const canonical = await realpath(path);
    if (canonical !== path && !isContainedOrEqual(approvedRoot, canonical)) throw new Error(`Runtime isolation tree escaped its approved root at ${path}.`);
    if (entry.isDirectory()) for (const name of await readdir(path)) await inspect(join(path, name));
  };
  await inspect(root);
}

function makeSourceMap(originalRoot: string, stagedRoot: string): RuntimeSourceMap {
  const mapPath = (input: string, from: string, to: string, label: string) => {
    if (!isAbsolute(input) || /[\u0000-\u001f\u007f]/.test(input)) throw new Error(`Runtime ${label} path must be absolute and free of controls.`);
    const candidate = resolve(input);
    const child = relative(from, candidate);
    if (child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) throw new Error(`Runtime ${label} path escaped its project root.`);
    return child === "" ? to : join(to, child);
  };
  return Object.freeze({ originalRoot, stagedRoot, toStaged: (path: string) => mapPath(path, originalRoot, stagedRoot, "source"), toOriginal: (path: string) => mapPath(path, stagedRoot, originalRoot, "staged source") });
}

function isContained(parent: string, child: string): boolean { return isContainedOrEqual(parent, child); }
function isContainedOrEqual(parent: string, child: string): boolean { const value = relative(parent, child); return value === "" || (value !== ".." && !value.startsWith(`..${sep}`) && !isAbsolute(value)); }
function assertDirectory(path: string, entry: Awaited<ReturnType<typeof lstat>>, label: string): void { if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error(`${label} must be a regular canonical directory: ${path}`); }
function sameIdentity(entry: Awaited<ReturnType<typeof lstat>>, identity: Identity): boolean { return entry.dev === identity.dev && entry.ino === identity.ino; }
function identityFromStat(entry: { readonly dev: bigint; readonly ino: bigint }): RuntimeSourceCopyIdentity { return { dev: entry.dev, ino: entry.ino }; }
