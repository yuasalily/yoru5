import type { Env } from "./env";

export const MAX_MESSAGE_LENGTH = 200;
export const RATE_LIMIT_WINDOW_MS = 10_000;
export const RATE_LIMIT_THRESHOLD = 5;
export const RATE_LIMIT_VIOLATION_THRESHOLD = 3;

export interface ModerationRules {
  readonly ngWordPattern: RegExp | null;
  readonly detectPatterns: readonly RegExp[];
}

export type MessageCheckResult =
  | { readonly kind: "allow"; readonly text: string }
  | { readonly kind: "ignore" }
  | { readonly kind: "error"; readonly code: "TOO_LONG" }
  | { readonly kind: "violation" };

export interface RateLimitState {
  readonly timestamps: readonly number[];
  readonly rateLimitHits: number;
}

export type RateLimitResult =
  | { readonly kind: "allow"; readonly state: RateLimitState }
  | {
      readonly kind: "error";
      readonly code: "RATE_LIMIT";
      readonly state: RateLimitState;
    }
  | { readonly kind: "violation"; readonly state: RateLimitState };

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseNgWordPattern(raw: string | undefined): RegExp | null {
  if (!raw) {
    return null;
  }

  const seen = new Set<string>();
  const words: string[] = [];
  for (const part of raw.split(/[\r\n,]+/)) {
    const trimmed = part.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const normalized = trimmed.toLowerCase();
    if (seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    words.push(trimmed);
  }

  if (words.length === 0) {
    return null;
  }

  words.sort((a, b) => b.length - a.length);
  return new RegExp(words.map(escapeRegExp).join("|"), "giu");
}

function parseDetectPatterns(raw: string | undefined): readonly RegExp[] {
  if (!raw) {
    return [];
  }

  const patterns: RegExp[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    try {
      patterns.push(new RegExp(trimmed, "i"));
    } catch {}
  }
  return patterns;
}

export function parseModerationRules(
  env: Pick<Env, "NG_WORDS" | "DETECT_PATTERNS">,
): ModerationRules {
  return {
    ngWordPattern: parseNgWordPattern(env.NG_WORDS),
    detectPatterns: parseDetectPatterns(env.DETECT_PATTERNS),
  };
}

function hasControlCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function checkMessageContent(
  text: string,
  rules: ModerationRules,
): MessageCheckResult {
  if (hasControlCharacter(text) || text.trim().length === 0) {
    return { kind: "ignore" };
  }

  if (text.length > MAX_MESSAGE_LENGTH) {
    return { kind: "error", code: "TOO_LONG" };
  }

  for (const pattern of rules.detectPatterns) {
    if (pattern.test(text)) {
      return { kind: "violation" };
    }
  }

  const sanitizedText =
    rules.ngWordPattern === null
      ? text
      : text.replace(rules.ngWordPattern, (match) =>
          "*".repeat([...match].length),
        );

  return { kind: "allow", text: sanitizedText };
}

export function createRateLimitState(): RateLimitState {
  return { timestamps: [], rateLimitHits: 0 };
}

export function checkRateLimit(
  state: RateLimitState,
  nowMs: number,
): RateLimitResult {
  const windowStart = nowMs - RATE_LIMIT_WINDOW_MS;
  const recentTimestamps = state.timestamps.filter(
    (timestamp) => timestamp > windowStart,
  );

  if (recentTimestamps.length + 1 >= RATE_LIMIT_THRESHOLD) {
    const rateLimitHits = state.rateLimitHits + 1;
    const nextState: RateLimitState = {
      timestamps: recentTimestamps,
      rateLimitHits,
    };
    if (rateLimitHits >= RATE_LIMIT_VIOLATION_THRESHOLD) {
      return { kind: "violation", state: nextState };
    }
    return { kind: "error", code: "RATE_LIMIT", state: nextState };
  }

  return {
    kind: "allow",
    state: {
      timestamps: [...recentTimestamps, nowMs],
      rateLimitHits: state.rateLimitHits,
    },
  };
}
