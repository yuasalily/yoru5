import { describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import worker, { handleWorkerRequest } from "../src/index";
import {
  type FetchLike,
  TURNSTILE_SITEVERIFY_URL,
  verifyTurnstileToken,
} from "../src/turnstile";

function jst(isoWithoutOffset: string): number {
  return Date.parse(`${isoWithoutOffset}+09:00`);
}

function createChatRoomNamespace(responseFactory?: () => Response) {
  const createResponse =
    responseFactory ?? (() => new Response("DO OK", { status: 200 }));

  const idFromName = vi.fn(
    (name: string): DurableObjectId => ({
      name,
      toString: () => `do-id:${name}`,
      equals: (other) => other.toString() === `do-id:${name}`,
    }),
  );

  const stubFetch = vi.fn(
    async (_input: unknown, _init?: unknown): Promise<Response> => {
      return createResponse();
    },
  );

  const get = vi.fn((_id: DurableObjectId): DurableObjectStub => {
    const stub: Pick<DurableObjectStub, "fetch"> = {
      fetch: stubFetch,
    };
    return stub as DurableObjectStub;
  });

  const partial: Pick<DurableObjectNamespace, "idFromName" | "get"> = {
    idFromName,
    get,
  };

  return {
    namespace: partial as DurableObjectNamespace,
    idFromName,
    get,
    stubFetch,
  };
}

function createEnv(
  overrides: Partial<Omit<Env, "CHAT_ROOM">> = {},
  responseFactory?: () => Response,
) {
  const chatRoom = createChatRoomNamespace(responseFactory);
  const env: Env = {
    CHAT_ROOM: chatRoom.namespace,
    TURNSTILE_SECRET_KEY: "test-secret",
    ...overrides,
  };

  return { env, chatRoom };
}

function createWsRequest(options?: {
  url?: string;
  method?: string;
  upgrade?: string | null;
  origin?: string | null;
}): Request {
  const headers = new Headers();
  const upgrade =
    options?.upgrade === undefined ? "websocket" : options.upgrade;
  if (upgrade !== null) {
    headers.set("Upgrade", upgrade);
  }

  const origin =
    options?.origin === undefined ? "https://yoru5.example" : options.origin;
  if (origin !== null) {
    headers.set("Origin", origin);
  }

  return new Request(
    options?.url ?? "https://yoru5.example/ws?token=valid-token",
    {
      method: options?.method ?? "GET",
      headers,
    },
  );
}

function createSuccessFetch(hostname = "yoru5.example") {
  return vi.fn<FetchLike>(async () => {
    return new Response(JSON.stringify({ success: true, hostname }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
}

const OPEN_TIME_MS = jst("2026-06-15T23:10:00.000");

describe("verifyTurnstileToken", () => {
  it("posts secret and response only and returns true on success with matching hostname", async () => {
    const fetchFn = createSuccessFetch();

    const result = await verifyTurnstileToken({
      secret: "secret-value",
      token: "token-value",
      expectedHostname: "yoru5.example",
      fetchFn,
    });

    expect(result).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    const [input, init] = fetchFn.mock.calls[0] ?? [];
    expect(input).toBe(TURNSTILE_SITEVERIFY_URL);
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("content-type")).toBe(
      "application/x-www-form-urlencoded",
    );
    expect(typeof init?.body).toBe("string");

    const params = new URLSearchParams(
      typeof init?.body === "string" ? init.body : "",
    );
    expect(params.get("secret")).toBe("secret-value");
    expect(params.get("response")).toBe("token-value");
    expect(params.has("remoteip")).toBe(false);
    expect(Array.from(params.keys())).toEqual(["secret", "response"]);
  });

  it("matches hostname case-insensitively", async () => {
    const fetchFn = createSuccessFetch("YORU5.Example");

    const result = await verifyTurnstileToken({
      secret: "secret-value",
      token: "token-value",
      expectedHostname: "yoru5.example",
      fetchFn,
    });

    expect(result).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    const upperExpectedFetch = createSuccessFetch("yoru5.example");
    expect(
      await verifyTurnstileToken({
        secret: "secret-value",
        token: "token-value",
        expectedHostname: "YORU5.EXAMPLE",
        fetchFn: upperExpectedFetch,
      }),
    ).toBe(true);
  });

  it("rejects empty or whitespace secret, token, or expectedHostname without fetching", async () => {
    const cases = [
      {
        secret: "",
        token: "valid-token",
        expectedHostname: "yoru5.example",
      },
      {
        secret: "   ",
        token: "valid-token",
        expectedHostname: "yoru5.example",
      },
      {
        secret: "valid-secret",
        token: "",
        expectedHostname: "yoru5.example",
      },
      {
        secret: "valid-secret",
        token: " \t\n ",
        expectedHostname: "yoru5.example",
      },
      {
        secret: "valid-secret",
        token: "valid-token",
        expectedHostname: "",
      },
      {
        secret: "valid-secret",
        token: "valid-token",
        expectedHostname: " \t\n ",
      },
    ];

    for (const input of cases) {
      const fetchFn = createSuccessFetch();
      const result = await verifyTurnstileToken({ ...input, fetchFn });
      expect(result).toBe(false);
      expect(fetchFn).not.toHaveBeenCalled();
    }
  });

  it("returns false for non-true success payloads or invalid/mismatched hostnames", async () => {
    const payloads: unknown[] = [
      { success: false, hostname: "yoru5.example" },
      { success: "true", hostname: "yoru5.example" },
      { success: 1, hostname: "yoru5.example" },
      { success: true },
      { success: true, hostname: "" },
      { success: true, hostname: "   " },
      { success: true, hostname: null },
      { success: true, hostname: 123 },
      { success: true, hostname: "other.example" },
      { success: true, hostname: "sub.yoru5.example" },
      {},
      null,
      true,
      "ok",
    ];

    for (const payload of payloads) {
      const fetchFn = vi.fn<FetchLike>(async () => {
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });

      const result = await verifyTurnstileToken({
        secret: "secret",
        token: "token",
        expectedHostname: "yoru5.example",
        fetchFn,
      });
      expect(result).toBe(false);
    }
  });

  it("returns false on HTTP error, invalid JSON, or network error", async () => {
    const httpErrorFetch = vi.fn<FetchLike>(async () => {
      return new Response(
        JSON.stringify({ success: true, hostname: "yoru5.example" }),
        { status: 500 },
      );
    });
    expect(
      await verifyTurnstileToken({
        secret: "secret",
        token: "token",
        expectedHostname: "yoru5.example",
        fetchFn: httpErrorFetch,
      }),
    ).toBe(false);

    const invalidJsonFetch = vi.fn<FetchLike>(async () => {
      return new Response("not-json", { status: 200 });
    });
    expect(
      await verifyTurnstileToken({
        secret: "secret",
        token: "token",
        expectedHostname: "yoru5.example",
        fetchFn: invalidJsonFetch,
      }),
    ).toBe(false);

    const networkErrorFetch = vi.fn<FetchLike>(async () => {
      throw new Error("network failure");
    });
    expect(
      await verifyTurnstileToken({
        secret: "secret",
        token: "token",
        expectedHostname: "yoru5.example",
        fetchFn: networkErrorFetch,
      }),
    ).toBe(false);
  });
});

describe("handleWorkerRequest", () => {
  it("returns 404 for non-/ws paths without calling Turnstile or DO", async () => {
    for (const url of [
      "https://yoru5.example/",
      "https://yoru5.example/other",
      "https://yoru5.example/ws/extra",
    ]) {
      const { env, chatRoom } = createEnv();
      const fetchFn = createSuccessFetch();
      const response = await handleWorkerRequest(
        createWsRequest({ url }),
        env,
        { now: () => OPEN_TIME_MS, fetchFn },
      );

      expect(response.status).toBe(404);
      expect(await response.text()).toBe("Not Found");
      expect(fetchFn).not.toHaveBeenCalled();
      expect(chatRoom.idFromName).not.toHaveBeenCalled();
      expect(chatRoom.get).not.toHaveBeenCalled();
    }
  });

  it("returns 405 with Allow: GET for non-GET methods on /ws", async () => {
    for (const method of ["POST", "PUT", "DELETE", "HEAD"]) {
      const { env, chatRoom } = createEnv();
      const fetchFn = createSuccessFetch();
      const response = await handleWorkerRequest(
        createWsRequest({ method }),
        env,
        { now: () => OPEN_TIME_MS, fetchFn },
      );

      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("GET");
      expect(fetchFn).not.toHaveBeenCalled();
      expect(chatRoom.idFromName).not.toHaveBeenCalled();
      expect(chatRoom.get).not.toHaveBeenCalled();
    }
  });

  it("returns 426 when Upgrade header is missing or not websocket", async () => {
    for (const upgrade of [null, "", "h2c", "http/1.1"]) {
      const { env, chatRoom } = createEnv();
      const fetchFn = createSuccessFetch();
      const response = await handleWorkerRequest(
        createWsRequest({ upgrade }),
        env,
        { now: () => OPEN_TIME_MS, fetchFn },
      );

      expect(response.status).toBe(426);
      expect(response.headers.get("Upgrade")).toBe("websocket");
      expect(fetchFn).not.toHaveBeenCalled();
      expect(chatRoom.idFromName).not.toHaveBeenCalled();
      expect(chatRoom.get).not.toHaveBeenCalled();
    }
  });

  it("accepts case-insensitive Upgrade: WebSocket header", async () => {
    const { env, chatRoom } = createEnv();
    const fetchFn = createSuccessFetch();
    const request = createWsRequest({ upgrade: "WebSocket" });

    const response = await handleWorkerRequest(request, env, {
      now: () => OPEN_TIME_MS,
      fetchFn,
    });

    expect(response.status).toBe(200);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(chatRoom.stubFetch).toHaveBeenCalledWith(request);
  });

  it("returns 403 for missing, null, or cross-origin Origin", async () => {
    const invalidOrigins: Array<string | null> = [
      null,
      "null",
      "https://evil.example",
      "http://yoru5.example",
      "https://yoru5.example:8443",
    ];

    for (const origin of invalidOrigins) {
      const { env, chatRoom } = createEnv();
      const fetchFn = createSuccessFetch();
      const response = await handleWorkerRequest(
        createWsRequest({ origin }),
        env,
        { now: () => OPEN_TIME_MS, fetchFn },
      );

      expect(response.status).toBe(403);
      expect(fetchFn).not.toHaveBeenCalled();
      expect(chatRoom.idFromName).not.toHaveBeenCalled();
      expect(chatRoom.get).not.toHaveBeenCalled();
    }
  });

  it("returns 403 outside 23:00-23:55 JST without calling Turnstile", async () => {
    const closedTimes = [
      jst("2026-06-15T22:59:59.999"),
      jst("2026-06-15T23:55:00.000"),
      jst("2026-06-16T00:00:00.000"),
    ];

    for (const closedAt of closedTimes) {
      const { env, chatRoom } = createEnv();
      const fetchFn = createSuccessFetch();
      const response = await handleWorkerRequest(createWsRequest(), env, {
        now: () => closedAt,
        fetchFn,
      });

      expect(response.status).toBe(403);
      expect(fetchFn).not.toHaveBeenCalled();
      expect(chatRoom.idFromName).not.toHaveBeenCalled();
      expect(chatRoom.get).not.toHaveBeenCalled();
    }
  });

  it("allows requests inside 23:00-23:55 JST boundaries", async () => {
    const openTimes = [
      jst("2026-06-15T23:00:00.000"),
      jst("2026-06-15T23:54:59.999"),
    ];

    for (const openAt of openTimes) {
      const { env, chatRoom } = createEnv();
      const fetchFn = createSuccessFetch();
      const request = createWsRequest();
      const response = await handleWorkerRequest(request, env, {
        now: () => openAt,
        fetchFn,
      });

      expect(response.status).toBe(200);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(chatRoom.stubFetch).toHaveBeenCalledWith(request);
    }
  });

  it("bypasses hours only when DEV_BYPASS_HOURS is exactly 'true'", async () => {
    const closedAt = jst("2026-06-15T12:00:00.000");

    const bypassed = createEnv({ DEV_BYPASS_HOURS: "true" });
    const bypassedFetch = createSuccessFetch();
    const okResponse = await handleWorkerRequest(
      createWsRequest(),
      bypassed.env,
      { now: () => closedAt, fetchFn: bypassedFetch },
    );
    expect(okResponse.status).toBe(200);
    expect(bypassedFetch).toHaveBeenCalledTimes(1);
    expect(bypassed.chatRoom.stubFetch).toHaveBeenCalledTimes(1);

    for (const flag of ["TRUE", "1", "false"]) {
      const { env, chatRoom } = createEnv({ DEV_BYPASS_HOURS: flag });
      const fetchFn = createSuccessFetch();
      const response = await handleWorkerRequest(createWsRequest(), env, {
        now: () => closedAt,
        fetchFn,
      });

      expect(response.status).toBe(403);
      expect(fetchFn).not.toHaveBeenCalled();
      expect(chatRoom.idFromName).not.toHaveBeenCalled();
    }
  });

  it("returns 403 when token or secret is missing without fetching", async () => {
    const cases = [
      {
        request: createWsRequest({ url: "https://yoru5.example/ws" }),
        envOverrides: { TURNSTILE_SECRET_KEY: "test-secret" },
      },
      {
        request: createWsRequest({ url: "https://yoru5.example/ws?token=" }),
        envOverrides: { TURNSTILE_SECRET_KEY: "test-secret" },
      },
      {
        request: createWsRequest({
          url: "https://yoru5.example/ws?token=%20%20",
        }),
        envOverrides: { TURNSTILE_SECRET_KEY: "test-secret" },
      },
      {
        request: createWsRequest(),
        envOverrides: { TURNSTILE_SECRET_KEY: undefined },
      },
      {
        request: createWsRequest(),
        envOverrides: { TURNSTILE_SECRET_KEY: "   " },
      },
    ];

    for (const testCase of cases) {
      const { env, chatRoom } = createEnv(testCase.envOverrides);
      const fetchFn = createSuccessFetch();
      const response = await handleWorkerRequest(testCase.request, env, {
        now: () => OPEN_TIME_MS,
        fetchFn,
      });

      expect(response.status).toBe(403);
      expect(fetchFn).not.toHaveBeenCalled();
      expect(chatRoom.idFromName).not.toHaveBeenCalled();
      expect(chatRoom.get).not.toHaveBeenCalled();
    }
  });

  it("returns 403 without calling DO on Turnstile failure or hostname mismatch", async () => {
    const { env, chatRoom } = createEnv();
    const fetchFn = vi.fn<FetchLike>(async () => {
      return new Response(
        JSON.stringify({ success: false, hostname: "yoru5.example" }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    });

    const response = await handleWorkerRequest(createWsRequest(), env, {
      now: () => OPEN_TIME_MS,
      fetchFn,
    });

    expect(response.status).toBe(403);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(chatRoom.idFromName).not.toHaveBeenCalled();
    expect(chatRoom.get).not.toHaveBeenCalled();

    const mismatchEnv = createEnv();
    const mismatchFetch = createSuccessFetch("other.example");
    const mismatchResponse = await handleWorkerRequest(
      createWsRequest(),
      mismatchEnv.env,
      {
        now: () => OPEN_TIME_MS,
        fetchFn: mismatchFetch,
      },
    );

    expect(mismatchResponse.status).toBe(403);
    expect(mismatchFetch).toHaveBeenCalledTimes(1);
    expect(mismatchEnv.chatRoom.idFromName).not.toHaveBeenCalled();
    expect(mismatchEnv.chatRoom.get).not.toHaveBeenCalled();
    expect(mismatchEnv.chatRoom.stubFetch).not.toHaveBeenCalled();
  });

  it("returns 403 without calling DO when 23:55:00 JST passes during Turnstile verification", async () => {
    const { env, chatRoom } = createEnv();
    let currentTimeMs = jst("2026-06-15T23:54:59.950");
    const fetchFn = vi.fn<FetchLike>(async () => {
      currentTimeMs = jst("2026-06-15T23:55:00.050");
      return new Response(
        JSON.stringify({ success: true, hostname: "yoru5.example" }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    });

    const response = await handleWorkerRequest(createWsRequest(), env, {
      now: () => currentTimeMs,
      fetchFn,
    });

    expect(response.status).toBe(403);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(chatRoom.idFromName).not.toHaveBeenCalled();
    expect(chatRoom.get).not.toHaveBeenCalled();
    expect(chatRoom.stubFetch).not.toHaveBeenCalled();
  });

  it("skips Turnstile only when DEV_BYPASS_TURNSTILE is 'true'", async () => {
    const bypassed = createEnv({
      DEV_BYPASS_TURNSTILE: "true",
      TURNSTILE_SECRET_KEY: undefined,
    });
    const bypassedFetch = createSuccessFetch();
    const request = createWsRequest({ url: "https://yoru5.example/ws" });

    const okResponse = await handleWorkerRequest(request, bypassed.env, {
      now: () => OPEN_TIME_MS,
      fetchFn: bypassedFetch,
    });

    expect(okResponse.status).toBe(200);
    expect(bypassedFetch).not.toHaveBeenCalled();
    expect(bypassed.chatRoom.idFromName).toHaveBeenCalledWith("global");
    expect(bypassed.chatRoom.stubFetch).toHaveBeenCalledWith(request);

    for (const flag of ["TRUE", "1", "false"]) {
      const { env, chatRoom } = createEnv({
        DEV_BYPASS_TURNSTILE: flag,
        TURNSTILE_SECRET_KEY: undefined,
      });
      const fetchFn = createSuccessFetch();
      const response = await handleWorkerRequest(request, env, {
        now: () => OPEN_TIME_MS,
        fetchFn,
      });

      expect(response.status).toBe(403);
      expect(fetchFn).not.toHaveBeenCalled();
      expect(chatRoom.idFromName).not.toHaveBeenCalled();
    }
  });

  it("routes valid requests to the 'global' DO and returns its response", async () => {
    const { env, chatRoom } = createEnv({}, () => {
      return new Response("busy", {
        status: 503,
        headers: { "X-Room": "global" },
      });
    });
    const fetchFn = createSuccessFetch();
    const request = createWsRequest();

    const response = await handleWorkerRequest(request, env, {
      now: () => OPEN_TIME_MS,
      fetchFn,
    });

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(chatRoom.idFromName).toHaveBeenCalledTimes(1);
    expect(chatRoom.idFromName).toHaveBeenCalledWith("global");

    const returnedId = chatRoom.idFromName.mock.results[0]?.value;
    expect(chatRoom.get).toHaveBeenCalledTimes(1);
    expect(chatRoom.get).toHaveBeenCalledWith(returnedId);
    expect(chatRoom.stubFetch).toHaveBeenCalledTimes(1);
    expect(chatRoom.stubFetch).toHaveBeenCalledWith(request);

    expect(response.status).toBe(503);
    expect(response.headers.get("X-Room")).toBe("global");
    expect(await response.text()).toBe("busy");
  });
});

describe("default worker export", () => {
  it("delegates fetch to handleWorkerRequest", async () => {
    const { env, chatRoom } = createEnv(
      {
        DEV_BYPASS_HOURS: "true",
        DEV_BYPASS_TURNSTILE: "true",
      },
      () => new Response("routed", { status: 200 }),
    );
    const request = createWsRequest({ url: "https://yoru5.example/ws" });

    const response = await worker.fetch(request, env);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("routed");
    expect(chatRoom.idFromName).toHaveBeenCalledWith("global");
    expect(chatRoom.stubFetch).toHaveBeenCalledWith(request);
  });
});
