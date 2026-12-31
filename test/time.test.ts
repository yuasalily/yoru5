import { describe, expect, it } from "vitest";
import {
  isEntryOpen,
  isServiceOpen,
  msUntilClose,
  msUntilLastOrder,
} from "../src/time";

function jst(isoWithoutOffset: string): number {
  return Date.parse(`${isoWithoutOffset}+09:00`);
}

describe("JST operating hours", () => {
  it.each([
    {
      label: "22:59:59.000 JST (before open)",
      at: jst("2026-06-15T22:59:59.000"),
      entryOpen: false,
      serviceOpen: false,
      untilLastOrder: 0,
      untilClose: 0,
    },
    {
      label: "22:59:59.999 JST (1ms before open)",
      at: jst("2026-06-15T22:59:59.999"),
      entryOpen: false,
      serviceOpen: false,
      untilLastOrder: 0,
      untilClose: 0,
    },
    {
      label: "23:00:00.000 JST (exact open)",
      at: jst("2026-06-15T23:00:00.000"),
      entryOpen: true,
      serviceOpen: true,
      untilLastOrder: 55 * 60_000,
      untilClose: 60 * 60_000,
    },
    {
      label: "23:54:59.000 JST (1s before last order)",
      at: jst("2026-06-15T23:54:59.000"),
      entryOpen: true,
      serviceOpen: true,
      untilLastOrder: 1_000,
      untilClose: 301_000,
    },
    {
      label: "23:54:59.999 JST (1ms before last order)",
      at: jst("2026-06-15T23:54:59.999"),
      entryOpen: true,
      serviceOpen: true,
      untilLastOrder: 1,
      untilClose: 300_001,
    },
    {
      label: "23:55:00.000 JST (exact last order)",
      at: jst("2026-06-15T23:55:00.000"),
      entryOpen: false,
      serviceOpen: true,
      untilLastOrder: 0,
      untilClose: 5 * 60_000,
    },
    {
      label: "23:59:59.000 JST (1s before close)",
      at: jst("2026-06-15T23:59:59.000"),
      entryOpen: false,
      serviceOpen: true,
      untilLastOrder: 0,
      untilClose: 1_000,
    },
    {
      label: "23:59:59.999 JST (1ms before close)",
      at: jst("2026-06-15T23:59:59.999"),
      entryOpen: false,
      serviceOpen: true,
      untilLastOrder: 0,
      untilClose: 1,
    },
    {
      label: "00:00:00.000 JST (exact close on next day)",
      at: jst("2026-06-16T00:00:00.000"),
      entryOpen: false,
      serviceOpen: false,
      untilLastOrder: 0,
      untilClose: 0,
    },
  ])(
    "evaluates $label accurately",
    ({ at, entryOpen, serviceOpen, untilLastOrder, untilClose }) => {
      expect(isEntryOpen(at)).toBe(entryOpen);
      expect(isServiceOpen(at)).toBe(serviceOpen);
      expect(msUntilLastOrder(at)).toBe(untilLastOrder);
      expect(msUntilClose(at)).toBe(untilClose);
    },
  );

  it("handles year and leap-day rollovers cleanly in JST", () => {
    const yearEnd = jst("2026-12-31T23:59:59.000");
    expect(isEntryOpen(yearEnd)).toBe(false);
    expect(isServiceOpen(yearEnd)).toBe(true);
    expect(msUntilClose(yearEnd)).toBe(1_000);

    const newYear = jst("2027-01-01T00:00:00.000");
    expect(isEntryOpen(newYear)).toBe(false);
    expect(isServiceOpen(newYear)).toBe(false);
    expect(msUntilLastOrder(newYear)).toBe(0);
    expect(msUntilClose(newYear)).toBe(0);

    const leapDayOpen = jst("2028-02-29T23:00:00.000");
    expect(isEntryOpen(leapDayOpen)).toBe(true);
    expect(isServiceOpen(leapDayOpen)).toBe(true);
    expect(msUntilLastOrder(leapDayOpen)).toBe(55 * 60_000);
    expect(msUntilClose(leapDayOpen)).toBe(60 * 60_000);

    const afterLeapDay = jst("2028-03-01T00:00:00.000");
    expect(isEntryOpen(afterLeapDay)).toBe(false);
    expect(isServiceOpen(afterLeapDay)).toBe(false);
  });

  it("treats UTC midnight (09:00 JST) as closed and handles pre-epoch timestamps", () => {
    const utcMidnight = Date.parse("2026-06-15T00:00:00.000Z");
    expect(isEntryOpen(utcMidnight)).toBe(false);
    expect(isServiceOpen(utcMidnight)).toBe(false);
    expect(msUntilLastOrder(utcMidnight)).toBe(0);
    expect(msUntilClose(utcMidnight)).toBe(0);

    const preEpochOpen = jst("1969-12-31T23:30:00.000");
    expect(isEntryOpen(preEpochOpen)).toBe(true);
    expect(isServiceOpen(preEpochOpen)).toBe(true);
    expect(msUntilLastOrder(preEpochOpen)).toBe(25 * 60_000);
    expect(msUntilClose(preEpochOpen)).toBe(30 * 60_000);
  });

  it("returns closed and 0ms for non-finite timestamps", () => {
    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(isEntryOpen(bad)).toBe(false);
      expect(isServiceOpen(bad)).toBe(false);
      expect(msUntilLastOrder(bad)).toBe(0);
      expect(msUntilClose(bad)).toBe(0);
    }
  });
});
