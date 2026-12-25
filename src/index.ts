import { DurableObject } from "cloudflare:workers";

export interface Env {
  CHAT_ROOM: DurableObjectNamespace<ChatRoom>;
  TURNSTILE_SECRET_KEY?: string;
  NG_WORDS?: string;
}

export class ChatRoom extends DurableObject<Env> {
  async fetch(_request: Request): Promise<Response> {
    return new Response("ChatRoom DO Ready");
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/ws") {
      const id = env.CHAT_ROOM.idFromName("global");
      const stub = env.CHAT_ROOM.get(id);
      return stub.fetch(request);
    }

    return new Response("Not Found", { status: 404 });
  },
};
