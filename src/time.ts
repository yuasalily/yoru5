const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const JST_OFFSET_MS = 9 * MS_PER_HOUR;
const OPEN_MS_OF_DAY = 23 * MS_PER_HOUR;
const LAST_ORDER_MS_OF_DAY = 23 * MS_PER_HOUR + 55 * MS_PER_MINUTE;
const CLOSE_MS_OF_DAY = MS_PER_DAY;

function getJstMsOfDay(nowMs: number): number {
  const shifted = nowMs + JST_OFFSET_MS;
  return ((shifted % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY;
}

export function isEntryOpen(nowMs: number): boolean {
  const jstMsOfDay = getJstMsOfDay(nowMs);
  return jstMsOfDay >= OPEN_MS_OF_DAY && jstMsOfDay < LAST_ORDER_MS_OF_DAY;
}

export function isServiceOpen(nowMs: number): boolean {
  const jstMsOfDay = getJstMsOfDay(nowMs);
  return jstMsOfDay >= OPEN_MS_OF_DAY && jstMsOfDay < CLOSE_MS_OF_DAY;
}

export function msUntilLastOrder(nowMs: number): number {
  const jstMsOfDay = getJstMsOfDay(nowMs);
  if (jstMsOfDay >= OPEN_MS_OF_DAY && jstMsOfDay < LAST_ORDER_MS_OF_DAY) {
    return LAST_ORDER_MS_OF_DAY - jstMsOfDay;
  }
  return 0;
}

export function msUntilClose(nowMs: number): number {
  const jstMsOfDay = getJstMsOfDay(nowMs);
  if (jstMsOfDay >= OPEN_MS_OF_DAY && jstMsOfDay < CLOSE_MS_OF_DAY) {
    return CLOSE_MS_OF_DAY - jstMsOfDay;
  }
  return 0;
}
