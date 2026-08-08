export const PHASE_1_ERROR_CODES = ["not_connected", "editor_required", "invalid_args", "godot_error", "timeout"] as const;
export const ERROR_CODES = [...PHASE_1_ERROR_CODES, "blocked_by_policy", "feature_disabled"] as const;
export type GodotMcpErrorCode = (typeof ERROR_CODES)[number];

export interface ToolErrorPayload {
  code: GodotMcpErrorCode;
  message: string;
  hint: string;
  data?: unknown;
}

export class GodotMcpError extends Error {
  readonly code: GodotMcpErrorCode;
  readonly hint: string;
  readonly data?: unknown;

  constructor(code: GodotMcpErrorCode, message: string, hint: string, data?: unknown) {
    super(message);
    this.name = "GodotMcpError";
    this.code = code;
    this.hint = hint;
    if (data !== undefined) this.data = data;
  }
}

export function redactSecrets(value: string, secrets: readonly string[]): string {
  return secrets.filter(secret => secret.length > 0).reduce((result, secret) => result.replaceAll(secret, "[redacted]"), value);
}

export function redactRuntimeError(error: unknown, secrets: readonly string[]): Error {
  const message = redactSecrets(error instanceof Error ? error.message : String(error), secrets);
  if (error instanceof GodotMcpError) return new GodotMcpError(error.code, message, redactSecrets(error.hint, secrets), redactRuntimeValue(error.data, secrets));
  const result = new Error(message); if (error instanceof Error) result.name = error.name; return result;
}

function redactRuntimeValue(value: unknown, secrets: readonly string[], depth = 0): unknown {
  if (value === undefined || value === null) return value;
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (depth > 8) return typeof value === "object" ? "[redacted]" : value;
  if (Array.isArray(value)) return value.map(item => redactRuntimeValue(item, secrets, depth + 1));
  if (typeof value !== "object") return value;
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) output[redactSecrets(key, secrets)] = redactRuntimeValue(item, secrets, depth + 1);
  return output;
}

export function toToolError(error: unknown) {
  const payload: ToolErrorPayload = error instanceof GodotMcpError
    ? { code: error.code, message: error.message, hint: error.hint }
    : { code: "godot_error", message: error instanceof Error ? error.message : "Unknown error", hint: "Check the server stderr log for details." };
  if (error instanceof GodotMcpError && error.data !== undefined) payload.data = error.data;
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    isError: true as const,
  };
}
