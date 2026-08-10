export type BridgeFaultCode =
  | "response_schema_invalid"
  | "response_auth_invalid"
  | "response_contract_mismatch"
  | "remote_rejected"
  | "deadline_exceeded"
  | "transport_closed"
  | "artifact_integrity_failed";

export type DiagnosticSeverity = "error" | "warning" | "info";

export interface DiagnosticEvent {
  cursor: number;
  at: number;
  severity: DiagnosticSeverity;
  component: "bridge" | "session" | "transport" | "process";
  operation: string;
  code: BridgeFaultCode | string;
  transport?: "socket" | "file";
  requestId?: number;
  retryable?: boolean;
}

export interface DiagnosticPage {
  events: DiagnosticEvent[];
  next: number;
  lost: number;
  truncated: boolean;
}

export const MAX_DIAGNOSTIC_EVENTS = 500;

const DIAGNOSTIC_KEYS = new Set([
  "severity", "component", "operation", "code", "transport", "requestId", "retryable",
]);
const SEVERITIES = new Set<DiagnosticSeverity>(["error", "warning", "info"]);
const COMPONENTS = new Set<DiagnosticEvent["component"]>(["bridge", "session", "transport", "process"]);
const TRANSPORTS = new Set<NonNullable<DiagnosticEvent["transport"]>>(["socket", "file"]);

/**
 * A bounded, cursor-addressable ring of safe diagnostic metadata.
 *
 * The public input is intentionally a closed shape: raw bridge payloads,
 * paths, parameters, credentials, and stack traces cannot be stored.
 */
export class DiagnosticRing {
  private readonly events: DiagnosticEvent[] = [];
  private cursor = 0;

  push(input: Omit<DiagnosticEvent, "cursor" | "at">): DiagnosticEvent {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("Diagnostic event must be an object.");
    for (const key of Object.keys(input)) if (!DIAGNOSTIC_KEYS.has(key)) throw new TypeError("Diagnostic event contains unsupported data.");
    const severity = input.severity;
    const component = input.component;
    const operation = input.operation;
    const code = input.code;
    if (!SEVERITIES.has(severity)) throw new TypeError("Diagnostic severity is invalid.");
    if (!COMPONENTS.has(component)) throw new TypeError("Diagnostic component is invalid.");
    if (!safeLabel(operation, 128) || !safeLabel(code, 128)) throw new TypeError("Diagnostic labels are invalid.");
    if (input.transport !== undefined && !TRANSPORTS.has(input.transport)) throw new TypeError("Diagnostic transport is invalid.");
    if (input.requestId !== undefined && (!Number.isSafeInteger(input.requestId) || input.requestId < 0)) throw new TypeError("Diagnostic request ID is invalid.");
    if (input.retryable !== undefined && typeof input.retryable !== "boolean") throw new TypeError("Diagnostic retryability is invalid.");

    const event = Object.freeze({
      cursor: this.cursor++,
      at: Date.now(),
      severity,
      component,
      operation,
      code,
      ...(input.transport === undefined ? {} : { transport: input.transport }),
      ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
      ...(input.retryable === undefined ? {} : { retryable: input.retryable }),
    }) as DiagnosticEvent;
    this.events.push(event);
    if (this.events.length > MAX_DIAGNOSTIC_EVENTS) this.events.shift();
    return event;
  }

  read(since: number, limit: number): DiagnosticPage {
    if (!Number.isSafeInteger(since) || since < 0) throw new RangeError("since must be a non-negative safe integer");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_DIAGNOSTIC_EVENTS) throw new RangeError(`limit must be 1-${MAX_DIAGNOSTIC_EVENTS}`);
    const available = Math.min(since, this.cursor);
    const first = this.events[0]?.cursor ?? this.cursor;
    const lost = Math.max(0, first - available);
    const start = Math.max(available, first);
    const candidates = this.events.filter(event => event.cursor >= start);
    const selected = candidates.slice(0, limit);
    return {
      events: selected.slice(),
      next: selected.length > 0 ? selected[selected.length - 1]!.cursor + 1 : this.cursor,
      lost,
      truncated: candidates.length > selected.length,
    };
  }
}

export function classifyBridgeError(error: unknown, _transport?: "socket" | "file"): { code: BridgeFaultCode; retryable: boolean } {
  const remote = remoteFault(error);
  if (remote) return { code: "remote_rejected", retryable: remote.retryable };
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : safeString(error);
  if (/proof|hmac|auth/i.test(message)) return { code: "response_auth_invalid", retryable: false };
  if (/fingerprint|capability|contract|version/i.test(message)) return { code: "response_contract_mismatch", retryable: false };
  if (/schema|invalid|envelope/i.test(message)) return { code: "response_schema_invalid", retryable: false };
  if (/deadline|timeout/i.test(message)) return { code: "deadline_exceeded", retryable: true };
  if (/closed|transport|socket/i.test(message)) return { code: "transport_closed", retryable: true };
  if (/integrity|identity/i.test(message)) return { code: "artifact_integrity_failed", retryable: false };
  return { code: "response_schema_invalid", retryable: false };
}

/** Replace every occurrence of each non-empty credential with a stable marker. */
export function redactSecrets(value: string, secrets: readonly string[]): string {
  return secrets.filter(secret => secret.length > 0).reduce((result, secret) => result.replaceAll(secret, "[REDACTED]"), value);
}

function remoteFault(error: unknown): { retryable: boolean } | undefined {
  if (!error || typeof error !== "object") return undefined;
  const value = error as Record<string, unknown>;
  if (typeof value.bridgeCode === "string" && typeof value.retryable === "boolean") return { retryable: value.retryable };
  if (typeof value.code === "string" && typeof value.retryable === "boolean") return { retryable: value.retryable };
  const nested = value.error;
  if (nested && typeof nested === "object" && typeof (nested as Record<string, unknown>).code === "string" && typeof (nested as Record<string, unknown>).retryable === "boolean") return { retryable: (nested as Record<string, unknown>).retryable as boolean };
  return undefined;
}

function safeString(value: unknown): string {
  try { return String(value); } catch { return ""; }
}

function safeLabel(value: unknown, maximum: number): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximum || /[\u0000-\u001f\u007f/\\\s=?&#]/.test(value)) return false;
  return !(value.length >= 32 && /^[A-Za-z0-9._-]+$/.test(value));
}
