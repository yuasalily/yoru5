import type { Env } from "./env";

export const MAX_MESSAGE_LENGTH = 200;
export const RATE_LIMIT_WINDOW_MS = 10_000;
export const RATE_LIMIT_THRESHOLD = 5;
export const RATE_LIMIT_VIOLATION_THRESHOLD = 3;

export interface ModerationRules {
  readonly ngWords: readonly string[];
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

function parseNgWords(raw: string | undefined): readonly string[] {
  if (!raw) {
    return [];
  }

  const words = new Set<string>();
  for (const part of raw.split(/[\r\n,]+/)) {
    const trimmed = part.trim().toLowerCase();
    if (trimmed.length > 0) {
      words.add(trimmed);
    }
  }
  return [...words];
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
    ngWords: parseNgWords(env.NG_WORDS),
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

  if (rules.ngWords.length > 0) {
    const normalized = text.toLowerCase();
    for (const word of rules.ngWords) {
      if (normalized.includes(word)) {
        return { kind: "violation" };
      }
    }
  }

  for (const pattern of rules.detectPatterns) {
    if (pattern.test(text)) {
      return { kind: "violation" };
    }
  }

  return { kind: "allow", text };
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
