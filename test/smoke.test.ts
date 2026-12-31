import { describe, expect, it } from "vitest";
import worker, { ChatRoom } from "../src/index";

describe("scaffold smoke tests", () => {
  it("returns 404 for unmatched worker routes", async () => {
    const request = new Request("https://yoru5.example/unknown");
    const response = worker.fetch(request);

    expect(response.status).toBe(404);
    expect(await response.text()).toBe("Not Found");
  });

  it("returns 501 from ChatRoom stub", async () => {
    const room = new ChatRoom();
    const request = new Request("https://yoru5.example/ws");
    const response = room.fetch(request);

    expect(response.status).toBe(501);
    expect(await response.text()).toBe("Not Implemented");
  });
});
