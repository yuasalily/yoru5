import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_CONNECTIONS,
  getMaxConnections,
  isBypassEnabled,
} from "../src/env";

describe("isBypassEnabled", () => {
  it("returns true only for exact string 'true'", () => {
    expect(isBypassEnabled("true")).toBe(true);
  });

  it("returns false for undefined and any non-'true' string", () => {
    const disabledValues: Array<string | undefined> = [
      undefined,
      "",
      "false",
      "TRUE",
      "True",
      "true ",
      " true",
      "1",
      "yes",
    ];

    for (const value of disabledValues) {
      expect(isBypassEnabled(value)).toBe(false);
    }
  });
});

describe("getMaxConnections", () => {
  it("defaults to 500 when MAX_CONNECTIONS is unset", () => {
    expect(DEFAULT_MAX_CONNECTIONS).toBe(500);
    expect(getMaxConnections({})).toBe(500);
    expect(getMaxConnections({ MAX_CONNECTIONS: undefined })).toBe(500);
  });

  it("returns parsed positive integers", () => {
    expect(getMaxConnections({ MAX_CONNECTIONS: "1" })).toBe(1);
    expect(getMaxConnections({ MAX_CONNECTIONS: "250" })).toBe(250);
    expect(getMaxConnections({ MAX_CONNECTIONS: "500" })).toBe(500);
    expect(getMaxConnections({ MAX_CONNECTIONS: "1200" })).toBe(1200);
    expect(getMaxConnections({ MAX_CONNECTIONS: "050" })).toBe(50);
    expect(
      getMaxConnections({ MAX_CONNECTIONS: String(Number.MAX_SAFE_INTEGER) }),
    ).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("falls back to 500 for zero, negative, non-integer, or unsafe values", () => {
    const invalidValues = [
      "",
      " ",
      "0",
      "000",
      "-1",
      "-500",
      "+500",
      "1.5",
      "1e2",
      "abc",
      "500px",
      " 500 ",
      "Infinity",
      "NaN",
      "9007199254740992",
    ];

    for (const value of invalidValues) {
      expect(getMaxConnections({ MAX_CONNECTIONS: value })).toBe(500);
    }
  });
});
