export const MAX_CLIENT_PAYLOAD_BYTES = 2048;

export type ErrorCode = "RATE_LIMIT" | "TOO_LONG";

export type DisconnectReason =
  "TIMEOUT" | "PARTNER_LEFT" | "SELF_LEFT" | "VIOLATION" | "CLOSED";

export type ClientMessage =
  | { readonly type: "ping" }
  | { readonly type: "message"; readonly text: string }
  | { readonly type: "leave" };

export type ServerMessage =
  | { readonly type: "pong" }
  | { readonly type: "queued" }
  | {
      readonly type: "matched";
      readonly durationMs: number;
      readonly topic?: string;
    }
  | { readonly type: "message"; readonly text: string }
  | { readonly type: "error"; readonly code: ErrorCode }
  | { readonly type: "disconnected"; readonly reason: DisconnectReason };

const textEncoder = new TextEncoder();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exceedsMaxPayloadBytes(raw: string): boolean {
  if (raw.length > MAX_CLIENT_PAYLOAD_BYTES) {
    return true;
  }

  if (raw.length * 3 <= MAX_CLIENT_PAYLOAD_BYTES) {
    return false;
  }

  return textEncoder.encode(raw).byteLength > MAX_CLIENT_PAYLOAD_BYTES;
}

export function parseClientMessage(raw: unknown): ClientMessage | null {
  if (typeof raw !== "string" || exceedsMaxPayloadBytes(raw)) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!isRecord(parsed)) {
    return null;
  }

  switch (parsed.type) {
    case "ping":
      return { type: "ping" };
    case "leave":
      return { type: "leave" };
    case "message":
      return typeof parsed.text === "string"
        ? { type: "message", text: parsed.text }
        : null;
    default:
      return null;
  }
}

export function serializeServerMessage(message: ServerMessage): string {
  return JSON.stringify(message);
}
