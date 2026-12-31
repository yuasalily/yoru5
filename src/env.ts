export const DEFAULT_MAX_CONNECTIONS = 500;

export interface Env {
  readonly CHAT_ROOM: DurableObjectNamespace;
  readonly TURNSTILE_SECRET_KEY?: string;
  readonly NG_WORDS?: string;
  readonly DETECT_PATTERNS?: string;
  readonly MAX_CONNECTIONS?: string;
  readonly DEV_BYPASS_HOURS?: string;
  readonly DEV_BYPASS_TURNSTILE?: string;
}

const POSITIVE_INTEGER_PATTERN = /^\d+$/;

export function isBypassEnabled(flag: string | undefined): boolean {
  return flag === "true";
}

export function getMaxConnections(env: Pick<Env, "MAX_CONNECTIONS">): number {
  const raw = env.MAX_CONNECTIONS;
  if (raw === undefined || !POSITIVE_INTEGER_PATTERN.test(raw)) {
    return DEFAULT_MAX_CONNECTIONS;
  }

  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return DEFAULT_MAX_CONNECTIONS;
  }

  return parsed;
}
