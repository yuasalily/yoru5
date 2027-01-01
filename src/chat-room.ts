import { type Env, getMaxConnections } from "./env";
import {
  type DisconnectReason,
  parseClientMessage,
  type ServerMessage,
  serializeServerMessage,
} from "./protocol";

export const CHAT_DURATION_MS = 300_000;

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
}

type QueuedSession = {
  readonly kind: "queued";
  readonly id: string;
  readonly socket: ChatSocket;
};

type ChattingSession = {
  readonly kind: "chatting";
  readonly id: string;
  readonly socket: ChatSocket;
  readonly partnerId: string;
};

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
  private readonly env: Pick<Env, "MAX_CONNECTIONS">;
  private readonly createSocketPair: () => ChatSocketPair;
  private readonly createId: () => string;
  private readonly sessions = new Map<string, Session>();
  private readonly queue: string[] = [];

  constructor(
    _ctx?: DurableObjectState,
    env: Pick<Env, "MAX_CONNECTIONS"> = {},
    deps?: ChatRoomDeps,
  ) {
    this.env = env;
    this.createSocketPair = deps?.createSocketPair ?? createDefaultSocketPair;
    this.createId = deps?.createId ?? (() => crypto.randomUUID());
  }

  fetch(request: Request): Response {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Upgrade Required", {
        status: 426,
        headers: { Upgrade: "websocket" },
      });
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
    });
    this.queue.push(id);

    if (!this.sendToSocket(server, { type: "queued" })) {
      this.terminateSession(id, null);
      return response;
    }

    this.tryMatch();
    return response;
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

      this.sessions.set(first.id, {
        kind: "chatting",
        id: first.id,
        socket: first.socket,
        partnerId: second.id,
      });
      this.sessions.set(second.id, {
        kind: "chatting",
        id: second.id,
        socket: second.socket,
        partnerId: first.id,
      });

      const matchedMessage: ServerMessage = {
        type: "matched",
        durationMs: CHAT_DURATION_MS,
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
      case "ping":
        return;
      case "leave":
        this.terminateSession(sessionId, "SELF_LEFT");
        return;
      case "message": {
        if (session.kind !== "chatting") {
          return;
        }

        const partner = this.sessions.get(session.partnerId);
        if (partner === undefined || partner.kind !== "chatting") {
          return;
        }

        if (
          !this.sendToSocket(partner.socket, {
            type: "message",
            text: message.text,
          })
        ) {
          this.terminateSession(partner.id, null);
        }
        return;
      }
      default: {
        const _exhaustive: never = message;
        void _exhaustive;
        return;
      }
    }
  }

  private terminateSession(
    sessionId: string,
    selfReason: DisconnectReason | null,
  ): void {
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      return;
    }

    this.sessions.delete(sessionId);

    if (session.kind === "queued") {
      this.removeFromQueue(sessionId);
    }

    if (selfReason !== null) {
      this.sendToSocket(session.socket, {
        type: "disconnected",
        reason: selfReason,
      });
    }

    this.closeSocket(session.socket);

    if (session.kind === "chatting") {
      this.terminateSession(session.partnerId, "PARTNER_LEFT");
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
