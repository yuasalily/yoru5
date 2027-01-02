import { type Env, getMaxConnections, isBypassEnabled } from "./env";
import {
  checkMessageContent,
  checkRateLimit,
  createRateLimitState,
  type ModerationRules,
  parseModerationRules,
  type RateLimitState,
} from "./moderation";
import {
  type DisconnectReason,
  parseClientMessage,
  type ServerMessage,
  serializeServerMessage,
} from "./protocol";
import { isEntryOpen, msUntilClose, msUntilLastOrder } from "./time";
import { pickRandomTopic } from "./topics";

export const CHAT_DURATION_MS = 300_000;
export const GHOST_TIMEOUT_MS = 30_000;
export const GHOST_SWEEP_INTERVAL_MS = 5_000;

const WEBSOCKET_READY_STATE_OPEN = 1;

export interface ChatSocket {
  readonly readyState: number;
  accept(): void;
  send(message: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "message",
    listener: (event: { readonly data: unknown }) => void,
  ): void;
  addEventListener(type: "close", listener: () => void): void;
  addEventListener(type: "error", listener: () => void): void;
}

export interface ChatSocketPair {
  readonly server: ChatSocket;
  readonly response: Response;
}

export interface ChatRoomDeps {
  readonly createSocketPair?: () => ChatSocketPair;
  readonly createId?: () => string;
  readonly now?: () => number;
  readonly pickTopic?: () => string;
}

type ChatRoomEnv = Pick<
  Env,
  "MAX_CONNECTIONS" | "NG_WORDS" | "DETECT_PATTERNS" | "DEV_BYPASS_HOURS"
>;

type TimerHandle = ReturnType<typeof setTimeout>;
type IntervalHandle = ReturnType<typeof setInterval>;

interface MatchTimer {
  handle: TimerHandle | null;
}

interface BaseSession {
  readonly id: string;
  readonly socket: ChatSocket;
  lastPingAt: number;
}

interface QueuedSession extends BaseSession {
  readonly kind: "queued";
}

interface ChattingSession extends BaseSession {
  readonly kind: "chatting";
  readonly partnerId: string;
  readonly matchTimer: MatchTimer;
  rateLimitState: RateLimitState;
}

type Session = QueuedSession | ChattingSession;

function createDefaultSocketPair(): ChatSocketPair {
  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  return {
    server,
    response: new Response(null, { status: 101, webSocket: client }),
  };
}

export class ChatRoom implements DurableObject {
  private readonly env: ChatRoomEnv;
  private readonly moderationRules: ModerationRules;
  private readonly bypassHours: boolean;
  private readonly createSocketPair: () => ChatSocketPair;
  private readonly createId: () => string;
  private readonly now: () => number;
  private readonly pickTopic: () => string;
  private readonly sessions = new Map<string, Session>();
  private readonly queue: string[] = [];
  private ghostSweepTimer: IntervalHandle | null = null;
  private lastOrderTimer: TimerHandle | null = null;
  private closeTimer: TimerHandle | null = null;

  constructor(
    _ctx?: DurableObjectState,
    env: ChatRoomEnv = {},
    deps?: ChatRoomDeps,
  ) {
    this.env = env;
    this.moderationRules = parseModerationRules(env);
    this.bypassHours = isBypassEnabled(env.DEV_BYPASS_HOURS);
    this.createSocketPair = deps?.createSocketPair ?? createDefaultSocketPair;
    this.createId = deps?.createId ?? (() => crypto.randomUUID());
    this.now = deps?.now ?? (() => Date.now());
    this.pickTopic = deps?.pickTopic ?? (() => pickRandomTopic());
  }

  fetch(request: Request): Response {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Upgrade Required", {
        status: 426,
        headers: { Upgrade: "websocket" },
      });
    }

    const nowMs = this.now();
    if (!this.bypassHours && !isEntryOpen(nowMs)) {
      return new Response("Forbidden", { status: 403 });
    }

    if (this.sessions.size >= getMaxConnections(this.env)) {
      return new Response("Service Unavailable", { status: 503 });
    }

    const { server, response } = this.createSocketPair();
    const id = this.createId();

    server.accept();
    server.addEventListener("message", (event) => {
      this.handleMessage(id, event.data);
    });
    server.addEventListener("close", () => {
      this.terminateSession(id, null);
    });
    server.addEventListener("error", () => {
      this.terminateSession(id, null);
    });

    this.sessions.set(id, {
      kind: "queued",
      id,
      socket: server,
      lastPingAt: nowMs,
    });
    this.queue.push(id);

    if (!this.sendToSocket(server, { type: "queued" })) {
      this.terminateSession(id, null);
      return response;
    }

    this.ensureRoomTimers(nowMs);
    this.tryMatch();
    return response;
  }

  private ensureRoomTimers(nowMs: number): void {
    if (this.sessions.size === 0) {
      return;
    }

    if (this.ghostSweepTimer === null) {
      this.ghostSweepTimer = setInterval(() => {
        this.sweepGhostSessions();
      }, GHOST_SWEEP_INTERVAL_MS);
    }

    if (this.bypassHours) {
      return;
    }

    if (this.lastOrderTimer === null) {
      const delay = msUntilLastOrder(nowMs);
      if (delay > 0) {
        this.lastOrderTimer = setTimeout(() => {
          this.lastOrderTimer = null;
          this.sweepLastOrder();
        }, delay);
      }
    }

    if (this.closeTimer === null) {
      const delay = msUntilClose(nowMs);
      if (delay > 0) {
        this.closeTimer = setTimeout(() => {
          this.closeTimer = null;
          this.sweepClose();
        }, delay);
      }
    }
  }

  private stopRoomTimers(): void {
    if (this.ghostSweepTimer !== null) {
      clearInterval(this.ghostSweepTimer);
      this.ghostSweepTimer = null;
    }

    if (this.lastOrderTimer !== null) {
      clearTimeout(this.lastOrderTimer);
      this.lastOrderTimer = null;
    }

    if (this.closeTimer !== null) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
  }

  private clearMatchTimer(matchTimer: MatchTimer): void {
    if (matchTimer.handle !== null) {
      clearTimeout(matchTimer.handle);
      matchTimer.handle = null;
    }
  }

  private sweepGhostSessions(): void {
    const nowMs = this.now();
    const ghostIds: string[] = [];

    for (const session of this.sessions.values()) {
      if (nowMs - session.lastPingAt >= GHOST_TIMEOUT_MS) {
        ghostIds.push(session.id);
      }
    }

    for (const id of ghostIds) {
      this.terminateSession(id, null);
    }
  }

  private sweepLastOrder(): void {
    const queuedIds: string[] = [];

    for (const session of this.sessions.values()) {
      if (session.kind === "queued") {
        queuedIds.push(session.id);
      }
    }

    for (const id of queuedIds) {
      this.terminateSession(id, "CLOSED");
    }
  }

  private sweepClose(): void {
    const sessionIds = [...this.sessions.keys()];
    for (const id of sessionIds) {
      this.terminateSession(id, "CLOSED", "CLOSED");
    }
  }

  private tryMatch(): void {
    while (this.queue.length >= 2) {
      const first = this.dequeueOpenQueuedSession();
      if (first === null) {
        return;
      }

      const second = this.dequeueOpenQueuedSession();
      if (second === null) {
        if (this.isOpenQueuedSession(first.id)) {
          this.queue.unshift(first.id);
        } else {
          this.terminateSession(first.id, null);
        }
        return;
      }

      const firstOpen = this.isOpenQueuedSession(first.id);
      const secondOpen = this.isOpenQueuedSession(second.id);
      if (!firstOpen || !secondOpen) {
        if (!firstOpen) {
          this.terminateSession(first.id, null);
        } else {
          this.queue.unshift(first.id);
        }

        if (!secondOpen) {
          this.terminateSession(second.id, null);
        } else {
          this.queue.unshift(second.id);
        }
        continue;
      }

      const matchTimer: MatchTimer = { handle: null };

      this.sessions.set(first.id, {
        kind: "chatting",
        id: first.id,
        socket: first.socket,
        lastPingAt: first.lastPingAt,
        partnerId: second.id,
        matchTimer,
        rateLimitState: createRateLimitState(),
      });
      this.sessions.set(second.id, {
        kind: "chatting",
        id: second.id,
        socket: second.socket,
        lastPingAt: second.lastPingAt,
        partnerId: first.id,
        matchTimer,
        rateLimitState: createRateLimitState(),
      });

      matchTimer.handle = setTimeout(() => {
        matchTimer.handle = null;
        this.terminateSession(first.id, "TIMEOUT", "TIMEOUT");
      }, CHAT_DURATION_MS);

      const matchedMessage: ServerMessage = {
        type: "matched",
        durationMs: CHAT_DURATION_MS,
        topic: this.pickTopic(),
      };
      if (!this.sendToSocket(first.socket, matchedMessage)) {
        this.terminateSession(first.id, null);
        continue;
      }
      if (!this.sendToSocket(second.socket, matchedMessage)) {
        this.terminateSession(second.id, null);
      }
    }
  }

  private dequeueOpenQueuedSession(): QueuedSession | null {
    while (this.queue.length > 0) {
      const id = this.queue.shift();
      if (id === undefined) {
        return null;
      }

      const session = this.sessions.get(id);
      if (session === undefined || session.kind !== "queued") {
        continue;
      }

      if (session.socket.readyState !== WEBSOCKET_READY_STATE_OPEN) {
        this.terminateSession(id, null);
        continue;
      }

      return session;
    }

    return null;
  }

  private isOpenQueuedSession(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    return (
      session !== undefined &&
      session.kind === "queued" &&
      session.socket.readyState === WEBSOCKET_READY_STATE_OPEN
    );
  }

  private handleMessage(sessionId: string, rawData: unknown): void {
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      return;
    }

    const message = parseClientMessage(rawData);
    if (message === null) {
      return;
    }

    switch (message.type) {
      case "ping": {
        session.lastPingAt = this.now();
        if (!this.sendToSocket(session.socket, { type: "pong" })) {
          this.terminateSession(sessionId, null);
        }
        return;
      }
      case "leave":
        this.terminateSession(sessionId, "SELF_LEFT");
        return;
      case "message": {
        if (session.kind !== "chatting") {
          return;
        }

        this.handleChatMessage(session, message.text);
        return;
      }
      default: {
        const _exhaustive: never = message;
        void _exhaustive;
        return;
      }
    }
  }

  private handleChatMessage(session: ChattingSession, text: string): void {
    const contentResult = checkMessageContent(text, this.moderationRules);
    let allowedText: string;
    switch (contentResult.kind) {
      case "ignore":
        return;
      case "error": {
        if (
          !this.sendToSocket(session.socket, {
            type: "error",
            code: contentResult.code,
          })
        ) {
          this.terminateSession(session.id, null);
        }
        return;
      }
      case "violation":
        this.terminateSession(session.id, "VIOLATION");
        return;
      case "allow":
        allowedText = contentResult.text;
        break;
      default: {
        const _exhaustive: never = contentResult;
        void _exhaustive;
        return;
      }
    }

    const rateLimitResult = checkRateLimit(session.rateLimitState, this.now());
    session.rateLimitState = rateLimitResult.state;
    switch (rateLimitResult.kind) {
      case "error": {
        if (
          !this.sendToSocket(session.socket, {
            type: "error",
            code: rateLimitResult.code,
          })
        ) {
          this.terminateSession(session.id, null);
        }
        return;
      }
      case "violation":
        this.terminateSession(session.id, "VIOLATION");
        return;
      case "allow":
        break;
      default: {
        const _exhaustive: never = rateLimitResult;
        void _exhaustive;
        return;
      }
    }

    const partner = this.sessions.get(session.partnerId);
    if (partner === undefined || partner.kind !== "chatting") {
      return;
    }

    if (
      !this.sendToSocket(partner.socket, {
        type: "message",
        text: allowedText,
      })
    ) {
      this.terminateSession(partner.id, null);
    }
  }

  private terminateSession(
    sessionId: string,
    selfReason: DisconnectReason | null,
    partnerReason: DisconnectReason | null = "PARTNER_LEFT",
  ): void {
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      return;
    }

    this.sessions.delete(sessionId);

    if (session.kind === "queued") {
      this.removeFromQueue(sessionId);
    } else {
      this.clearMatchTimer(session.matchTimer);
    }

    if (selfReason !== null) {
      this.sendToSocket(session.socket, {
        type: "disconnected",
        reason: selfReason,
      });
    }

    this.closeSocket(session.socket);

    if (session.kind === "chatting") {
      this.terminateSession(session.partnerId, partnerReason, null);
    }

    if (this.sessions.size === 0) {
      this.stopRoomTimers();
    }
  }

  private removeFromQueue(sessionId: string): void {
    const index = this.queue.indexOf(sessionId);
    if (index !== -1) {
      this.queue.splice(index, 1);
    }
  }

  private sendToSocket(socket: ChatSocket, message: ServerMessage): boolean {
    if (socket.readyState !== WEBSOCKET_READY_STATE_OPEN) {
      return false;
    }

    try {
      socket.send(serializeServerMessage(message));
      return true;
    } catch {
      return false;
    }
  }

  private closeSocket(socket: ChatSocket): void {
    try {
      socket.close();
    } catch {}
  }
}
