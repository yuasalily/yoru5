import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import worker, { ChatRoom } from "../src/index";

function createUnusedEnv(): Env {
  const namespace: Pick<DurableObjectNamespace, "idFromName" | "get"> = {
    idFromName: () => {
      throw new Error("Unexpected idFromName call");
    },
    get: () => {
      throw new Error("Unexpected get call");
    },
  };

  return {
    CHAT_ROOM: namespace as DurableObjectNamespace,
  };
}

describe("scaffold smoke tests", () => {
  it("returns 404 for unmatched worker routes", async () => {
    const request = new Request("https://yoru5.example/unknown");
    const response = await worker.fetch(request, createUnusedEnv());

    expect(response.status).toBe(404);
    expect(await response.text()).toBe("Not Found");
  });

  it("returns 426 for non-WebSocket requests to ChatRoom", async () => {
    const room = new ChatRoom();
    const request = new Request("https://yoru5.example/ws");
    const response = room.fetch(request);

    expect(response.status).toBe(426);
    expect(response.headers.get("Upgrade")).toBe("websocket");
    expect(await response.text()).toBe("Upgrade Required");
  });
});
