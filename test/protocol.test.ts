import { describe, expect, it } from "vitest";
import {
  MAX_CLIENT_PAYLOAD_BYTES,
  parseClientMessage,
  type ServerMessage,
  serializeServerMessage,
} from "../src/protocol";

const textEncoder = new TextEncoder();

function makeMessagePayload(text: string): string {
  return JSON.stringify({ type: "message", text });
}

describe("parseClientMessage", () => {
  it("parses valid ping, leave, and message payloads and strips extra fields", () => {
    expect(parseClientMessage('{"type":"ping"}')).toEqual({ type: "ping" });
    expect(
      parseClientMessage('{"type":"ping","extra":123,"text":"x"}'),
    ).toEqual({ type: "ping" });

    expect(parseClientMessage('{"type":"leave"}')).toEqual({ type: "leave" });
    expect(parseClientMessage('{"type":"leave","reason":"manual"}')).toEqual({
      type: "leave",
    });

    expect(parseClientMessage('{"type":"message","text":"hello"}')).toEqual({
      type: "message",
      text: "hello",
    });
    expect(
      parseClientMessage('{"type":"message","text":"","ignored":true}'),
    ).toEqual({
      type: "message",
      text: "",
    });
  });

  it("rejects non-string inputs", () => {
    for (const input of [
      null,
      undefined,
      0,
      42,
      true,
      false,
      { type: "ping" },
      ["ping"],
      new ArrayBuffer(8),
      new Uint8Array([123, 125]),
    ]) {
      expect(parseClientMessage(input)).toBeNull();
    }
  });

  it("rejects malformed JSON and non-object JSON values", () => {
    for (const input of [
      "",
      "{",
      '{"type":',
      '{"type":"ping",}',
      "not json",
      "null",
      "true",
      "123",
      '"ping"',
      "[]",
      '[{"type":"ping"}]',
    ]) {
      expect(parseClientMessage(input)).toBeNull();
    }
  });

  it("rejects unknown message types and invalid message text fields", () => {
    for (const input of [
      "{}",
      '{"type":"pong"}',
      '{"type":"queued"}',
      '{"type":"unknown"}',
      '{"type":123}',
      '{"type":null}',
      '{"type":"message"}',
      '{"type":"message","text":null}',
      '{"type":"message","text":42}',
      '{"type":"message","text":true}',
      '{"type":"message","text":["hi"]}',
      '{"type":"message","text":{"value":"hi"}}',
    ]) {
      expect(parseClientMessage(input)).toBeNull();
    }
  });

  it("enforces the exact 2048-byte UTF-8 limit for ASCII and multi-byte payloads", () => {
    const overheadBytes = textEncoder.encode(makeMessagePayload("")).byteLength;
    const maxTextBytes = MAX_CLIENT_PAYLOAD_BYTES - overheadBytes;

    const exactAsciiText = "a".repeat(maxTextBytes);
    const exactAsciiPayload = makeMessagePayload(exactAsciiText);
    expect(textEncoder.encode(exactAsciiPayload).byteLength).toBe(
      MAX_CLIENT_PAYLOAD_BYTES,
    );
    expect(parseClientMessage(exactAsciiPayload)).toEqual({
      type: "message",
      text: exactAsciiText,
    });

    const overAsciiPayload = makeMessagePayload("a".repeat(maxTextBytes + 1));
    expect(textEncoder.encode(overAsciiPayload).byteLength).toBe(
      MAX_CLIENT_PAYLOAD_BYTES + 1,
    );
    expect(parseClientMessage(overAsciiPayload)).toBeNull();

    const jpRepeat = Math.floor(maxTextBytes / 3);
    const jpPad = "a".repeat(maxTextBytes - jpRepeat * 3);
    const exactUtf8Text = `${"あ".repeat(jpRepeat)}${jpPad}`;
    const exactUtf8Payload = makeMessagePayload(exactUtf8Text);
    expect(textEncoder.encode(exactUtf8Payload).byteLength).toBe(
      MAX_CLIENT_PAYLOAD_BYTES,
    );
    expect(parseClientMessage(exactUtf8Payload)).toEqual({
      type: "message",
      text: exactUtf8Text,
    });

    const overUtf8Payload = makeMessagePayload(`${exactUtf8Text}a`);
    expect(textEncoder.encode(overUtf8Payload).byteLength).toBe(
      MAX_CLIENT_PAYLOAD_BYTES + 1,
    );
    expect(parseClientMessage(overUtf8Payload)).toBeNull();

    const emojiRepeat = Math.floor(maxTextBytes / 4);
    const emojiPad = "a".repeat(maxTextBytes - emojiRepeat * 4);
    const exactEmojiText = `${"😀".repeat(emojiRepeat)}${emojiPad}`;
    const exactEmojiPayload = makeMessagePayload(exactEmojiText);
    expect(textEncoder.encode(exactEmojiPayload).byteLength).toBe(
      MAX_CLIENT_PAYLOAD_BYTES,
    );
    expect(parseClientMessage(exactEmojiPayload)).toEqual({
      type: "message",
      text: exactEmojiText,
    });

    const overEmojiPayload = makeMessagePayload(`${exactEmojiText}a`);
    expect(textEncoder.encode(overEmojiPayload).byteLength).toBe(
      MAX_CLIENT_PAYLOAD_BYTES + 1,
    );
    expect(parseClientMessage(overEmojiPayload)).toBeNull();
  });

  it("rejects oversized 10 KB and 1 MB payloads", () => {
    const tenKb = makeMessagePayload("x".repeat(10 * 1024));
    const oneMb = makeMessagePayload("x".repeat(1024 * 1024));

    expect(parseClientMessage(tenKb)).toBeNull();
    expect(parseClientMessage(oneMb)).toBeNull();
  });
});

describe("serializeServerMessage", () => {
  it.each<{ label: string; message: ServerMessage; expected: string }>([
    {
      label: "pong",
      message: { type: "pong" },
      expected: '{"type":"pong"}',
    },
    {
      label: "queued",
      message: { type: "queued" },
      expected: '{"type":"queued"}',
    },
    {
      label: "matched",
      message: { type: "matched", durationMs: 300_000 },
      expected: '{"type":"matched","durationMs":300000}',
    },
    {
      label: "matched with topic",
      message: {
        type: "matched",
        durationMs: 300_000,
        topic: "今日いちばんおいしかったものは？",
      },
      expected:
        '{"type":"matched","durationMs":300000,"topic":"今日いちばんおいしかったものは？"}',
    },
    {
      label: "message",
      message: { type: "message", text: "こんばんは" },
      expected: '{"type":"message","text":"こんばんは"}',
    },
    {
      label: "error RATE_LIMIT",
      message: { type: "error", code: "RATE_LIMIT" },
      expected: '{"type":"error","code":"RATE_LIMIT"}',
    },
    {
      label: "error TOO_LONG",
      message: { type: "error", code: "TOO_LONG" },
      expected: '{"type":"error","code":"TOO_LONG"}',
    },
    {
      label: "disconnected TIMEOUT",
      message: { type: "disconnected", reason: "TIMEOUT" },
      expected: '{"type":"disconnected","reason":"TIMEOUT"}',
    },
    {
      label: "disconnected PARTNER_LEFT",
      message: { type: "disconnected", reason: "PARTNER_LEFT" },
      expected: '{"type":"disconnected","reason":"PARTNER_LEFT"}',
    },
    {
      label: "disconnected SELF_LEFT",
      message: { type: "disconnected", reason: "SELF_LEFT" },
      expected: '{"type":"disconnected","reason":"SELF_LEFT"}',
    },
    {
      label: "disconnected VIOLATION",
      message: { type: "disconnected", reason: "VIOLATION" },
      expected: '{"type":"disconnected","reason":"VIOLATION"}',
    },
    {
      label: "disconnected CLOSED",
      message: { type: "disconnected", reason: "CLOSED" },
      expected: '{"type":"disconnected","reason":"CLOSED"}',
    },
  ])("serializes $label", ({ message, expected }) => {
    expect(serializeServerMessage(message)).toBe(expected);
  });
});
