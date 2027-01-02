import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHAT_DURATION_MS,
  ChatRoom,
  type ChatSocket,
  type ChatSocketPair,
  GHOST_SWEEP_INTERVAL_MS,
  GHOST_TIMEOUT_MS,
} from "../src/chat-room";
import { MAX_MESSAGE_LENGTH, RATE_LIMIT_WINDOW_MS } from "../src/moderation";

interface FakeChatSocketOptions {
  readonly initialReadyState?: number;
  readonly emitCloseOnClose?: boolean;
  readonly throwOnSend?: (raw: string, attempt: number) => boolean;
}

class FakeChatSocket implements ChatSocket {
  readyState: number;
  closeCalls = 0;
  readonly sentRaw: string[] = [];

  private readonly options: FakeChatSocketOptions;
  private readonly messageListeners: Array<
    (event: { readonly data: unknown }) => void
  > = [];
  private readonly closeListeners: Array<
    (event: { readonly data: unknown }) => void
  > = [];
  private readonly errorListeners: Array<
    (event: { readonly data: unknown }) => void
  > = [];

  constructor(options: FakeChatSocketOptions = {}) {
    this.readyState = options.initialReadyState ?? 1;
    this.options = options;
  }

  accept(): void {}

  send(message: string): void {
    const attempt = this.sentRaw.length + 1;
    if (this.options.throwOnSend?.(message, attempt)) {
      throw new Error("Simulated send failure");
    }
    this.sentRaw.push(message);
  }

  close(_code?: number, _reason?: string): void {
    this.closeCalls += 1;
    this.readyState = 3;
    if (this.options.emitCloseOnClose) {
      this.emitClose();
    }
  }

  addEventListener(
    type: "message",
    listener: (event: { readonly data: unknown }) => void,
  ): void;
  addEventListener(type: "close", listener: () => void): void;
  addEventListener(type: "error", listener: () => void): void;
  addEventListener(
    type: "message" | "close" | "error",
    listener: (event: { readonly data: unknown }) => void,
  ): void {
    switch (type) {
      case "message":
        this.messageListeners.push(listener);
        return;
      case "close":
        this.closeListeners.push(listener);
        return;
      case "error":
        this.errorListeners.push(listener);
        return;
    }
  }

  emitMessage(data: unknown): void {
    for (const listener of this.messageListeners) {
      listener({ data });
    }
  }

  emitClose(): void {
    this.readyState = 3;
    for (const listener of this.closeListeners) {
      listener({ data: undefined });
    }
  }

  get sentMessages(): unknown[] {
    return this.sentRaw.map((raw): unknown => JSON.parse(raw));
  }
}

function createWsRequest(): Request {
  return new Request("https://yoru5.example/ws", {
    headers: { Upgrade: "websocket" },
  });
}

const TEST_TOPIC = "今日いちばんおいしかったものは？";

function createGuardHarness(env?: {
  readonly MAX_CONNECTIONS?: string;
  readonly NG_WORDS?: string;
  readonly DETECT_PATTERNS?: string;
  readonly DEV_BYPASS_HOURS?: string;
}) {
  const sockets: FakeChatSocket[] = [];
  const nextOptions: FakeChatSocketOptions[] = [];
  let idCounter = 0;

  const room = new ChatRoom(undefined, env ?? { DEV_BYPASS_HOURS: "true" }, {
    createSocketPair: (): ChatSocketPair => {
      const socket = new FakeChatSocket(nextOptions.shift());
      sockets.push(socket);
      return {
        server: socket,
        response: new Response(null, { status: 200 }),
      };
    },
    createId: () => {
      idCounter += 1;
      return `session-${idCounter}`;
    },
    pickTopic: () => TEST_TOPIC,
  });

  function connect(socketOptions?: FakeChatSocketOptions) {
    if (socketOptions !== undefined) {
      nextOptions.push(socketOptions);
    }
    const previousCount = sockets.length;
    const response = room.fetch(createWsRequest());
    const socket =
      sockets.length > previousCount ? sockets[previousCount] : undefined;
    return { response, socket };
  }

  function connectSocket(
    socketOptions?: FakeChatSocketOptions,
  ): FakeChatSocket {
    const { response, socket } = connect(socketOptions);
    expect(response.status).toBe(200);
    if (socket === undefined) {
      throw new Error("Expected connected FakeChatSocket");
    }
    return socket;
  }

  return { room, sockets, connect, connectSocket };
}

function advanceWithKeepalive(
  totalMs: number,
  sockets: readonly FakeChatSocket[],
  intervalMs = 15_000,
): void {
  let remaining = totalMs;
  while (remaining > 0) {
    const step = Math.min(intervalMs, remaining);
    vi.advanceTimersByTime(step);
    remaining -= step;
    if (remaining > 0 || step === intervalMs) {
      for (const socket of sockets) {
        if (socket.readyState === 1) {
          socket.emitMessage(JSON.stringify({ type: "ping" }));
        }
      }
    }
  }
}

function sendJson(socket: FakeChatSocket, payload: unknown): void {
  socket.emitMessage(JSON.stringify(payload));
}

describe("ChatRoom timers and moderation guards", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-01-01T23:10:00+09:00"));
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  describe("5-minute match timeout", () => {
    it("disconnects both peers with TIMEOUT at 300s, frees slots, and stops timers", () => {
      const { connect, connectSocket } = createGuardHarness({
        MAX_CONNECTIONS: "2",
        DEV_BYPASS_HOURS: "true",
      });

      const alice = connectSocket();
      const bob = connectSocket();

      advanceWithKeepalive(CHAT_DURATION_MS - 1, [alice, bob]);
      expect(alice.closeCalls).toBe(0);
      expect(bob.closeCalls).toBe(0);

      sendJson(alice, { type: "message", text: "last second" });
      expect(bob.sentMessages.at(-1)).toEqual({
        type: "message",
        text: "last second",
      });

      vi.advanceTimersByTime(1);

      expect(alice.sentMessages.at(-1)).toEqual({
        type: "disconnected",
        reason: "TIMEOUT",
      });
      expect(bob.sentMessages.at(-1)).toEqual({
        type: "disconnected",
        reason: "TIMEOUT",
      });
      expect(alice.closeCalls).toBe(1);
      expect(bob.closeCalls).toBe(1);
      expect(vi.getTimerCount()).toBe(0);

      const third = connect();
      const fourth = connect();
      expect(third.response.status).toBe(200);
      expect(fourth.response.status).toBe(200);
    });

    it("cancels the match timer on early leave so later sessions are unaffected", () => {
      const { connectSocket } = createGuardHarness({
        MAX_CONNECTIONS: "2",
        DEV_BYPASS_HOURS: "true",
      });

      const alice = connectSocket();
      const bob = connectSocket();

      vi.advanceTimersByTime(10_000);
      sendJson(alice, { type: "leave" });

      expect(alice.sentMessages.at(-1)).toEqual({
        type: "disconnected",
        reason: "SELF_LEFT",
      });
      expect(bob.sentMessages.at(-1)).toEqual({
        type: "disconnected",
        reason: "PARTNER_LEFT",
      });
      expect(vi.getTimerCount()).toBe(0);

      const aliceCountAfterLeave = alice.sentMessages.length;
      const bobCountAfterLeave = bob.sentMessages.length;

      const charlie = connectSocket();
      const dave = connectSocket();

      advanceWithKeepalive(CHAT_DURATION_MS - 10_000, [charlie, dave]);
      expect(alice.sentMessages).toHaveLength(aliceCountAfterLeave);
      expect(bob.sentMessages).toHaveLength(bobCountAfterLeave);
      expect(alice.closeCalls).toBe(1);
      expect(bob.closeCalls).toBe(1);
      expect(charlie.closeCalls).toBe(0);
      expect(dave.closeCalls).toBe(0);

      advanceWithKeepalive(10_000, [charlie, dave]);
      expect(charlie.sentMessages.at(-1)).toEqual({
        type: "disconnected",
        reason: "TIMEOUT",
      });
      expect(dave.sentMessages.at(-1)).toEqual({
        type: "disconnected",
        reason: "TIMEOUT",
      });
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe("ping/pong and ghost sweep", () => {
    it("replies pong and refreshes liveness past 30s in both QUEUED and CHATTING", () => {
      const { connectSocket } = createGuardHarness({
        DEV_BYPASS_HOURS: "true",
      });

      const alice = connectSocket();

      vi.advanceTimersByTime(15_000);
      sendJson(alice, { type: "ping" });
      vi.advanceTimersByTime(15_000);
      sendJson(alice, { type: "ping" });
      vi.advanceTimersByTime(15_000);

      expect(alice.closeCalls).toBe(0);
      expect(alice.sentMessages).toEqual([
        { type: "queued" },
        { type: "pong" },
        { type: "pong" },
      ]);

      const bob = connectSocket();

      vi.advanceTimersByTime(10_000);
      sendJson(alice, { type: "ping" });
      sendJson(bob, { type: "ping" });
      vi.advanceTimersByTime(25_000);

      expect(alice.closeCalls).toBe(0);
      expect(bob.closeCalls).toBe(0);
      expect(alice.sentMessages.at(-1)).toEqual({ type: "pong" });
      expect(bob.sentMessages.at(-1)).toEqual({ type: "pong" });
    });

    it("drops a QUEUED ghost after 30s without ping, frees slot, and stops timers", () => {
      const { connect, connectSocket } = createGuardHarness({
        MAX_CONNECTIONS: "1",
        DEV_BYPASS_HOURS: "true",
      });

      const ghost = connectSocket();

      vi.advanceTimersByTime(GHOST_TIMEOUT_MS - GHOST_SWEEP_INTERVAL_MS);
      expect(ghost.closeCalls).toBe(0);

      vi.advanceTimersByTime(GHOST_SWEEP_INTERVAL_MS);
      expect(ghost.closeCalls).toBe(1);
      expect(ghost.sentMessages).toEqual([{ type: "queued" }]);
      expect(vi.getTimerCount()).toBe(0);

      const next = connect();
      expect(next.response.status).toBe(200);
      expect(next.socket?.sentMessages).toEqual([{ type: "queued" }]);
    });

    it("drops a CHATTING ghost after 30s without ping and notifies partner with PARTNER_LEFT", () => {
      const { connect, connectSocket } = createGuardHarness({
        MAX_CONNECTIONS: "2",
        DEV_BYPASS_HOURS: "true",
      });

      const alice = connectSocket();
      const bob = connectSocket();

      vi.advanceTimersByTime(15_000);
      sendJson(bob, { type: "ping" });

      vi.advanceTimersByTime(15_000);

      expect(alice.closeCalls).toBe(1);
      expect(alice.sentMessages).toEqual([
        { type: "queued" },
        { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
      ]);
      expect(bob.closeCalls).toBe(1);
      expect(bob.sentMessages).toEqual([
        { type: "queued" },
        { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
        { type: "pong" },
        { type: "disconnected", reason: "PARTNER_LEFT" },
      ]);
      expect(vi.getTimerCount()).toBe(0);

      expect(connect().response.status).toBe(200);
      expect(connect().response.status).toBe(200);
    });

    it("terminates cleanly when sending pong fails in QUEUED or CHATTING", () => {
      const queuedHarness = createGuardHarness({
        MAX_CONNECTIONS: "1",
        DEV_BYPASS_HOURS: "true",
      });
      const solo = queuedHarness.connectSocket({
        throwOnSend: (raw) => raw.includes('"type":"pong"'),
      });

      sendJson(solo, { type: "ping" });
      expect(solo.closeCalls).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(queuedHarness.connect().response.status).toBe(200);
      queuedHarness.sockets.at(-1)?.emitClose();
      expect(vi.getTimerCount()).toBe(0);

      const { connectSocket } = createGuardHarness({
        MAX_CONNECTIONS: "2",
        DEV_BYPASS_HOURS: "true",
      });

      const alice = connectSocket({
        throwOnSend: (raw) => raw.includes('"type":"pong"'),
      });
      const bob = connectSocket();

      sendJson(alice, { type: "ping" });

      expect(alice.closeCalls).toBe(1);
      expect(bob.closeCalls).toBe(1);
      expect(bob.sentMessages.at(-1)).toEqual({
        type: "disconnected",
        reason: "PARTNER_LEFT",
      });
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe("operating-hours sweeps", () => {
    it("closes only QUEUED sessions with CLOSED at 23:55 JST while CHATTING continues", () => {
      vi.setSystemTime(Date.parse("2026-01-01T23:54:00+09:00"));
      const { connectSocket } = createGuardHarness({});

      const alice = connectSocket();
      const bob = connectSocket();
      const charlie = connectSocket();

      advanceWithKeepalive(59_000, [alice, bob, charlie]);
      expect(charlie.closeCalls).toBe(0);

      vi.advanceTimersByTime(1_000);

      expect(charlie.sentMessages.at(-1)).toEqual({
        type: "disconnected",
        reason: "CLOSED",
      });
      expect(charlie.closeCalls).toBe(1);
      expect(alice.closeCalls).toBe(0);
      expect(bob.closeCalls).toBe(0);

      sendJson(alice, { type: "message", text: "still chatting after 23:55" });
      expect(bob.sentMessages.at(-1)).toEqual({
        type: "message",
        text: "still chatting after 23:55",
      });
    });

    it("rejects connections outside 23:00-23:55 JST with 403 when DEV_BYPASS_HOURS is unset", async () => {
      const closedTimes = [
        Date.parse("2026-01-01T22:59:59.999+09:00"),
        Date.parse("2026-01-01T23:55:00.000+09:00"),
        Date.parse("2026-01-01T23:58:00.000+09:00"),
      ];

      for (const closedAt of closedTimes) {
        vi.setSystemTime(closedAt);
        const { connect, sockets } = createGuardHarness({});

        const { response, socket } = connect();

        expect(response.status).toBe(403);
        expect(await response.text()).toBe("Forbidden");
        expect(socket).toBeUndefined();
        expect(sockets).toHaveLength(0);
        expect(vi.getTimerCount()).toBe(0);
      }
    });

    it("allows connections outside 23:00-23:55 JST when DEV_BYPASS_HOURS is true", () => {
      const closedTimes = [
        Date.parse("2026-01-01T22:59:59.999+09:00"),
        Date.parse("2026-01-01T23:55:00.000+09:00"),
        Date.parse("2026-01-01T23:58:00.000+09:00"),
      ];

      for (const closedAt of closedTimes) {
        vi.setSystemTime(closedAt);
        const { connect, sockets } = createGuardHarness({
          DEV_BYPASS_HOURS: "true",
        });

        const { response, socket } = connect();

        expect(response.status).toBe(200);
        expect(socket).toBeDefined();
        expect(sockets).toHaveLength(1);
        expect(socket?.sentMessages).toEqual([{ type: "queued" }]);

        socket?.emitClose();
        expect(vi.getTimerCount()).toBe(0);
      }
    });

    it("closes CHATTING sessions with CLOSED at 24:00 JST and stops all timers", () => {
      vi.setSystemTime(Date.parse("2026-01-01T23:54:00+09:00"));
      const { connectSocket } = createGuardHarness({});

      const alice = connectSocket();
      const bob = connectSocket();

      advanceWithKeepalive(120_000, [alice, bob]);
      expect(alice.closeCalls).toBe(0);
      expect(bob.closeCalls).toBe(0);

      // Simulate clock skew where a later pair matches with <5m left on the 24:00 close timer.
      vi.setSystemTime(Date.parse("2026-01-01T23:54:00+09:00"));
      const charlie = connectSocket();
      const dave = connectSocket();
      sendJson(alice, { type: "leave" });

      advanceWithKeepalive(239_000, [charlie, dave]);
      expect(charlie.closeCalls).toBe(0);
      expect(dave.closeCalls).toBe(0);

      vi.advanceTimersByTime(1_000);

      expect(charlie.sentMessages.at(-1)).toEqual({
        type: "disconnected",
        reason: "CLOSED",
      });
      expect(dave.sentMessages.at(-1)).toEqual({
        type: "disconnected",
        reason: "CLOSED",
      });
      expect(charlie.closeCalls).toBe(1);
      expect(dave.closeCalls).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("skips 23:55 and 24:00 CLOSED sweeps when DEV_BYPASS_HOURS is true", () => {
      vi.setSystemTime(Date.parse("2026-01-01T23:54:00+09:00"));
      const { connectSocket } = createGuardHarness({
        DEV_BYPASS_HOURS: "true",
      });

      const alice = connectSocket();
      const bob = connectSocket();
      const charlie = connectSocket();

      advanceWithKeepalive(60_000, [alice, bob, charlie]);
      expect(charlie.closeCalls).toBe(0);
      expect(alice.closeCalls).toBe(0);
      expect(bob.closeCalls).toBe(0);

      advanceWithKeepalive(CHAT_DURATION_MS - 60_000, [alice, bob, charlie]);
      expect(alice.sentMessages.at(-1)).toEqual({
        type: "disconnected",
        reason: "TIMEOUT",
      });
      expect(bob.sentMessages.at(-1)).toEqual({
        type: "disconnected",
        reason: "TIMEOUT",
      });
      expect(charlie.closeCalls).toBe(0);

      const dave = connectSocket();

      advanceWithKeepalive(120_000, [charlie, dave]);
      expect(charlie.closeCalls).toBe(0);
      expect(dave.closeCalls).toBe(0);

      sendJson(charlie, { type: "message", text: "past midnight" });
      expect(dave.sentMessages.at(-1)).toEqual({
        type: "message",
        text: "past midnight",
      });
    });
  });

  describe("content moderation in CHATTING", () => {
    it("silently ignores empty, whitespace-only, and control-character messages without consuming rate limit", () => {
      const { connectSocket } = createGuardHarness({
        DEV_BYPASS_HOURS: "true",
      });

      const alice = connectSocket();
      const bob = connectSocket();

      for (const ignored of [
        "",
        "   ",
        "line1\nline2",
        "line1\rline2",
        "col1\tcol2",
        "null\0byte",
        "del\x7fchar",
      ]) {
        sendJson(alice, { type: "message", text: ignored });
      }

      expect(alice.sentMessages).toEqual([
        { type: "queued" },
        { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
      ]);
      expect(bob.sentMessages).toEqual([
        { type: "queued" },
        { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
      ]);
      expect(alice.closeCalls).toBe(0);
      expect(bob.closeCalls).toBe(0);

      for (let i = 1; i <= 4; i += 1) {
        sendJson(alice, { type: "message", text: `valid-${i}` });
      }

      expect(bob.sentMessages.slice(2)).toEqual([
        { type: "message", text: "valid-1" },
        { type: "message", text: "valid-2" },
        { type: "message", text: "valid-3" },
        { type: "message", text: "valid-4" },
      ]);
    });

    it("allows 200 UTF-16 code units and returns TOO_LONG for 201 while keeping connection open", () => {
      const { connectSocket } = createGuardHarness({
        DEV_BYPASS_HOURS: "true",
      });

      const alice = connectSocket();
      const bob = connectSocket();

      const exact200 = "a".repeat(MAX_MESSAGE_LENGTH);
      const exact200Emoji = "😀".repeat(MAX_MESSAGE_LENGTH / 2);
      const tooLong201 = "a".repeat(MAX_MESSAGE_LENGTH + 1);

      sendJson(alice, { type: "message", text: exact200 });
      sendJson(alice, { type: "message", text: exact200Emoji });
      sendJson(alice, { type: "message", text: tooLong201 });
      sendJson(alice, { type: "message", text: "after too long" });

      expect(alice.closeCalls).toBe(0);
      expect(bob.closeCalls).toBe(0);
      expect(alice.sentMessages).toEqual([
        { type: "queued" },
        { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
        { type: "error", code: "TOO_LONG" },
      ]);
      expect(bob.sentMessages).toEqual([
        { type: "queued" },
        { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
        { type: "message", text: exact200 },
        { type: "message", text: exact200Emoji },
        { type: "message", text: "after too long" },
      ]);
    });

    it("masks NG_WORDS on partner delivery while keeping sessions and timers active", () => {
      const { connectSocket } = createGuardHarness({
        MAX_CONNECTIONS: "2",
        DEV_BYPASS_HOURS: "true",
        NG_WORDS: "BadWord, くそ",
        DETECT_PATTERNS: "https?://\\S+\n@[a-z0-9_]+",
      });

      const alice = connectSocket();
      const bob = connectSocket();

      sendJson(alice, { type: "message", text: "hello bAdWoRd やくそく" });

      expect(alice.sentMessages).toEqual([
        { type: "queued" },
        { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
      ]);
      expect(bob.sentMessages).toEqual([
        { type: "queued" },
        { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
        { type: "message", text: "hello ******* や**く" },
      ]);
      expect(alice.closeCalls).toBe(0);
      expect(bob.closeCalls).toBe(0);
      expect(alice.readyState).toBe(1);
      expect(bob.readyState).toBe(1);
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      sendJson(bob, { type: "message", text: "still connected" });
      expect(alice.sentMessages).toEqual([
        { type: "queued" },
        { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
        { type: "message", text: "still connected" },
      ]);
    });

    it("terminates sender with VIOLATION and partner with PARTNER_LEFT on DETECT_PATTERNS", () => {
      const { connectSocket } = createGuardHarness({
        MAX_CONNECTIONS: "2",
        DEV_BYPASS_HOURS: "true",
        NG_WORDS: "BadWord, example",
        DETECT_PATTERNS: "[unclosed(\nhttps?://\\S+\n@[a-z0-9_]+",
      });

      const alice = connectSocket();
      const bob = connectSocket();

      sendJson(alice, { type: "message", text: "dm me @example_id" });

      expect(alice.sentMessages).toEqual([
        { type: "queued" },
        { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
        { type: "disconnected", reason: "VIOLATION" },
      ]);
      expect(bob.sentMessages).toEqual([
        { type: "queued" },
        { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
        { type: "disconnected", reason: "PARTNER_LEFT" },
      ]);
      expect(alice.closeCalls).toBe(1);
      expect(bob.closeCalls).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe("rate limiting in CHATTING", () => {
    it("allows 4 messages in 10s, returns RATE_LIMIT on 5th and 6th, and VIOLATION on 7th", () => {
      const { connect, connectSocket } = createGuardHarness({
        MAX_CONNECTIONS: "2",
        DEV_BYPASS_HOURS: "true",
      });

      const alice = connectSocket();
      const bob = connectSocket();

      for (let i = 1; i <= 4; i += 1) {
        sendJson(alice, { type: "message", text: `msg-${i}` });
      }
      sendJson(alice, { type: "message", text: "msg-5" });
      sendJson(alice, { type: "message", text: "msg-6" });

      expect(alice.closeCalls).toBe(0);
      expect(bob.closeCalls).toBe(0);
      expect(alice.sentMessages).toEqual([
        { type: "queued" },
        { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
        { type: "error", code: "RATE_LIMIT" },
        { type: "error", code: "RATE_LIMIT" },
      ]);
      expect(bob.sentMessages).toEqual([
        { type: "queued" },
        { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
        { type: "message", text: "msg-1" },
        { type: "message", text: "msg-2" },
        { type: "message", text: "msg-3" },
        { type: "message", text: "msg-4" },
      ]);

      sendJson(alice, { type: "message", text: "msg-7" });

      expect(alice.sentMessages.at(-1)).toEqual({
        type: "disconnected",
        reason: "VIOLATION",
      });
      expect(bob.sentMessages).toEqual([
        { type: "queued" },
        { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
        { type: "message", text: "msg-1" },
        { type: "message", text: "msg-2" },
        { type: "message", text: "msg-3" },
        { type: "message", text: "msg-4" },
        { type: "disconnected", reason: "PARTNER_LEFT" },
      ]);
      expect(alice.closeCalls).toBe(1);
      expect(bob.closeCalls).toBe(1);
      expect(vi.getTimerCount()).toBe(0);

      expect(connect().response.status).toBe(200);
      expect(connect().response.status).toBe(200);
    });

    it("resets the 10s window after expiry while retaining prior rateLimitHits within the session", () => {
      const { connectSocket } = createGuardHarness({
        DEV_BYPASS_HOURS: "true",
      });

      const alice = connectSocket();
      const bob = connectSocket();

      for (let i = 1; i <= 4; i += 1) {
        sendJson(alice, { type: "message", text: `first-${i}` });
      }
      sendJson(alice, { type: "message", text: "hit-1" });
      sendJson(alice, { type: "message", text: "hit-2" });

      expect(alice.sentMessages.slice(2)).toEqual([
        { type: "error", code: "RATE_LIMIT" },
        { type: "error", code: "RATE_LIMIT" },
      ]);
      expect(alice.closeCalls).toBe(0);

      vi.advanceTimersByTime(RATE_LIMIT_WINDOW_MS);

      for (let i = 1; i <= 4; i += 1) {
        sendJson(alice, { type: "message", text: `second-${i}` });
      }

      expect(alice.closeCalls).toBe(0);
      expect(bob.sentMessages.slice(2)).toEqual([
        { type: "message", text: "first-1" },
        { type: "message", text: "first-2" },
        { type: "message", text: "first-3" },
        { type: "message", text: "first-4" },
        { type: "message", text: "second-1" },
        { type: "message", text: "second-2" },
        { type: "message", text: "second-3" },
        { type: "message", text: "second-4" },
      ]);

      sendJson(alice, { type: "message", text: "hit-3" });

      expect(alice.sentMessages.at(-1)).toEqual({
        type: "disconnected",
        reason: "VIOLATION",
      });
      expect(bob.sentMessages.at(-1)).toEqual({
        type: "disconnected",
        reason: "PARTNER_LEFT",
      });
      expect(alice.closeCalls).toBe(1);
      expect(bob.closeCalls).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
