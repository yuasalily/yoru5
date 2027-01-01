import { describe, expect, it, vi } from "vitest";
import {
  checkMessageContent,
  checkRateLimit,
  createRateLimitState,
  MAX_MESSAGE_LENGTH,
  parseModerationRules,
  RATE_LIMIT_THRESHOLD,
  RATE_LIMIT_VIOLATION_THRESHOLD,
  RATE_LIMIT_WINDOW_MS,
} from "../src/moderation";

describe("parseModerationRules", () => {
  it("leaves messages unchanged when environment variables are unset or blank", () => {
    const unsetRules = parseModerationRules({});
    const blankRules = parseModerationRules({
      NG_WORDS: " , \n \r\n , ",
      DETECT_PATTERNS: " \n\r\n ",
    });

    expect(
      checkMessageContent("visit https://example.test @user", unsetRules),
    ).toEqual({
      kind: "allow",
      text: "visit https://example.test @user",
    });
    expect(
      checkMessageContent("visit https://example.test @user", blankRules),
    ).toEqual({
      kind: "allow",
      text: "visit https://example.test @user",
    });
  });

  it("masks comma, newline, duplicate, and case-insensitive NG words with * per Unicode code point", () => {
    const rules = parseModerationRules({
      NG_WORDS: " SpamWord, bad phrase\nSPAMWORD\r\nくそ , 😀a , 💩 ",
    });

    expect(checkMessageContent("やくそく", rules)).toEqual({
      kind: "allow",
      text: "や**く",
    });
    expect(
      checkMessageContent(
        "SPAMWORD and Bad Phrase and spamword and くそ",
        rules,
      ),
    ).toEqual({
      kind: "allow",
      text: "******** and ********** and ******** and **",
    });
    expect(checkMessageContent("hi 😀A and 💩!", rules)).toEqual({
      kind: "allow",
      text: "hi ** and *!",
    });
  });

  it("matches longer NG words before shorter prefixes", () => {
    const rules = parseModerationRules({
      NG_WORDS: "しね, しねば",
    });

    expect(checkMessageContent("しねばいい", rules)).toEqual({
      kind: "allow",
      text: "***いい",
    });
    expect(checkMessageContent("しね", rules)).toEqual({
      kind: "allow",
      text: "**",
    });
  });

  it("matches regex metacharacters in NG words literally", () => {
    const rules = parseModerationRules({
      NG_WORDS: "a+b, (test), foo.bar, [x], $100, a\\b, foo-bar",
    });

    expect(
      checkMessageContent("a+b (test) foo.bar [x] $100 a\\b foo-bar", rules),
    ).toEqual({
      kind: "allow",
      text: "*** ****** ******* *** **** *** *******",
    });
    expect(checkMessageContent("aaab test fooxbar x 100 ab", rules)).toEqual({
      kind: "allow",
      text: "aaab test fooxbar x 100 ab",
    });
  });

  it("parses newline separated regex patterns and skips invalid regexes without logging", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const rules = parseModerationRules({
        DETECT_PATTERNS:
          "https?://\\S+\n[invalid-regex\n@[a-z0-9_]+\r\n(unclosed\ndiscord\\.gg/\\S+",
      });

      expect(checkMessageContent("visit HTTPS://example.test", rules)).toEqual({
        kind: "violation",
      });
      expect(checkMessageContent("contact @user_01", rules)).toEqual({
        kind: "violation",
      });
      expect(checkMessageContent("join DISCORD.GG/abc", rules)).toEqual({
        kind: "violation",
      });
      expect(logSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});

describe("checkMessageContent", () => {
  const emptyRules = parseModerationRules({});

  it("ignores empty strings and whitespace-only strings", () => {
    for (const input of ["", " ", "   ", "\u3000", " \u3000 "]) {
      expect(checkMessageContent(input, emptyRules)).toEqual({
        kind: "ignore",
      });
    }
  });

  it("ignores strings containing control characters including newlines, tabs, NUL, and DEL", () => {
    for (const input of [
      "hello\nworld",
      "hello\rworld",
      "hello\r\nworld",
      "hello\tworld",
      "hello\u0000world",
      "hello\u001fworld",
      "hello\u007fworld",
      "\n",
    ]) {
      expect(checkMessageContent(input, emptyRules)).toEqual({
        kind: "ignore",
      });
    }
  });

  it("enforces the 200 UTF-16 code unit limit including surrogate-pair emoji", () => {
    expect(MAX_MESSAGE_LENGTH).toBe(200);

    const exactAscii = "a".repeat(200);
    expect(checkMessageContent(exactAscii, emptyRules)).toEqual({
      kind: "allow",
      text: exactAscii,
    });
    expect(checkMessageContent("a".repeat(201), emptyRules)).toEqual({
      kind: "error",
      code: "TOO_LONG",
    });

    const exactJapanese = "あ".repeat(200);
    expect(checkMessageContent(exactJapanese, emptyRules)).toEqual({
      kind: "allow",
      text: exactJapanese,
    });
    expect(checkMessageContent("あ".repeat(201), emptyRules)).toEqual({
      kind: "error",
      code: "TOO_LONG",
    });

    const exactEmoji = "😀".repeat(100);
    expect(exactEmoji.length).toBe(200);
    expect(checkMessageContent(exactEmoji, emptyRules)).toEqual({
      kind: "allow",
      text: exactEmoji,
    });

    const overEmojiByOne = `${exactEmoji}a`;
    expect(overEmojiByOne.length).toBe(201);
    expect(checkMessageContent(overEmojiByOne, emptyRules)).toEqual({
      kind: "error",
      code: "TOO_LONG",
    });

    const overEmojiPair = "😀".repeat(101);
    expect(overEmojiPair.length).toBe(202);
    expect(checkMessageContent(overEmojiPair, emptyRules)).toEqual({
      kind: "error",
      code: "TOO_LONG",
    });
  });

  it("masks NG words while returning violation for DETECT_PATTERNS even when NG words also match", () => {
    const rules = parseModerationRules({
      NG_WORDS: "forbidden, line, 連絡先",
      DETECT_PATTERNS: "line\\s*id\\s*[:=]?\\s*[a-z0-9_]+",
    });

    expect(checkMessageContent("This is FORBIDDEN here", rules)).toEqual({
      kind: "allow",
      text: "This is ********* here",
    });
    expect(checkMessageContent("連絡先を教えて", rules)).toEqual({
      kind: "allow",
      text: "***を教えて",
    });
    expect(checkMessageContent("LINE ID: sample_99", rules)).toEqual({
      kind: "violation",
    });
    expect(checkMessageContent("forbidden LINE ID: sample_99", rules)).toEqual({
      kind: "violation",
    });
  });

  it("allows clean messages without modifying their text", () => {
    const rules = parseModerationRules({
      NG_WORDS: "forbidden",
      DETECT_PATTERNS: "https?://\\S+",
    });

    expect(checkMessageContent("  こんばんは、いい夜ですね  ", rules)).toEqual({
      kind: "allow",
      text: "  こんばんは、いい夜ですね  ",
    });
  });
});

describe("checkRateLimit", () => {
  it("allows 4 messages within 10 seconds, returns RATE_LIMIT on 5th and 6th, and VIOLATION on 3rd hit", () => {
    expect(RATE_LIMIT_WINDOW_MS).toBe(10_000);
    expect(RATE_LIMIT_THRESHOLD).toBe(5);
    expect(RATE_LIMIT_VIOLATION_THRESHOLD).toBe(3);

    let state = createRateLimitState();

    for (let i = 0; i < 4; i += 1) {
      const result = checkRateLimit(state, 1_000 + i * 1_000);
      expect(result.kind).toBe("allow");
      state = result.state;
    }

    const fifth = checkRateLimit(state, 5_000);
    expect(fifth).toEqual({
      kind: "error",
      code: "RATE_LIMIT",
      state: {
        timestamps: [1_000, 2_000, 3_000, 4_000],
        rateLimitHits: 1,
      },
    });
    state = fifth.state;

    const sixth = checkRateLimit(state, 6_000);
    expect(sixth).toEqual({
      kind: "error",
      code: "RATE_LIMIT",
      state: {
        timestamps: [1_000, 2_000, 3_000, 4_000],
        rateLimitHits: 2,
      },
    });
    state = sixth.state;

    const seventh = checkRateLimit(state, 7_000);
    expect(seventh).toEqual({
      kind: "violation",
      state: {
        timestamps: [1_000, 2_000, 3_000, 4_000],
        rateLimitHits: 3,
      },
    });
  });

  it("frees slots once 10 seconds elapse while accumulating rateLimitHits across the session", () => {
    let state = createRateLimitState();

    for (let i = 0; i < 4; i += 1) {
      state = checkRateLimit(state, 1_000 + i * 1_000).state;
    }

    const hit1 = checkRateLimit(state, 10_999);
    expect(hit1.kind).toBe("error");
    if (hit1.kind === "error") {
      expect(hit1.code).toBe("RATE_LIMIT");
    }
    state = hit1.state;

    const allowedAfterExpiry = checkRateLimit(state, 11_000);
    expect(allowedAfterExpiry).toEqual({
      kind: "allow",
      state: {
        timestamps: [2_000, 3_000, 4_000, 11_000],
        rateLimitHits: 1,
      },
    });
    state = allowedAfterExpiry.state;

    const hit2 = checkRateLimit(state, 11_500);
    expect(hit2.kind).toBe("error");
    state = hit2.state;

    const allowedLater = checkRateLimit(state, 30_000);
    expect(allowedLater).toEqual({
      kind: "allow",
      state: {
        timestamps: [30_000],
        rateLimitHits: 2,
      },
    });
    state = allowedLater.state;

    state = checkRateLimit(state, 31_000).state;
    state = checkRateLimit(state, 32_000).state;
    state = checkRateLimit(state, 33_000).state;

    const hit3 = checkRateLimit(state, 34_000);
    expect(hit3).toEqual({
      kind: "violation",
      state: {
        timestamps: [30_000, 31_000, 32_000, 33_000],
        rateLimitHits: 3,
      },
    });
  });

  it("does not mutate the previous RateLimitState", () => {
    const initial = createRateLimitState();
    const afterFirst = checkRateLimit(initial, 1_000);

    expect(initial).toEqual({ timestamps: [], rateLimitHits: 0 });
    expect(afterFirst.state).toEqual({ timestamps: [1_000], rateLimitHits: 0 });
  });
});
