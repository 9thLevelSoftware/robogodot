import { computeResponseProof, verifyResponseProof, BRIDGE_ERROR_CODES, RUNTIME_PROTOCOL_VERSION, type BridgeErrorCode } from "./contract.js";
export { computeResponseProof } from "./contract.js";

export const MAX_FRAME_BYTES = 1024 * 1024;
export const MAX_BUFFER_BYTES = 2 * 1024 * 1024;
export const MAX_JSON_BYTES = 128 * 1024;

export interface V2ResponseVerificationOptions {
  readonly token: string;
  readonly sessionId: string;
}

/** A parsed frame alongside its raw JSON text, preserving the exact bytes the sender used. */
export interface RawFrame { readonly parsed: unknown; readonly rawText: string }

/**
 * Extract the raw JSON substring for the "result" or "error" top-level field
 * from a v2 response. GDScript sorts dictionary keys alphabetically, so the
 * key order is deterministic:
 *   error?, id, responseNonce, responseProof, result?, sessionId, type, version
 * We exploit this to locate the payload field without re-parsing.
 */
function extractPayloadJson(raw: string): string | undefined {
  const resultIdx = raw.indexOf("\"result\":");
  if (resultIdx >= 0) {
    const start = resultIdx + 9; // "\"result\":".length
    const end = raw.indexOf(",\"sessionId\":", start);
    if (end >= 0) return raw.substring(start, end);
  }
  const errorIdx = raw.indexOf("\"error\":");
  if (errorIdx >= 0) {
    const start = errorIdx + 8; // "\"error\":".length
    const end = raw.indexOf(",\"id\":", start);
    if (end >= 0) return raw.substring(start, end);
  }
  return undefined;
}

export function verifyV2ResponseEnvelope(value: unknown, options: V2ResponseVerificationOptions, rawText?: string): { result?: unknown; error?: { code: BridgeErrorCode; retryable: boolean } } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid runtime bridge response envelope.");
  const response = value as Record<string, unknown>;
  if (response.type !== "response" || response.version !== RUNTIME_PROTOCOL_VERSION || response.sessionId !== options.sessionId || !Number.isSafeInteger(response.id)) throw new Error("Invalid runtime bridge response envelope.");
  if (typeof response.responseNonce !== "string" || !/^[a-f0-9]{64}$/.test(response.responseNonce)) throw new Error("Invalid runtime bridge response nonce.");
  if (typeof response.responseProof !== "string") throw new Error("Invalid runtime bridge response proof.");
  const hasResult = Object.prototype.hasOwnProperty.call(response, "result");
  const hasError = Object.prototype.hasOwnProperty.call(response, "error");
  if (hasResult === hasError) throw new Error("Runtime bridge response must contain exactly one payload.");
  // Use the raw payload JSON from the wire when available. GDScript's JSON.stringify
  // may produce different float representations (e.g. 0.0 vs 0) than JS re-stringification,
  // which would cause HMAC mismatches. The raw bytes are canonical.
  const payloadJson = rawText ? (extractPayloadJson(rawText) ?? JSON.stringify(hasResult ? response.result : response.error)) : JSON.stringify(hasResult ? response.result : response.error);
  if (payloadJson === undefined || !verifyResponseProof(response.responseProof, computeResponseProof(options.token, options.sessionId, response.id as number, response.responseNonce, payloadJson))) throw new Error("Runtime bridge response proof verification failed.");
  if (hasResult) {
    const payload = response.result;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Invalid runtime bridge response result.");
    const result = payload as Record<string, unknown>;
    if (result.status !== "ok" || !Object.prototype.hasOwnProperty.call(result, "data")) throw new Error("Invalid runtime bridge response result.");
    return { result: result.data };
  }
  const payload = response.error;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Invalid runtime bridge response error.");
  const error = payload as Record<string, unknown>;
  if (typeof error.code !== "string" || !BRIDGE_ERROR_CODES.includes(error.code as BridgeErrorCode) || typeof error.retryable !== "boolean") throw new Error("Invalid runtime bridge response error.");
  return { error: { code: error.code as BridgeErrorCode, retryable: error.retryable } };
}

export function encodeFrame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(plainJson(value)), "utf8");
  if (body.length === 0 || body.length > MAX_FRAME_BYTES) throw new Error("Runtime bridge frame exceeds bound.");
  const frame = Buffer.allocUnsafe(4 + body.length); frame.writeUInt32BE(body.length); body.copy(frame, 4); return frame;
}

export class FrameDecoder {
  private buffer = Buffer.alloc(0);
  push(chunk: Buffer): RawFrame[] {
    if (this.buffer.length + chunk.length > MAX_BUFFER_BYTES) throw new Error("Runtime bridge receive buffer exceeds bound.");
    this.buffer = Buffer.concat([this.buffer, chunk]); const output: RawFrame[] = [];
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length === 0 || length > MAX_FRAME_BYTES || length > MAX_JSON_BYTES) throw new Error("Runtime bridge frame length is invalid.");
      if (this.buffer.length < length + 4) break;
      const rawText = new TextDecoder("utf-8", { fatal: true }).decode(this.buffer.subarray(4, length + 4)); this.buffer = this.buffer.subarray(length + 4);
      output.push({ parsed: JSON.parse(rawText), rawText });
    }
    return output;
  }
}

export interface PlainJsonOptions {
  readonly maxNodes?: number;
  readonly maxArrayLength?: number;
}

export function plainJson(value: unknown, options: PlainJsonOptions = {}): unknown {
  const maxNodes = options.maxNodes ?? 1000;
  const maxArrayLength = options.maxArrayLength ?? 500;
  const seen = new Set<object>(); let nodes = 0;
  const visit = (input: unknown, depth: number): unknown => {
    if (++nodes > maxNodes) throw new Error("Runtime bridge result exceeds node bound.");
    if (depth > 32) throw new Error("Runtime bridge result exceeds depth bound.");
    if (input === null || typeof input === "boolean") return input;
    if (typeof input === "string") { if (Buffer.byteLength(input, "utf8") > 8192) throw new Error("Runtime bridge string exceeds bound."); return input; }
    if (typeof input === "number") { if (!Number.isFinite(input)) throw new Error("Runtime bridge value must be finite."); return input; }
    if (typeof input !== "object") throw new Error("Invalid bridge result.");
    if (seen.has(input)) throw new Error("Runtime bridge result contains a cycle."); seen.add(input);
    try {
      let descriptors: PropertyDescriptorMap;
      try { descriptors = Object.getOwnPropertyDescriptors(input); } catch { throw new Error("Invalid bridge result object."); }
      if (Array.isArray(input)) {
        const lengthDescriptor = descriptors.length; if (!lengthDescriptor || !("value" in lengthDescriptor) || !Number.isInteger(lengthDescriptor.value) || lengthDescriptor.value < 0 || lengthDescriptor.value > maxArrayLength) throw new Error("Runtime bridge array exceeds bound.");
        const length = lengthDescriptor.value as number; const allowed = new Set(["length", ...Array.from({ length }, (_, index) => String(index))]); if (Object.keys(descriptors).some(key => !allowed.has(key))) throw new Error("Runtime bridge array properties are invalid.");
        const output = new Array<unknown>(length);
        for (let index = 0; index < length; index++) { const descriptor = descriptors[String(index)]; if (!descriptor) { output[index] = null; continue; } if (!("value" in descriptor)) throw new Error("Runtime bridge accepts data property values only."); output[index] = visit(descriptor.value, depth + 1); }
        return output;
      }
      const keys = Object.keys(descriptors); if (keys.length > 500) throw new Error("Runtime bridge object keys exceed bound.");
      const output: Record<string, unknown> = Object.create(null);
      for (const key of keys) { const descriptor = descriptors[key]!; if (!("value" in descriptor)) throw new Error("Runtime bridge accepts data property values only."); if (descriptor.enumerable) output[key] = visit(descriptor.value, depth + 1); }
      return output;
    } finally { seen.delete(input); }
  };
  return visit(value, 0);
}
