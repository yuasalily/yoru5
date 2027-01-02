import { type Env, isBypassEnabled } from "./env";
import { isEntryOpen } from "./time";
import { type FetchLike, verifyTurnstileToken } from "./turnstile";

export { ChatRoom } from "./chat-room";

const GLOBAL_CHAT_ROOM_NAME = "global";

export interface WorkerEntryDeps {
  readonly now?: () => number;
  readonly fetchFn?: FetchLike;
}

export async function handleWorkerRequest(
  request: Request,
  env: Env,
  deps?: WorkerEntryDeps,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== "/ws") {
    return new Response("Not Found", { status: 404 });
  }

  if (request.method !== "GET") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { Allow: "GET" },
    });
  }

  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("Upgrade Required", {
      status: 426,
      headers: { Upgrade: "websocket" },
    });
  }

  const origin = request.headers.get("Origin");
  if (origin === null || origin === "null" || origin !== url.origin) {
    return new Response("Forbidden", { status: 403 });
  }

  const now = deps?.now ?? Date.now;
  if (!isBypassEnabled(env.DEV_BYPASS_HOURS) && !isEntryOpen(now())) {
    return new Response("Forbidden", { status: 403 });
  }

  if (!isBypassEnabled(env.DEV_BYPASS_TURNSTILE)) {
    const verified = await verifyTurnstileToken({
      secret: env.TURNSTILE_SECRET_KEY ?? "",
      token: url.searchParams.get("token")?.trim() ?? "",
      expectedHostname: url.hostname,
      fetchFn: deps?.fetchFn,
    });
    if (!verified) {
      return new Response("Forbidden", { status: 403 });
    }
    if (!isBypassEnabled(env.DEV_BYPASS_HOURS) && !isEntryOpen(now())) {
      return new Response("Forbidden", { status: 403 });
    }
  }

  const id = env.CHAT_ROOM.idFromName(GLOBAL_CHAT_ROOM_NAME);
  const stub = env.CHAT_ROOM.get(id);
  return stub.fetch(request);
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleWorkerRequest(request, env);
  },
} satisfies ExportedHandler<Env>;
