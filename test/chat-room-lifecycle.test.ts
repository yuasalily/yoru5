import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHAT_DURATION_MS,
  ChatRoom,
  type ChatSocket,
  type ChatSocketPair,
} from "../src/chat-room";
import { DEFAULT_MAX_CONNECTIONS } from "../src/env";
import { MAX_CLIENT_PAYLOAD_BYTES } from "../src/protocol";
import { pickRandomTopic, TALK_TOPICS } from "../src/topics";

interface FakeChatSocketOptions {
  readonly initialReadyState?: number;
  readonly emitCloseOnClose?: boolean;
  readonly throwOnSend?: (raw: string, attempt: number) => boolean;
  readonly onSend?: (raw: string, socket: FakeChatSocket) => void;
}

class FakeChatSocket implements ChatSocket {
  readyState: number;
  accepted = false;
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

  accept(): void {
    this.accepted = true;
  }

  send(message: string): void {
    const attempt = this.sentRaw.length + 1;
    if (this.options.throwOnSend?.(message, attempt)) {
      throw new Error("Simulated send failure");
    }
    this.sentRaw.push(message);
    this.options.onSend?.(message, this);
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

  emitError(): void {
    for (const listener of this.errorListeners) {
      listener({ data: undefined });
    }
  }

  get sentMessages(): unknown[] {
    return this.sentRaw.map((raw): unknown => JSON.parse(raw));
  }
}

function createWsRequest(upgrade: string | null = "websocket"): Request {
  const headers = new Headers();
  if (upgrade !== null) {
    headers.set("Upgrade", upgrade);
  }
  return new Request("https://yoru5.example/ws", { headers });
}

const activeSockets: FakeChatSocket[] = [];

const TEST_TOPIC = "今日いちばんおいしかったものは？";

function createTestHarness(options?: {
  readonly maxConnections?: string;
  readonly socketOptions?: FakeChatSocketOptions;
  readonly pickTopic?: () => string;
}) {
  const sockets: FakeChatSocket[] = [];
  const nextOptions: FakeChatSocketOptions[] = [];
  let idCounter = 0;

  const createSocketPair = vi.fn((): ChatSocketPair => {
    const socket = new FakeChatSocket(
      nextOptions.shift() ?? options?.socketOptions,
    );
    sockets.push(socket);
    activeSockets.push(socket);
    return {
      server: socket,
      response: new Response(null, { status: 200 }),
    };
  });

  const room = new ChatRoom(
    undefined,
    {
      DEV_BYPASS_HOURS: "true",
      ...(options?.maxConnections === undefined
        ? {}
        : { MAX_CONNECTIONS: options.maxConnections }),
    },
    {
      createSocketPair,
      createId: () => {
        idCounter += 1;
        return `session-${idCounter}`;
      },
      pickTopic: options?.pickTopic ?? (() => TEST_TOPIC),
    },
  );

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

  return { room, sockets, createSocketPair, connect };
}

describe("ChatRoom lifecycle and matching", () => {
  afterEach(() => {
    while (activeSockets.length > 0) {
      activeSockets.pop()?.emitClose();
    }
  });
  it("returns 426 with Upgrade header for non-WebSocket requests", async () => {
    const { room, createSocketPair } = createTestHarness();

    const missingUpgrade = room.fetch(createWsRequest(null));
    expect(missingUpgrade.status).toBe(426);
    expect(missingUpgrade.headers.get("Upgrade")).toBe("websocket");
    expect(await missingUpgrade.text()).toBe("Upgrade Required");

    const wrongUpgrade = room.fetch(createWsRequest("h2c"));
    expect(wrongUpgrade.status).toBe(426);
    expect(wrongUpgrade.headers.get("Upgrade")).toBe("websocket");

    expect(createSocketPair).not.toHaveBeenCalled();

    const mixedCaseUpgrade = room.fetch(createWsRequest("WebSocket"));
    expect(mixedCaseUpgrade.status).toBe(200);
    expect(createSocketPair).toHaveBeenCalledTimes(1);
  });

  it("enforces MAX_CONNECTIONS and default 500 limit with 503", async () => {
    const limited = createTestHarness({ maxConnections: "2" });

    const first = limited.connect();
    const second = limited.connect();
    expect(first.response.status).toBe(200);
    expect(second.response.status).toBe(200);
    expect(limited.createSocketPair).toHaveBeenCalledTimes(2);

    const rejected = limited.connect();
    expect(rejected.response.status).toBe(503);
    expect(await rejected.response.text()).toBe("Service Unavailable");
    expect(rejected.socket).toBeUndefined();
    expect(limited.createSocketPair).toHaveBeenCalledTimes(2);

    const defaultRoom = createTestHarness();
    for (let i = 0; i < DEFAULT_MAX_CONNECTIONS; i += 1) {
      expect(defaultRoom.connect().response.status).toBe(200);
    }
    expect(defaultRoom.createSocketPair).toHaveBeenCalledTimes(
      DEFAULT_MAX_CONNECTIONS,
    );

    const overDefault = defaultRoom.connect();
    expect(overDefault.response.status).toBe(503);
    expect(defaultRoom.createSocketPair).toHaveBeenCalledTimes(
      DEFAULT_MAX_CONNECTIONS,
    );
  });

  it("keeps a single client queued, ignores message, and replies pong to ping", () => {
    const { connect } = createTestHarness();
    const { socket: alice } = connect();

    expect(alice).toBeDefined();
    expect(alice?.accepted).toBe(true);
    expect(alice?.sentMessages).toEqual([{ type: "queued" }]);

    alice?.emitMessage(JSON.stringify({ type: "message", text: "anyone?" }));
    alice?.emitMessage(JSON.stringify({ type: "ping" }));

    expect(alice?.sentMessages).toEqual([{ type: "queued" }, { type: "pong" }]);
    expect(alice?.closeCalls).toBe(0);
  });

  it("matches pairs in FIFO order and relays messages bidirectionally", () => {
    const { connect } = createTestHarness();

    const { socket: alice } = connect();
    let charlie: FakeChatSocket | undefined;
    const { socket: bob } = connect({
      onSend: (raw) => {
        if (raw === JSON.stringify({ type: "queued" }) && !charlie) {
          charlie = connect().socket;
        }
      },
    });

    expect(alice?.sentMessages).toEqual([
      { type: "queued" },
      { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
    ]);
    expect(bob?.sentMessages).toEqual([
      { type: "queued" },
      { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
    ]);
    expect(charlie?.sentMessages).toEqual([{ type: "queued" }]);

    alice?.emitMessage(JSON.stringify({ type: "message", text: "hello bob" }));
    bob?.emitMessage(JSON.stringify({ type: "message", text: "hi alice" }));
    alice?.emitMessage(JSON.stringify({ type: "ping" }));

    expect(bob?.sentMessages).toEqual([
      { type: "queued" },
      { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
      { type: "message", text: "hello bob" },
    ]);
    expect(alice?.sentMessages).toEqual([
      { type: "queued" },
      { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
      { type: "message", text: "hi alice" },
      { type: "pong" },
    ]);
    expect(charlie?.sentMessages).toEqual([{ type: "queued" }]);

    const { socket: dave } = connect();
    expect(charlie?.sentMessages).toEqual([
      { type: "queued" },
      { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
    ]);
    expect(dave?.sentMessages).toEqual([
      { type: "queued" },
      { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
    ]);

    charlie?.emitMessage(
      JSON.stringify({ type: "message", text: "hello dave" }),
    );
    expect(dave?.sentMessages).toEqual([
      { type: "queued" },
      { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
      { type: "message", text: "hello dave" },
    ]);
    expect(alice?.sentMessages).toHaveLength(4);
    expect(bob?.sentMessages).toHaveLength(3);
  });

  it("ignores malformed, non-string, unknown, and oversized payloads", () => {
    const { connect } = createTestHarness();
    const { socket: alice } = connect();
    const { socket: bob } = connect();

    const oversized = JSON.stringify({
      type: "message",
      text: "a".repeat(MAX_CLIENT_PAYLOAD_BYTES),
    });

    for (const invalidPayload of [
      "{not json",
      new Uint8Array([1, 2, 3]),
      123,
      null,
      JSON.stringify({ type: "pong" }),
      JSON.stringify({ type: "unknown" }),
      JSON.stringify({ type: "message", text: 42 }),
      oversized,
    ]) {
      alice?.emitMessage(invalidPayload);
    }

    expect(alice?.closeCalls).toBe(0);
    expect(bob?.closeCalls).toBe(0);
    expect(bob?.sentMessages).toEqual([
      { type: "queued" },
      { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
    ]);

    alice?.emitMessage(
      JSON.stringify({ type: "message", text: "still alive" }),
    );
    expect(bob?.sentMessages).toEqual([
      { type: "queued" },
      { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
      { type: "message", text: "still alive" },
    ]);
  });

  it("skips silently closed queued sockets, frees slots, and matches live", () => {
    const { connect } = createTestHarness({ maxConnections: "2" });

    const { socket: ghost } = connect();
    expect(ghost?.sentMessages).toEqual([{ type: "queued" }]);

    if (ghost) {
      ghost.readyState = 3;
    }

    const { response: bobResponse, socket: bob } = connect();
    expect(bobResponse.status).toBe(200);
    expect(ghost?.closeCalls).toBe(1);
    expect(ghost?.sentMessages).toEqual([{ type: "queued" }]);
    expect(bob?.sentMessages).toEqual([{ type: "queued" }]);

    const { response: charlieResponse, socket: charlie } = connect();
    expect(charlieResponse.status).toBe(200);
    expect(bob?.sentMessages).toEqual([
      { type: "queued" },
      { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
    ]);
    expect(charlie?.sentMessages).toEqual([
      { type: "queued" },
      { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
    ]);

    bob?.emitMessage(JSON.stringify({ type: "message", text: "hi charlie" }));
    expect(charlie?.sentMessages).toEqual([
      { type: "queued" },
      { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
      { type: "message", text: "hi charlie" },
    ]);
  });

  it("re-queues the first client if the second drops before matching", () => {
    const { connect } = createTestHarness({ maxConnections: "2" });

    const { socket: alice } = connect();
    const { socket: dropping } = connect({
      onSend: (_raw, socket) => {
        socket.readyState = 3;
      },
    });

    expect(dropping?.closeCalls).toBe(1);
    expect(dropping?.sentMessages).toEqual([{ type: "queued" }]);
    expect(alice?.sentMessages).toEqual([{ type: "queued" }]);
    expect(alice?.closeCalls).toBe(0);

    const { response: charlieResponse, socket: charlie } = connect();
    expect(charlieResponse.status).toBe(200);
    expect(alice?.sentMessages).toEqual([
      { type: "queued" },
      { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
    ]);
    expect(charlie?.sentMessages).toEqual([
      { type: "queued" },
      { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
    ]);
  });

  it("cleans up immediately when initial queued send fails", () => {
    const { connect } = createTestHarness({ maxConnections: "1" });

    const failed = connect({
      throwOnSend: () => true,
    });
    expect(failed.response.status).toBe(200);
    expect(failed.socket?.closeCalls).toBe(1);

    const next = connect();
    expect(next.response.status).toBe(200);
    expect(next.socket?.sentMessages).toEqual([{ type: "queued" }]);
  });

  it("handles leave while queued and frees the slot", () => {
    const { connect } = createTestHarness({ maxConnections: "1" });

    const { socket: alice } = connect();
    alice?.emitMessage(JSON.stringify({ type: "leave" }));

    expect(alice?.sentMessages).toEqual([
      { type: "queued" },
      { type: "disconnected", reason: "SELF_LEFT" },
    ]);
    expect(alice?.closeCalls).toBe(1);

    const { response: bobResponse, socket: bob } = connect();
    expect(bobResponse.status).toBe(200);
    expect(bob?.sentMessages).toEqual([{ type: "queued" }]);
    expect(bob?.closeCalls).toBe(0);
  });

  it("handles leave while chatting and frees both slots", () => {
    const { connect } = createTestHarness({
      maxConnections: "2",
      socketOptions: { emitCloseOnClose: true },
    });

    const { socket: alice } = connect();
    const { socket: bob } = connect();

    alice?.emitMessage(JSON.stringify({ type: "leave" }));

    expect(alice?.sentMessages).toEqual([
      { type: "queued" },
      { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
      { type: "disconnected", reason: "SELF_LEFT" },
    ]);
    expect(bob?.sentMessages).toEqual([
      { type: "queued" },
      { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
      { type: "disconnected", reason: "PARTNER_LEFT" },
    ]);
    expect(alice?.closeCalls).toBe(1);
    expect(bob?.closeCalls).toBe(1);

    const third = connect();
    const fourth = connect();
    expect(third.response.status).toBe(200);
    expect(fourth.response.status).toBe(200);
    expect(third.socket?.sentMessages).toEqual([
      { type: "queued" },
      { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
    ]);
  });

  it("handles forced close while queued and while chatting", () => {
    const { connect } = createTestHarness({ maxConnections: "2" });

    const { socket: queuedClient } = connect();
    queuedClient?.emitClose();
    expect(queuedClient?.closeCalls).toBe(1);

    const { socket: alice } = connect();
    const { socket: bob } = connect();
    expect(alice?.sentMessages).toEqual([
      { type: "queued" },
      { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
    ]);

    alice?.emitClose();

    expect(bob?.sentMessages).toEqual([
      { type: "queued" },
      { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
      { type: "disconnected", reason: "PARTNER_LEFT" },
    ]);
    expect(bob?.closeCalls).toBe(1);

    expect(connect().response.status).toBe(200);
    expect(connect().response.status).toBe(200);
  });

  it("handles error then close idempotently without duplicate PARTNER_LEFT", () => {
    const { connect } = createTestHarness({
      maxConnections: "2",
      socketOptions: { emitCloseOnClose: true },
    });

    const { socket: alice } = connect();
    const { socket: bob } = connect();

    alice?.emitError();
    alice?.emitClose();
    alice?.emitClose();

    expect(bob?.sentMessages).toEqual([
      { type: "queued" },
      { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
      { type: "disconnected", reason: "PARTNER_LEFT" },
    ]);
    expect(alice?.closeCalls).toBe(1);
    expect(bob?.closeCalls).toBe(1);

    expect(connect().response.status).toBe(200);
    expect(connect().response.status).toBe(200);
  });

  it("terminates both sessions when message relay to partner fails", () => {
    const { connect } = createTestHarness({ maxConnections: "2" });

    const { socket: alice } = connect();
    const { socket: bob } = connect({
      throwOnSend: (raw) => raw.includes('"type":"message"'),
    });

    alice?.emitMessage(JSON.stringify({ type: "message", text: "ping?" }));

    expect(alice?.sentMessages).toEqual([
      { type: "queued" },
      { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
      { type: "disconnected", reason: "PARTNER_LEFT" },
    ]);
    expect(alice?.closeCalls).toBe(1);
    expect(bob?.closeCalls).toBe(1);

    expect(connect().response.status).toBe(200);
    expect(connect().response.status).toBe(200);
  });

  it("cleans up both sessions if sending matched fails for either peer", () => {
    const firstFails = createTestHarness({ maxConnections: "2" });
    const { socket: alice } = firstFails.connect({
      throwOnSend: (raw) => raw.includes('"type":"matched"'),
    });
    const { socket: bob } = firstFails.connect();

    expect(alice?.sentMessages).toEqual([{ type: "queued" }]);
    expect(bob?.sentMessages).toEqual([
      { type: "queued" },
      { type: "disconnected", reason: "PARTNER_LEFT" },
    ]);
    expect(alice?.closeCalls).toBe(1);
    expect(bob?.closeCalls).toBe(1);

    expect(firstFails.connect().response.status).toBe(200);
    expect(firstFails.connect().response.status).toBe(200);

    const secondFails = createTestHarness({ maxConnections: "2" });
    const { socket: charlie } = secondFails.connect();
    const { socket: dave } = secondFails.connect({
      throwOnSend: (raw) => raw.includes('"type":"matched"'),
    });

    expect(charlie?.sentMessages).toEqual([
      { type: "queued" },
      { type: "matched", durationMs: CHAT_DURATION_MS, topic: TEST_TOPIC },
      { type: "disconnected", reason: "PARTNER_LEFT" },
    ]);
    expect(dave?.sentMessages).toEqual([{ type: "queued" }]);
    expect(charlie?.closeCalls).toBe(1);
    expect(dave?.closeCalls).toBe(1);

    expect(secondFails.connect().response.status).toBe(200);
    expect(secondFails.connect().response.status).toBe(200);
  });

  it("delivers the same random topic to both partners in a pair and picks independently per pair", () => {
    const pickedTopics = ["お題A", "お題B"];
    let index = 0;
    const harness = createTestHarness({
      pickTopic: () => pickedTopics[index++] ?? "fallback",
    });

    const { socket: alice } = harness.connect();
    const { socket: bob } = harness.connect();
    const { socket: charlie } = harness.connect();
    const { socket: dave } = harness.connect();

    expect(alice?.sentMessages[1]).toEqual({
      type: "matched",
      durationMs: CHAT_DURATION_MS,
      topic: "お題A",
    });
    expect(bob?.sentMessages[1]).toEqual({
      type: "matched",
      durationMs: CHAT_DURATION_MS,
      topic: "お題A",
    });
    expect(charlie?.sentMessages[1]).toEqual({
      type: "matched",
      durationMs: CHAT_DURATION_MS,
      topic: "お題B",
    });
    expect(dave?.sentMessages[1]).toEqual({
      type: "matched",
      durationMs: CHAT_DURATION_MS,
      topic: "お題B",
    });
  });

  it("defaults to picking a topic from TALK_TOPICS and clamps boundary random values", () => {
    const sockets: FakeChatSocket[] = [];
    const room = new ChatRoom(
      undefined,
      { DEV_BYPASS_HOURS: "true" },
      {
        createSocketPair: (): ChatSocketPair => {
          const socket = new FakeChatSocket();
          sockets.push(socket);
          activeSockets.push(socket);
          return {
            server: socket,
            response: new Response(null, { status: 200 }),
          };
        },
      },
    );

    room.fetch(createWsRequest());
    room.fetch(createWsRequest());

    const firstMatched = sockets[0]?.sentMessages[1] as {
      type: string;
      durationMs: number;
      topic?: string;
    };
    const secondMatched = sockets[1]?.sentMessages[1] as {
      type: string;
      durationMs: number;
      topic?: string;
    };

    expect(firstMatched.topic).toBeDefined();
    expect(TALK_TOPICS).toContain(firstMatched.topic);
    expect(secondMatched.topic).toBe(firstMatched.topic);

    expect(pickRandomTopic(() => -1)).toBe(TALK_TOPICS[0]);
    expect(pickRandomTopic(() => 0)).toBe(TALK_TOPICS[0]);
    expect(pickRandomTopic(() => 1)).toBe(TALK_TOPICS[TALK_TOPICS.length - 1]);
  });
});
