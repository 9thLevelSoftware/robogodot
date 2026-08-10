import { link, lstat, open, readFile, realpath, unlink } from "node:fs/promises";
import { Socket } from "node:net";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { join, resolve } from "node:path";
import { isRuntimeSocketFallbackEligible, type BridgeLaunchConfig } from "./bootstrap.js";
import { encodeFrame, FrameDecoder, MAX_JSON_BYTES, plainJson, verifyV2ResponseEnvelope, type RawFrame } from "./bridge-protocol.js";
import { validateRuntimeCapabilities, REQUEST_PROOF_LABEL_V1, REQUEST_PROOF_LABEL_V2 } from "./contract.js";

type Transport = "socket" | "file";
export type RuntimeBridgeOperation = "read" | "wait" | "mutating";
export interface RuntimeBridgeRequestOptions {
  readonly operation?: RuntimeBridgeOperation;
  readonly signal?: AbortSignal;
}
interface SecretConfig {
  version: number;
  sessionId: string;
  token: string;
  protocolVersion: number;
  preferredPort: number;
  addonFingerprint?: string;
  capabilities?: readonly string[];
}
interface Pending {
  method: string;
  operation: RuntimeBridgeOperation;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
  abortCleanup?: () => void;
  dispatched: boolean;
}

const OPERATION_BY_METHOD: Readonly<Record<string, RuntimeBridgeOperation>> = Object.freeze({
  "runtime.health": "read",
  "runtime.scene_tree": "read",
  "runtime.get_node": "read",
  "runtime.snapshot": "read",
  "runtime.viewports": "read",
  "runtime.physics_probe": "read",
  "runtime.wait_physics": "wait",
  "runtime.screenshot": "wait",
  "runtime.input": "mutating",
  "runtime.input_observe": "mutating",
});

export function runtimeBridgeOperation(method: string): RuntimeBridgeOperation { return OPERATION_BY_METHOD[method] ?? "read"; }

function resultLimits(method: string) {
  return method === "runtime.scene_tree" ? { maxNodes: 10_000, maxArrayLength: 1000 } : undefined;
}

const SOCKET_RETRY_WINDOW_MS = 750;
const SOCKET_RETRY_DELAY_MS = 25;

export class RuntimeBridgeRemoteError extends Error {
  readonly bridgeCode: string;
  readonly retryable: boolean;

  constructor(code: string, retryable: boolean) {
    super(`Runtime bridge remote error ${code}.`);
    this.name = "RuntimeBridgeRemoteError";
    this.bridgeCode = code;
    this.retryable = retryable;
  }
}

class SocketHandshakeError extends Error {
  constructor(message: string, readonly fallbackEligible: boolean) { super(message); this.name = "SocketHandshakeError"; }
}

function cancellationError(): Error { const error = new Error("Runtime bridge request cancelled before dispatch."); error.name = "AbortError"; return error; }
function requestDeadlineError(): Error { return new Error("Runtime bridge request deadline exceeded."); }

async function waitForQueue(work: Promise<void>, deadline: number, signal: AbortSignal | undefined, cancelSignal: AbortSignal, closeSignal: AbortSignal): Promise<void> {
  if (signal?.aborted || cancelSignal.aborted) throw cancellationError();
  if (closeSignal.aborted) throw new Error("Runtime bridge closed.");
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  let onCancel: (() => void) | undefined;
  let onClose: (() => void) | undefined;
  const cancellation = new Promise<never>((_, reject) => {
    onAbort = () => reject(cancellationError());
    onCancel = () => reject(cancellationError());
    onClose = () => reject(new Error("Runtime bridge closed."));
    signal?.addEventListener("abort", onAbort, { once: true });
    cancelSignal.addEventListener("abort", onCancel, { once: true });
    closeSignal.addEventListener("abort", onClose, { once: true });
    timer = setTimeout(() => reject(requestDeadlineError()), Math.max(1, deadline - Date.now()));
  });
  try { await Promise.race([work, cancellation]); }
  finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    if (onCancel) cancelSignal.removeEventListener("abort", onCancel);
    if (onClose) closeSignal.removeEventListener("abort", onClose);
  }
}

export class RuntimeBridgeClient {
  private transport: Transport | undefined; private socket: Socket | undefined; private secret: SecretConfig | undefined; private config: BridgeLaunchConfig | undefined;
  private nextId = 1; private exhausted = false; private connectPromise: Promise<Transport> | undefined; private published = false; private closed = false; private filePending = 0; private fileQueue: Promise<void> = Promise.resolve(); private readonly pending = new Map<number, Pending>(); private readonly completedIds = new Set<number>(); private readonly completedOrder: number[] = []; private readonly cancellationController = new AbortController(); private readonly closeController = new AbortController(); private decoder = new FrameDecoder();
  constructor(private readonly options: { handshakeTimeoutMs?: number } = {}) {}

  async prepare(config: BridgeLaunchConfig): Promise<void> {
    if (this.closed) throw new Error("Runtime bridge is closed.");
    if (this.secret) {
      if (this.secret.sessionId !== config.sessionId || this.config?.configPath !== config.configPath) throw new Error("Runtime bridge config is already prepared for another session.");
      return;
    }
    const path = config.configPath;
    const raw = await readFile(path); if (raw.length > 32_768) throw new Error("Runtime bridge config exceeds bound.");
    const value = JSON.parse(raw.toString("utf8")) as SecretConfig; validateSecret(value, config.sessionId, config); this.secret = value; this.config = config;
  }

  async connect(config: BridgeLaunchConfig): Promise<Transport> {
    if (this.transport) return this.transport; if (this.connectPromise) return this.connectPromise; if (this.closed) throw new Error("Runtime bridge is closed.");
    const attempt = this.connectOnce(config); this.connectPromise = attempt;
    try { return await attempt; } finally { if (this.connectPromise === attempt) this.connectPromise = undefined; }
  }

  private async connectOnce(config: BridgeLaunchConfig): Promise<Transport> {
    await this.prepare(config); const value = this.secret!;
    const socketDeadline = Date.now() + SOCKET_RETRY_WINDOW_MS;
    while (true) {
      try { await this.connectSocket(value); this.transport = "socket"; return this.transport; }
      catch (error) {
        this.socket?.destroy(); this.socket = undefined; this.decoder = new FrameDecoder();
        if (this.published || !(error instanceof SocketHandshakeError) || !error.fallbackEligible) throw error;
        if (Date.now() >= socketDeadline) { this.transport = "file"; return this.transport; }
        await new Promise<void>(resolve => setTimeout(resolve, Math.min(SOCKET_RETRY_DELAY_MS, Math.max(1, socketDeadline - Date.now()))));
      }
    }
  }

  async request<T>(sessionId: string, method: string, params: unknown, timeoutMs: number, requestOptions: RuntimeBridgeRequestOptions = {}): Promise<T> {
    if (!this.transport || !this.secret || !this.config || this.closed) throw new Error("Runtime bridge is not connected or closed.");
    if (requestOptions.signal?.aborted) throw cancellationError();
    if (sessionId !== this.secret.sessionId) throw new Error("Runtime bridge session mismatch.");
    if (!method.startsWith("runtime.") || Buffer.byteLength(method) > 128) throw new Error("Invalid runtime bridge method.");
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) throw new Error("Invalid runtime bridge deadline.");
    const operation = runtimeBridgeOperation(method);
    if (requestOptions.operation !== undefined && requestOptions.operation !== operation) throw new Error("Runtime bridge operation class does not match the method.");
    if (this.pending.size + this.filePending >= 32) throw new Error("Runtime bridge pending request limit reached.");
    const normalizedParams = plainJson(params);
    if (this.exhausted || !Number.isSafeInteger(this.nextId)) throw new Error("Runtime bridge request ID exhausted.");
    const id = this.nextId; if (id === Number.MAX_SAFE_INTEGER) this.exhausted = true; else this.nextId++;
    const paramsJson = JSON.stringify(normalizedParams); const requestNonce = randomBytes(32).toString("hex");
    const requestLabel = this.secret.protocolVersion === 2 ? REQUEST_PROOF_LABEL_V2 : REQUEST_PROOF_LABEL_V1;
    const request = plainJson({ type: "request", version: this.secret.protocolVersion, sessionId, id, method, operation, requestNonce, paramsJson, requestProof: proof(this.secret.token, requestLabel, sessionId, this.secret.protocolVersion, String(id), method, requestNonce, paramsJson) }) as Record<string, unknown>;
    const bytes = Buffer.from(JSON.stringify(request)); if (bytes.length > MAX_JSON_BYTES) throw new Error("Runtime bridge request exceeds bound.");
    this.published = true;
    if (this.transport === "file") { this.filePending++; try { return await this.queuedFileRequest<T>(id, method, operation, request, Date.now() + timeoutMs, requestOptions.signal); } finally { this.filePending--; } }
    if (!this.socket || this.socket.destroyed) throw new Error("Runtime bridge transport is closed.");
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => this.rejectOne(id, requestDeadlineError()), timeoutMs);
      const pending: Pending = { method, operation, resolve: value => resolve(plainJson(value, resultLimits(method)) as T), reject, timer, dispatched: true };
      this.pending.set(id, pending);
      if (requestOptions.signal) {
        const onAbort = () => this.rejectOne(id, cancellationError());
        requestOptions.signal.addEventListener("abort", onAbort, { once: true });
        pending.abortCleanup = () => requestOptions.signal!.removeEventListener("abort", onAbort);
      }
      this.socket!.write(encodeFrame(request), error => { if (error) this.rejectOne(id, new Error("Runtime bridge socket publication failed.")); });
    });
  }

  cancelPending(reason = cancellationError()): void {
    if (!this.cancellationController.signal.aborted) this.cancellationController.abort();
    for (const [id] of this.pending) this.rejectOne(id, reason);
  }

  async close(): Promise<void> {
    if (this.closed) return; this.closed = true; this.closeController.abort(); this.socket?.destroy(); this.socket = undefined;
    for (const [id] of this.pending) this.rejectOne(id, new Error("Runtime bridge closed.")); this.secret = undefined;
  }

  private async connectSocket(secret: SecretConfig): Promise<void> {
    const socket = new Socket(); this.socket = socket; const deadline = Date.now() + (this.options.handshakeTimeoutMs ?? 3000); const clientNonce = randomBytes(32).toString("hex");
    await new Promise<void>((resolve, reject) => {
      let settled = false; let peerResponded = false;
      const finish = (error?: Error) => { if (settled) return; settled = true; clearTimeout(timer); socket.removeListener("error", fail); socket.removeListener("close", closed); socket.removeListener("data", data); error ? reject(error) : resolve(); };
      const fail = (cause?: NodeJS.ErrnoException) => finish(new SocketHandshakeError(cause?.message ?? "Runtime bridge socket handshake failed.", isRuntimeSocketFallbackEligible(cause, peerResponded ? "peer_responded" : "before_peer_auth")));
      const closed = () => finish(new SocketHandshakeError("Runtime bridge socket closed during handshake.", false));
      const timer = setTimeout(() => finish(new SocketHandshakeError("Runtime bridge handshake deadline exceeded.", false)), Math.max(1, deadline - Date.now()));
      let serverNonce = ""; let confirmed = false;
      const data = (chunk: Buffer) => {
        peerResponded = true;
        try {
          for (const frame of this.decoder.push(Buffer.from(chunk))) {
            const value = frame.parsed as Record<string, unknown>;
            if (!confirmed) {
              const nonce = value.serverNonce; const serverProof = value.serverProof;
              if (value.type !== "hello_ack" || value.version !== secret.protocolVersion || value.sessionId !== secret.sessionId || value.clientNonce !== clientNonce || typeof nonce !== "string" || !/^[a-f0-9]{64}$/.test(nonce) || typeof serverProof !== "string" || !fixedProof(serverProof, proof(secret.token, "robogodot-server-v1", secret.sessionId, secret.protocolVersion, clientNonce, nonce))) throw new SocketHandshakeError("Invalid runtime bridge mutual proof.", false);
              serverNonce = nonce; confirmed = true;
              socket.write(encodeFrame({ type: "hello_confirm", version: secret.protocolVersion, sessionId: secret.sessionId, clientNonce, serverNonce, confirmation: proof(secret.token, "robogodot-confirm-v1", secret.sessionId, secret.protocolVersion, clientNonce, serverNonce) }), error => { if (error) finish(new SocketHandshakeError("Runtime bridge confirmation failed.", false)); });
              continue;
            }
            const readyProof = value.readyProof;
            if (value.type !== "hello_ready" || value.version !== secret.protocolVersion || value.sessionId !== secret.sessionId || value.clientNonce !== clientNonce || value.serverNonce !== serverNonce || typeof readyProof !== "string" || !fixedProof(readyProof, proof(secret.token, "robogodot-ready-v1", secret.sessionId, secret.protocolVersion, clientNonce, serverNonce))) throw new SocketHandshakeError("Invalid runtime bridge readiness proof.", false);
            finish();
          }
        } catch (error) { finish(error instanceof SocketHandshakeError ? error : new SocketHandshakeError(error instanceof Error ? error.message : "Runtime bridge socket handshake failed.", false)); }
      };
      socket.once("error", fail); socket.once("close", closed); socket.on("data", data); socket.connect(secret.preferredPort, "127.0.0.1", () => { socket.write(encodeFrame({ type: "hello", version: secret.protocolVersion, sessionId: secret.sessionId, clientNonce, clientProof: proof(secret.token, "robogodot-client-v1", secret.sessionId, secret.protocolVersion, clientNonce) })); });
    });
    socket.removeAllListeners(); socket.setTimeout(0); socket.on("data", data => this.onData(Buffer.from(data))); socket.on("error", () => void this.close());
    socket.on("close", () => { for (const [id] of this.pending) this.rejectOne(id, new Error("Runtime bridge closed.")); });
  }
  private onData(data: Buffer) { try { for (const frame of this.decoder.push(data)) this.onFrame(frame); } catch { void this.close(); } }
  private onFrame(frame: RawFrame) {
    const r = frame.parsed;
    if (!r || typeof r !== "object" || Array.isArray(r)) return; const response = r as Record<string, unknown>;
    const secret = this.secret; if (!secret || response.type !== "response" || !Number.isSafeInteger(response.id) || response.version !== secret.protocolVersion || response.sessionId !== secret.sessionId) return;
    const id = response.id as number; const pending = this.takePending(id); if (!pending) return;
    if (secret.protocolVersion === 2) {
      try {
        const verified = verifyV2ResponseEnvelope(response, { token: secret.token, sessionId: secret.sessionId }, frame.rawText);
        if (verified.error !== undefined) pending.reject(new RuntimeBridgeRemoteError(verified.error.code, verified.error.retryable));
        else pending.resolve(verified.result);
      } catch (error) { pending.reject(error as Error); }
      return;
    }
    if (typeof response.error === "string") pending.reject(new Error(response.error)); else { try { pending.resolve(response.result); } catch (e) { pending.reject(e as Error); } }
  }
  private rememberCompleted(id: number): void {
    if (this.completedIds.has(id)) return;
    this.completedIds.add(id); this.completedOrder.push(id);
    if (this.completedOrder.length > 1024) this.completedIds.delete(this.completedOrder.shift()!);
  }
  private takePending(id: number): Pending | undefined {
    if (this.completedIds.has(id)) return undefined;
    const pending = this.pending.get(id); if (!pending) return undefined;
    clearTimeout(pending.timer); pending.abortCleanup?.(); this.pending.delete(id); this.rememberCompleted(id); return pending;
  }
  private rejectOne(id: number, error: Error) { const pending = this.takePending(id); pending?.reject(error); }
  private async queuedFileRequest<T>(id: number, method: string, operation: RuntimeBridgeOperation, request: object, deadline: number, signal?: AbortSignal): Promise<T> {
    const previous = this.fileQueue; let release!: () => void; this.fileQueue = new Promise<void>(resolveQueue => { release = resolveQueue; });
    try {
      await waitForQueue(previous, deadline, signal, this.cancellationController.signal, this.closeController.signal);
      if (this.closed) throw new Error("Runtime bridge closed.");
      if (signal?.aborted) throw cancellationError();
      if (Date.now() >= deadline) throw requestDeadlineError();
      return await this.fileRequest<T>(id, method, operation, request, deadline, signal);
    } finally { release(); }
  }
  private async fileRequest<T>(id: number, method: string, _operation: RuntimeBridgeOperation, request: object, deadline: number, signal?: AbortSignal): Promise<T> {
    const root = await this.canonicalFileRoot(); const final = join(root, `req-${id}.json`); const temp = join(root, `.req-${id}-${randomBytes(16).toString("hex")}.tmp`); const response = join(root, `resp-${id}.json`);
    const body = JSON.stringify(request); let handle;
    try {
      handle = await open(temp, "wx", 0o600); await handle.writeFile(body, "utf8"); await handle.sync(); await handle.close(); handle = undefined;
      const source = await lstat(temp); if (!source.isFile() || source.isSymbolicLink() || source.nlink !== 1 || await realpath(temp) !== resolve(temp)) throw new Error("Runtime bridge request source identity failed.");
      await this.canonicalFileRoot(); await link(temp, final); const linked = await lstat(temp); if (!linked.isFile() || linked.isSymbolicLink() || linked.dev !== source.dev || linked.ino !== source.ino || linked.nlink < 1 || linked.nlink > 2) throw new Error("Runtime bridge request source identity changed.");
      await verifyPublishedRequest(final, linked); await unlink(temp);
      let delay = 5;
      while (Date.now() < deadline) {
        if (this.closed) throw new Error("Runtime bridge closed.");
        if (signal?.aborted || this.cancellationController.signal.aborted) throw cancellationError();
        await this.canonicalFileRoot();
        const stable = await readStableResponse(response);
        if (stable) {
          if (stable.parsed.type !== "response" || stable.parsed.id !== id || stable.parsed.version !== this.secret!.protocolVersion || stable.parsed.sessionId !== this.secret!.sessionId) { await unlink(response).catch(() => {}); continue; }
          await unlink(response); this.rememberCompleted(id);
          if (this.secret!.protocolVersion === 2) {
            const verified = verifyV2ResponseEnvelope(stable.parsed, { token: this.secret!.token, sessionId: this.secret!.sessionId }, stable.rawText);
            if (verified.error !== undefined) throw new RuntimeBridgeRemoteError(verified.error.code, verified.error.retryable);
            return plainJson(verified.result, resultLimits(method)) as T;
          }
          if (typeof stable.parsed.error === "string") throw new Error(stable.parsed.error);
          return plainJson(stable.parsed.result, resultLimits(method)) as T;
        }
        await waitForQueue(new Promise<void>(resolve => setTimeout(resolve, Math.min(delay, Math.max(1, deadline - Date.now())))), deadline, signal, this.cancellationController.signal, this.closeController.signal); delay = Math.min(50, delay * 2);
      }
      throw requestDeadlineError();
    } finally { if (handle) await handle.close().catch(() => {}); await unlink(temp).catch(() => {}); await unlink(final).catch(() => {}); await unlink(response).catch(() => {}); }
  }

  private async canonicalFileRoot(): Promise<string> {
    const config = this.config!; const expected = resolve(config.userRoot, ".mcp", config.sessionId); if (resolve(config.sessionRoot) !== expected) throw new Error("Runtime bridge file root containment failed.");
    for (const path of [config.userRoot, resolve(config.userRoot, ".mcp"), config.sessionRoot]) { const stat = await lstat(path); if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(path) !== resolve(path)) throw new Error("Runtime bridge file root identity changed."); }
    return expected;
  }
}

export async function verifyPublishedRequest(path: string, source: Awaited<ReturnType<typeof lstat>>): Promise<void> {
  try {
    const published = await lstat(path);
    if (!published.isFile() || published.isSymbolicLink() || published.dev !== source.dev || published.ino !== source.ino || published.nlink < 1 || published.nlink > 2) throw new Error("Runtime bridge request publication identity failed.");
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

function proof(token: string, label: string, session: string, version: number, ...fields: string[]) { return createHmac("sha256", token).update([label, session, String(version), ...fields].join("\n")).digest("hex"); }
function fixedProof(actual: string, expected: string) { if (!/^[a-f0-9]{64}$/.test(actual)) return false; return timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex")); }

/** Read a stable file response, returning both the parsed object and raw text for HMAC verification. */
export async function readStableResponse(path: string): Promise<{ parsed: Record<string, unknown>; rawText: string } | undefined> {
  try {
    const before = await lstat(path); if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size <= 0 || before.size > MAX_JSON_BYTES || await realpath(path) !== resolve(path)) return undefined;
    const handle = await open(path, "r"); try { const opened = await handle.stat(); if (opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1 || opened.size !== before.size) return undefined; const raw = Buffer.alloc(opened.size); const read = await handle.read(raw, 0, raw.length, 0); const after = await handle.stat(); if (read.bytesRead !== raw.length || after.dev !== opened.dev || after.ino !== opened.ino || after.nlink !== 1 || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) return undefined; try { const rawText = raw.toString("utf8"); const value = JSON.parse(rawText); return value && typeof value === "object" && !Array.isArray(value) ? { parsed: value as Record<string, unknown>, rawText } : undefined; } catch { return undefined; } } finally { await handle.close(); }
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

function validateSecret(value: SecretConfig, sessionId: string, config: BridgeLaunchConfig): void {
  if (!value || (value.version !== 1 && value.version !== 2) || value.sessionId !== sessionId || !/^[a-f0-9]{32}$/.test(value.sessionId) || typeof value.token !== "string" || Buffer.byteLength(value.token) < 32 || Buffer.byteLength(value.token) > 256 || (value.protocolVersion !== 1 && value.protocolVersion !== 2) || !Number.isInteger(value.preferredPort) || value.preferredPort < 1 || value.preferredPort > 65535) throw new Error("Invalid runtime bridge config.");
  if (value.version !== value.protocolVersion) throw new Error("Invalid runtime bridge config version.");
  if (value.protocolVersion === 2) {
    if (typeof value.addonFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(value.addonFingerprint)) throw new Error("Invalid runtime bridge addon fingerprint.");
    validateRuntimeCapabilities(value.capabilities);
    if (config.addonFingerprint !== undefined && value.addonFingerprint !== config.addonFingerprint) throw new Error("Runtime bridge addon fingerprint mismatch.");
  }
}
