import { link, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { redactRuntimeError } from "../errors.js";
import {
  RUNTIME_CAPABILITIES,
  RUNTIME_MANIFEST_VERSION,
  RUNTIME_PROTOCOL_VERSION,
  RUNTIME_ADDON_FINGERPRINT,
  computeAddonFingerprint,
  getRuntimeAddonDir,
  validateRuntimeCapabilities,
  type RuntimeCapability,
} from "./contract.js";

const V1_MANIFEST_VERSION = 1;
const LAUNCHER_RESOURCE = "res://addons/godot_control_mcp/runtime/runtime_launcher.gd";
const BRIDGE_RESOURCE = "res://addons/godot_control_mcp/runtime/bridge_manifest.gd";
const SESSION_PATTERN = /^[a-f0-9]{32}$/;

export type RuntimeSocketHandshakePhase = "before_peer_auth" | "connected" | "peer_responded" | "authenticated";

/** Socket fallback is deliberately limited to an unavailable loopback endpoint before any peer response. */
export function isRuntimeSocketFallbackEligible(error: unknown, phase: RuntimeSocketHandshakePhase): boolean {
  if (phase !== "before_peer_auth") return false;
  const code = error && typeof error === "object" && typeof (error as Record<string, unknown>).code === "string" ? (error as Record<string, string>).code : undefined;
  return code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EHOSTUNREACH" || code === "ENETUNREACH" || code === "ENETDOWN" || code === "EADDRNOTAVAIL";
}

export interface RuntimePrepareOptions {
  sessionId: string;
  token: string;
  protocolVersion?: number;
  preferredPort: number;
  scene?: string;
}

export interface BridgeLaunchConfig {
  readonly sessionId: string;
  readonly userRoot: string;
  readonly sessionRoot: string;
  readonly configPath: string;
  readonly manifestVersion: number;
  readonly protocolVersion?: number;
  readonly addonFingerprint?: string;
  readonly capabilities?: readonly RuntimeCapability[];
  readonly launcherResource: typeof LAUNCHER_RESOURCE;
  readonly bridgeResource: typeof BRIDGE_RESOURCE;
  readonly args: readonly string[];
}

interface PrepareResponse {
  userRoot: string;
  sessionRoot: string;
  manifestVersion: number;
  launcherPath: string;
  bridgePath: string;
  scene: string;
  addonFingerprint?: string;
  capabilities?: readonly RuntimeCapability[];
}
interface Dependencies {
  publishConfig(path: string, contents: string): Promise<void>;
  beforeQuarantine?(approved: string, exact: string): void | Promise<void>;
  removeQuarantine?(path: string): Promise<void>;
  now?(): number;
  isProcessAlive?(pid: number, startIdentity: unknown): Promise<boolean>;
}
interface BootstrapBridge { call<T>(method: string, params?: unknown, options?: { timeoutMs?: number; maxRequestBytes?: number }): Promise<T> }

export class RuntimeBootstrap {
  private readonly publishConfig: Dependencies["publishConfig"];
  private readonly beforeQuarantine: NonNullable<Dependencies["beforeQuarantine"]>;
  private readonly removeQuarantine: NonNullable<Dependencies["removeQuarantine"]>;
  private readonly now: () => number;
  private readonly isProcessAlive: NonNullable<Dependencies["isProcessAlive"]>;
  private readonly quarantineIdentities = new Map<string, { dev: number; ino: number }>();
  constructor(private readonly bridge: BootstrapBridge, dependencies: Partial<Dependencies> = {}) {
    this.publishConfig = dependencies.publishConfig ?? publishConfigAtomic;
    this.beforeQuarantine = dependencies.beforeQuarantine ?? (() => undefined);
    this.removeQuarantine = dependencies.removeQuarantine ?? (path => rm(path, { recursive: true, force: true }));
    this.now = dependencies.now ?? (() => Date.now());
    this.isProcessAlive = dependencies.isProcessAlive ?? defaultIsProcessAlive;
  }

  async prepare(options: RuntimePrepareOptions): Promise<BridgeLaunchConfig> {
    const normalized = { ...options, protocolVersion: options.protocolVersion ?? RUNTIME_PROTOCOL_VERSION };
    validateRequest(normalized);
    try { return await this.prepareValidated(normalized); }
    catch (error) { throw redactRuntimeError(error, [options.token]); }
  }

  private async prepareValidated(options: RuntimePrepareOptions & { protocolVersion: number }): Promise<BridgeLaunchConfig> {
    const protocolVersion = options.protocolVersion;
    const expectedManifestVersion = manifestVersionForProtocol(protocolVersion);
    const raw = await this.bridge.call<unknown>("runtime.prepare", { ...options }, { timeoutMs: 15_000, maxRequestBytes: 32_768 });
    try {
      const response = parseResponse(raw, protocolVersion);
      if (response.manifestVersion !== expectedManifestVersion) throw new Error("Runtime bridge manifest version mismatch.");
      await verifyResource(response.launcherPath, join("addons", "godot_control_mcp", "runtime", "runtime_launcher.gd"), "launcher");
      await verifyResource(response.bridgePath, join("addons", "godot_control_mcp", "runtime", "bridge_manifest.gd"), "bridge manifest");
      const contract = protocolVersion === RUNTIME_PROTOCOL_VERSION ? await verifyAddonContract(response) : undefined;
      const canonical = await canonicalSession(response, options.sessionId);
      const reconciled = await this.reconcileStaleSession(canonical.userRoot, canonical.sessionRoot, options.sessionId);
      if (reconciled) await mkdir(canonical.sessionRoot, { recursive: true, mode: 0o700 });
      const configPath = join(canonical.sessionRoot, `bridge-config-v${expectedManifestVersion}.json`);
      const base = { version: expectedManifestVersion, sessionId: options.sessionId, token: options.token, protocolVersion, preferredPort: options.preferredPort, scene: response.scene, launcherResource: LAUNCHER_RESOURCE, bridgeResource: BRIDGE_RESOURCE };
      const contents = JSON.stringify(contract ? { ...base, addonFingerprint: contract.addonFingerprint, capabilities: contract.capabilities } : base);
      await this.publishConfig(configPath, contents);
      return Object.freeze({
        sessionId: options.sessionId,
        userRoot: canonical.userRoot,
        sessionRoot: canonical.sessionRoot,
        configPath,
        manifestVersion: expectedManifestVersion,
        protocolVersion,
        ...(contract ? { addonFingerprint: contract.addonFingerprint, capabilities: contract.capabilities } : {}),
        launcherResource: LAUNCHER_RESOURCE,
        bridgeResource: BRIDGE_RESOURCE,
        args: Object.freeze(["--script", LAUNCHER_RESOURCE, "--", "--mcp-runtime-config", configPath]),
      });
    } catch (error) {
      if (!(error instanceof ConfigCollisionError)) await cleanupReturnedSession(raw, options.sessionId);
      throw error;
    }
  }

  private async reconcileStaleSession(userRoot: string, sessionRoot: string, sessionId: string): Promise<boolean> {
    const approved = resolve(userRoot, ".mcp");
    const exact = resolve(approved, sessionId);
    if (resolve(sessionRoot) !== exact || !contained(approved, exact)) return false;
    const ownerNames = [".owner.json", "owner.json", "runtime-owner.json"];
    const owners: string[] = [];
    for (const name of ownerNames) {
      try { await lstat(join(exact, name)); owners.push(name); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false; }
    }
    if (owners.length !== 1) return false;
    const ownerPath = join(exact, owners[0]!);
    let ownerStat;
    try {
      ownerStat = await lstat(ownerPath);
      if (!ownerStat.isFile() || ownerStat.isSymbolicLink() || ownerStat.nlink !== 1 || await realpath(ownerPath) !== ownerPath || ownerStat.size <= 0 || ownerStat.size > 8192) return false;
      const owner = JSON.parse(await readFile(ownerPath, "utf8")) as Record<string, unknown>;
      const startIdentity = owner.startIdentity;
      if (!owner || Array.isArray(owner) || owner.sessionId !== sessionId || !Number.isSafeInteger(owner.pid) || (owner.pid as number) < 1 || !Number.isSafeInteger(owner.expiresAt) || (owner.expiresAt as number) > this.now() || !validStartIdentity(startIdentity)) return false;
      if (await this.isProcessAlive(owner.pid as number, startIdentity)) return false;
    } catch { return false; }
    try {
      await this.beforeQuarantine(approved, exact);
      const current = await lstat(ownerPath);
      if (current.dev !== ownerStat.dev || current.ino !== ownerStat.ino || current.nlink !== 1 || await realpath(ownerPath) !== ownerPath) return false;
      await quarantineAndRemove(approved, exact);
      return true;
    } catch { return false; }
  }

  async cleanup(config: BridgeLaunchConfig): Promise<void> {
    if (!SESSION_PATTERN.test(config.sessionId)) throw new Error("Invalid runtime session cleanup request.");
    const approved = resolve(config.userRoot, ".mcp");
    const exact = resolve(approved, config.sessionId);
    if (resolve(config.sessionRoot) !== exact || !contained(approved, exact)) throw new Error("Runtime cleanup containment check failed.");
    const userRoot = resolve(config.userRoot);
    const parent = await verifiedDirectory(userRoot, "Runtime cleanup user root is not canonical.");
    const privateParent = await verifiedDirectory(approved, "Runtime cleanup private parent is not canonical.");
    const quarantines = (await readdir(approved)).filter(name => name.startsWith(`${QUARANTINE_PREFIX}${config.sessionId}-`)).map(name => join(approved, name));
    let exactStat;
    try { exactStat = await lstat(exact); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (!quarantines.length) return;
      for (const quarantine of quarantines) await this.removeVerifiedQuarantine(parent, privateParent, userRoot, approved, quarantine);
      return;
    }
    if (!exactStat.isDirectory() || exactStat.isSymbolicLink() || await realpath(exact) !== exact || quarantines.length) throw new Error("Runtime cleanup denied a symbolic, non-canonical, or already quarantined session directory.");
    await this.beforeQuarantine(approved, exact);
    await assertIdentity(approved, privateParent, "Runtime cleanup private parent identity changed.");
    await assertIdentity(userRoot, parent, "Runtime cleanup user root identity changed.");
    const quarantine = join(approved, `${QUARANTINE_PREFIX}${config.sessionId}-${randomBytes(12).toString("hex")}`);
    await rename(exact, quarantine);
    const moved = await lstat(quarantine);
    if (!moved.isDirectory() || moved.isSymbolicLink() || moved.dev !== exactStat.dev || moved.ino !== exactStat.ino || await realpath(quarantine) !== quarantine) throw new Error("Runtime cleanup identity changed during quarantine.");
    this.quarantineIdentities.set(quarantine, { dev: moved.dev, ino: moved.ino });
    try { await assertSafeTree(quarantine, approved); }
    catch (error) {
      await assertIdentity(approved, privateParent, "Runtime cleanup private parent identity changed during quarantine rollback.");
      await assertIdentity(userRoot, parent, "Runtime cleanup user root identity changed during quarantine rollback.");
      await rename(quarantine, exact).catch(() => undefined);
      this.quarantineIdentities.delete(quarantine);
      throw error;
    }
    await this.removeQuarantine(quarantine);
    this.quarantineIdentities.delete(quarantine);
  }

  private async removeVerifiedQuarantine(userRootIdentity: { dev: number; ino: number }, privateParentIdentity: { dev: number; ino: number }, userRoot: string, approved: string, quarantine: string): Promise<void> {
    await assertIdentity(approved, privateParentIdentity, "Runtime cleanup private parent identity changed.");
    await assertIdentity(userRoot, userRootIdentity, "Runtime cleanup user root identity changed.");
    const expected = this.quarantineIdentities.get(quarantine);
    if (!expected) throw new Error("Runtime cleanup quarantine ownership is unavailable; retaining the artifact.");
    const stat = await lstat(quarantine);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== expected.dev || stat.ino !== expected.ino || await realpath(quarantine) !== quarantine) throw new Error("Runtime cleanup quarantine identity changed.");
    await assertSafeTree(quarantine, approved);
    await this.removeQuarantine(quarantine);
    this.quarantineIdentities.delete(quarantine);
  }
}

function validateRequest(value: RuntimePrepareOptions & { protocolVersion?: number }): void {
  if (!SESSION_PATTERN.test(value.sessionId)) throw new Error("Runtime session ID must be 32 lowercase hexadecimal bytes.");
  const tokenBytes = Buffer.byteLength(value.token, "utf8");
  if (tokenBytes < 32 || tokenBytes > 256) throw new Error("Runtime token must contain between 32 and 256 UTF-8 bytes.");
  const protocolVersion = value.protocolVersion ?? RUNTIME_PROTOCOL_VERSION;
  if (protocolVersion !== V1_MANIFEST_VERSION && protocolVersion !== RUNTIME_PROTOCOL_VERSION) throw new Error("Unsupported runtime protocol version.");
  if (!Number.isInteger(value.preferredPort) || value.preferredPort < 1 || value.preferredPort > 65_535) throw new Error("Invalid runtime bridge port.");
  if (value.scene !== undefined && (!value.scene.startsWith("res://") || value.scene.includes("\\") || value.scene.split("/").some(part => part === ".." || part === "."))) throw new Error("Invalid runtime scene resource path.");
}

function manifestVersionForProtocol(protocolVersion: number): number {
  if (protocolVersion === RUNTIME_PROTOCOL_VERSION) return RUNTIME_MANIFEST_VERSION;
  if (protocolVersion === V1_MANIFEST_VERSION) return V1_MANIFEST_VERSION;
  throw new Error("Unsupported runtime protocol version.");
}

function parseResponse(value: unknown, protocolVersion: number): PrepareResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid runtime.prepare response.");
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const expected = protocolVersion === RUNTIME_PROTOCOL_VERSION
    ? ["addonFingerprint", "bridgePath", "capabilities", "launcherPath", "manifestVersion", "scene", "sessionRoot", "userRoot"]
    : ["bridgePath", "launcherPath", "manifestVersion", "scene", "sessionRoot", "userRoot"];
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) throw new Error("Invalid runtime.prepare response fields.");
  if (typeof record.userRoot !== "string" || typeof record.sessionRoot !== "string" || typeof record.launcherPath !== "string" || typeof record.bridgePath !== "string" || typeof record.scene !== "string" || !record.scene.startsWith("res://") || !Number.isInteger(record.manifestVersion)) throw new Error("Invalid runtime.prepare response values.");
  if (![record.userRoot, record.sessionRoot, record.launcherPath, record.bridgePath].every(isAbsolute)) throw new Error("Invalid runtime.prepare response paths.");
  if (protocolVersion === RUNTIME_PROTOCOL_VERSION) {
    if (typeof record.addonFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(record.addonFingerprint)) throw new Error("Invalid runtime addon fingerprint.");
    validateRuntimeCapabilities(record.capabilities);
  }
  return record as unknown as PrepareResponse;
}

async function verifyAddonContract(response: PrepareResponse): Promise<{ addonFingerprint: string; capabilities: readonly RuntimeCapability[] }> {
  const computed = await computeAddonFingerprint(getRuntimeAddonDir());
  if (computed !== RUNTIME_ADDON_FINGERPRINT || response.addonFingerprint !== computed) throw new Error("Runtime addon fingerprint mismatch.");
  validateRuntimeCapabilities(response.capabilities);
  return { addonFingerprint: computed, capabilities: [...RUNTIME_CAPABILITIES] };
}

async function canonicalSession(response: PrepareResponse, sessionId: string): Promise<{ userRoot: string; sessionRoot: string }> {
  const sessionStat = await lstat(response.sessionRoot);
  if (!sessionStat.isDirectory() || sessionStat.isSymbolicLink()) throw new Error("Runtime session directory may not be symbolic.");
  const userRoot = await realpath(response.userRoot);
  const approvedRoot = await realpath(join(userRoot, ".mcp"));
  const sessionRoot = await realpath(response.sessionRoot);
  const exact = join(approvedRoot, sessionId);
  if (sessionRoot !== exact || !contained(approvedRoot, sessionRoot)) throw new Error("Runtime session canonical containment check failed.");
  return { userRoot, sessionRoot };
}

function validStartIdentity(value: unknown): boolean {
  if (typeof value === "string") return value.length > 0 && value.length <= 256;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.length <= 16 && keys.every(key => key.length > 0 && key.length <= 64);
}

async function defaultIsProcessAlive(pid: number, _startIdentity: unknown): Promise<boolean> {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function contained(parent: string, child: string): boolean {
  const value = relative(parent, child);
  return value !== "" && value !== ".." && !value.startsWith(`..${sep}`) && !isAbsolute(value);
}

async function verifyResource(path: string, suffix: string, label: string): Promise<void> {
  const stat = await lstat(path);
  const canonical = await realpath(path);
  if (!stat.isFile() || stat.isSymbolicLink() || canonical !== resolve(path) || !canonical.endsWith(`${sep}${suffix}`)) throw new Error(`Runtime ${label} resource path is not verified.`);
}

async function cleanupReturnedSession(value: unknown, sessionId: string): Promise<void> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const record = value as Record<string, unknown>;
  if (typeof record.userRoot !== "string" || typeof record.sessionRoot !== "string") return;
  try {
    const canonical = await canonicalSession({ userRoot: record.userRoot, sessionRoot: record.sessionRoot, manifestVersion: 0, launcherPath: "", bridgePath: "", scene: "res://cleanup.tscn" }, sessionId);
    await quarantineAndRemove(join(canonical.userRoot, ".mcp"), canonical.sessionRoot);
  } catch { /* never broaden cleanup beyond a proven exact canonical session */ }
}

class ConfigCollisionError extends Error {}

async function publishConfigAtomic(path: string, contents: string): Promise<void> {
  if (Buffer.byteLength(contents, "utf8") > 32_768) throw new Error("Runtime config exceeds its publication bound.");
  const temp = `${path}.tmp-${randomBytes(12).toString("hex")}`;
  let handle;
  try {
    handle = await open(temp, "wx", 0o600);
    await handle.writeFile(contents, "utf8");
    await handle.sync();
    try { await handle.chmod(0o600); } catch (error) { if (process.platform !== "win32") throw error; }
    await handle.close(); handle = undefined;
    try { await link(temp, path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new ConfigCollisionError("Runtime config already exists."); throw error; }
  } finally {
    if (handle) await handle.close().catch(() => {});
    await unlink(temp).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
  }
}

const QUARANTINE_PREFIX = ".mcp-runtime-quarantine-";
type DirectoryIdentity = { dev: number; ino: number };

async function verifiedDirectory(path: string, message: string): Promise<DirectoryIdentity> {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(path) !== resolve(path)) throw new Error(message);
  return { dev: stat.dev, ino: stat.ino };
}

async function assertIdentity(path: string, expected: DirectoryIdentity, message: string): Promise<void> {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== expected.dev || stat.ino !== expected.ino || await realpath(path) !== resolve(path)) throw new Error(message);
}

async function assertSafeTree(root: string, approved: string): Promise<void> {
  const inspect = async (path: string): Promise<void> => {
    const stat = await lstat(path);
    const canonical = await realpath(path);
    if (stat.isSymbolicLink() || canonical !== resolve(path) || !contained(approved, canonical)) throw new Error("Runtime cleanup denied a symbolic link or canonical escape.");
    if (stat.isDirectory()) for (const name of await readdir(path)) await inspect(join(path, name));
  };
  await inspect(root);
}

async function quarantineAndRemove(approved: string, root: string): Promise<void> {
  const userRoot = resolve(approved, "..");
  const userRootIdentity = await verifiedDirectory(userRoot, "Runtime cleanup user root is not canonical.");
  const parent = await verifiedDirectory(approved, "Runtime cleanup private parent is not canonical.");
  let stat;
  try { stat = await lstat(root); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(root) !== resolve(root)) throw new Error("Runtime cleanup denied a symbolic or non-canonical session directory.");
  await assertIdentity(approved, parent, "Runtime cleanup private parent identity changed.");
  await assertIdentity(userRoot, userRootIdentity, "Runtime cleanup user root identity changed.");
  const quarantine = join(approved, `${QUARANTINE_PREFIX}${randomBytes(12).toString("hex")}`);
  await rename(root, quarantine);
  const moved = await lstat(quarantine);
  if (!moved.isDirectory() || moved.isSymbolicLink() || moved.dev !== stat.dev || moved.ino !== stat.ino || await realpath(quarantine) !== quarantine) throw new Error("Runtime cleanup identity changed during quarantine.");
  try { await assertSafeTree(quarantine, approved); }
  catch (error) {
    await assertIdentity(approved, parent, "Runtime cleanup private parent identity changed during quarantine rollback.");
    await assertIdentity(userRoot, userRootIdentity, "Runtime cleanup user root identity changed during quarantine rollback.");
    await rename(quarantine, root).catch(() => undefined);
    throw error;
  }
  await rm(quarantine, { recursive: true, force: true });
}
