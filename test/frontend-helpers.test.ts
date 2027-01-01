import { describe, expect, it, vi } from "vitest";
import {
  CONNECTION_ERROR_MESSAGE,
  createAppShell,
  createTabGuard,
  DISCONNECT_REASON_MESSAGES,
  formatDisconnectReason,
  formatRemainingTime,
  isDevBypassEnabled,
  isEntryOpen,
  resolveInitialScreen,
  SCREEN_STATES,
  TAB_GUARD_CHANNEL_NAME,
} from "../public/app.js";
import type { DisconnectReason } from "../src/protocol";
import { isEntryOpen as isServerEntryOpen } from "../src/time";

function jst(isoWithoutOffset: string): number {
  return Date.parse(`${isoWithoutOffset}+09:00`);
}

type MessageListener = (event: { data: unknown }) => void;

interface FakeChannel {
  addEventListener: (type: string, listener: MessageListener) => void;
  removeEventListener: (type: string, listener: MessageListener) => void;
  postMessage: (data: unknown) => void;
  close: () => void;
  closeCount: () => number;
}

class InMemoryBroadcastHub {
  private readonly channels = new Set<{
    listeners: Set<MessageListener>;
    closed: boolean;
  }>();
  private queuedMessages: Array<{
    sender: { listeners: Set<MessageListener>; closed: boolean };
    data: unknown;
  }> = [];
  private manualFlush: boolean;

  constructor(options: { manualFlush?: boolean } = {}) {
    this.manualFlush = options.manualFlush ?? false;
  }

  connect(): FakeChannel {
    const entry = {
      listeners: new Set<MessageListener>(),
      closed: false,
    };
    let closeCalls = 0;
    this.channels.add(entry);

    return {
      addEventListener: (type, listener) => {
        if (type === "message") {
          entry.listeners.add(listener);
        }
      },
      removeEventListener: (type, listener) => {
        if (type === "message") {
          entry.listeners.delete(listener);
        }
      },
      postMessage: (data) => {
        if (entry.closed) {
          return;
        }
        if (this.manualFlush) {
          this.queuedMessages.push({ sender: entry, data });
          return;
        }
        this.deliver(entry, data);
      },
      close: () => {
        closeCalls += 1;
        entry.closed = true;
        entry.listeners.clear();
        this.channels.delete(entry);
      },
      closeCount: () => closeCalls,
    };
  }

  flush(): void {
    while (this.queuedMessages.length > 0) {
      const batch = this.queuedMessages;
      this.queuedMessages = [];
      for (const item of batch) {
        this.deliver(item.sender, item.data);
      }
    }
  }

  private deliver(
    sender: { listeners: Set<MessageListener>; closed: boolean },
    data: unknown,
  ): void {
    for (const peer of Array.from(this.channels)) {
      if (peer === sender || peer.closed) {
        continue;
      }
      for (const listener of Array.from(peer.listeners)) {
        listener({ data });
      }
    }
  }
}

interface FakeElement {
  id: string;
  hidden: boolean;
  textContent: string;
  dataset: Record<string, string>;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
  click: () => void;
}

function createFakeElement(
  id: string,
  options: { hidden?: boolean; dataset?: Record<string, string> } = {},
): FakeElement {
  const clickListeners = new Set<() => void>();
  return {
    id,
    hidden: options.hidden ?? false,
    textContent: "",
    dataset: { ...(options.dataset ?? {}) },
    addEventListener: (type, listener) => {
      if (type === "click") {
        clickListeners.add(listener);
      }
    },
    removeEventListener: (type, listener) => {
      if (type === "click") {
        clickListeners.delete(listener);
      }
    },
    click: () => {
      for (const listener of Array.from(clickListeners)) {
        listener();
      }
    },
  };
}

function createFakeAppDom(sitekey = "") {
  const sections = SCREEN_STATES.map((screen) =>
    createFakeElement(`screen-${screen}`, {
      hidden: screen !== "CLOSED",
      dataset: { screen },
    }),
  );

  const elements = new Map<string, FakeElement>([
    [
      "#turnstile-container",
      createFakeElement("turnstile-container", { dataset: { sitekey } }),
    ],
    [
      "#dev-enter-button",
      createFakeElement("dev-enter-button", { hidden: true }),
    ],
    [
      "#connection-error",
      createFakeElement("connection-error", { hidden: true }),
    ],
    ["#countdown", createFakeElement("countdown")],
    ["#ended-reason", createFakeElement("ended-reason")],
    ["#reload-button", createFakeElement("reload-button")],
    ["#reenter-button", createFakeElement("reenter-button")],
  ]);

  const root = {
    querySelectorAll: (selector: string) =>
      selector === "[data-screen]" ? sections : [],
    querySelector: (selector: string) => elements.get(selector) ?? null,
  };

  return { root, sections, elements };
}

async function readIndexHtmlFromDisk(): Promise<string> {
  const fsModuleId = "node:fs/promises";
  const fsMod: unknown = await import(fsModuleId);
  if (
    typeof fsMod !== "object" ||
    fsMod === null ||
    !("readFile" in fsMod) ||
    typeof fsMod.readFile !== "function"
  ) {
    throw new Error("node:fs/promises.readFile is unavailable");
  }
  const meta: unknown = import.meta;
  if (
    typeof meta !== "object" ||
    meta === null ||
    !("url" in meta) ||
    typeof meta.url !== "string"
  ) {
    throw new Error("import.meta.url is unavailable");
  }
  const htmlUrl = new URL("../public/index.html", meta.url);
  const content: unknown = await fsMod.readFile(htmlUrl, "utf8");
  if (typeof content !== "string") {
    throw new Error("Expected string HTML content");
  }
  return content;
}

describe("client isEntryOpen (JST operating hours)", () => {
  it.each([
    {
      label: "22:59:59.000 JST",
      at: jst("2026-06-15T22:59:59.000"),
      expected: false,
    },
    {
      label: "22:59:59.999 JST",
      at: jst("2026-06-15T22:59:59.999"),
      expected: false,
    },
    {
      label: "23:00:00.000 JST",
      at: jst("2026-06-15T23:00:00.000"),
      expected: true,
    },
    {
      label: "23:54:59.000 JST",
      at: jst("2026-06-15T23:54:59.000"),
      expected: true,
    },
    {
      label: "23:54:59.999 JST",
      at: jst("2026-06-15T23:54:59.999"),
      expected: true,
    },
    {
      label: "23:55:00.000 JST",
      at: jst("2026-06-15T23:55:00.000"),
      expected: false,
    },
    {
      label: "23:59:59.000 JST",
      at: jst("2026-06-15T23:59:59.000"),
      expected: false,
    },
    {
      label: "00:00:00.000 JST",
      at: jst("2026-06-16T00:00:00.000"),
      expected: false,
    },
    {
      label: "leap day 23:00:00.000 JST",
      at: jst("2028-02-29T23:00:00.000"),
      expected: true,
    },
    {
      label: "day after leap day 00:00:00.000 JST",
      at: jst("2028-03-01T00:00:00.000"),
      expected: false,
    },
    {
      label: "year-end 23:30:00.000 JST",
      at: jst("2026-12-31T23:30:00.000"),
      expected: true,
    },
    {
      label: "new year 00:00:00.000 JST",
      at: jst("2027-01-01T00:00:00.000"),
      expected: false,
    },
    {
      label: "pre-epoch 23:30:00.000 JST",
      at: jst("1969-12-31T23:30:00.000"),
      expected: true,
    },
    {
      label: "pre-epoch 23:55:00.000 JST",
      at: jst("1969-12-31T23:55:00.000"),
      expected: false,
    },
  ])(
    "matches expected open state and server parity at $label",
    ({ at, expected }) => {
      expect(isEntryOpen(at)).toBe(expected);
      expect(isEntryOpen(at)).toBe(isServerEntryOpen(at));
    },
  );

  it("returns false for non-finite timestamps", () => {
    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(isEntryOpen(bad)).toBe(false);
    }
  });
});

describe("isDevBypassEnabled", () => {
  it.each([
    {
      label: "localhost with ?dev_bypass=1",
      location: { hostname: "localhost", search: "?dev_bypass=1" },
      expected: true,
    },
    {
      label: "127.0.0.1 with ?dev_bypass=1",
      location: { hostname: "127.0.0.1", search: "?dev_bypass=1" },
      expected: true,
    },
    {
      label: "localhost with extra query parameters",
      location: {
        hostname: "localhost",
        search: "?lang=ja&dev_bypass=1&debug=true",
      },
      expected: true,
    },
    {
      label: "production hostname with ?dev_bypass=1",
      location: { hostname: "yoru5.example", search: "?dev_bypass=1" },
      expected: false,
    },
    {
      label: "lookalike localhost.evil.com with ?dev_bypass=1",
      location: { hostname: "localhost.evil.com", search: "?dev_bypass=1" },
      expected: false,
    },
    {
      label: "lookalike 127.0.0.1.evil.com with ?dev_bypass=1",
      location: { hostname: "127.0.0.1.evil.com", search: "?dev_bypass=1" },
      expected: false,
    },
    {
      label: "localhost with ?dev_bypass=true",
      location: { hostname: "localhost", search: "?dev_bypass=true" },
      expected: false,
    },
    {
      label: "localhost with ?dev_bypass=0",
      location: { hostname: "localhost", search: "?dev_bypass=0" },
      expected: false,
    },
    {
      label: "localhost with empty ?dev_bypass=",
      location: { hostname: "localhost", search: "?dev_bypass=" },
      expected: false,
    },
    {
      label: "127.0.0.1 with no query string",
      location: { hostname: "127.0.0.1", search: "" },
      expected: false,
    },
  ])("evaluates $label as $expected", ({ location, expected }) => {
    expect(isDevBypassEnabled(location)).toBe(expected);
  });

  it("returns false for nullish location", () => {
    expect(isDevBypassEnabled(null)).toBe(false);
    expect(isDevBypassEnabled(undefined)).toBe(false);
  });
});

describe("resolveInitialScreen", () => {
  const openAt = jst("2026-06-15T23:10:00.000");
  const closedAt = jst("2026-06-15T14:00:00.000");
  const prodLocation = { hostname: "yoru5.example", search: "" };
  const prodBypassLocation = {
    hostname: "yoru5.example",
    search: "?dev_bypass=1",
  };
  const localBypassLocation = {
    hostname: "127.0.0.1",
    search: "?dev_bypass=1",
  };

  it("resolves screen priority across blocked, bypass, open, and closed states", () => {
    expect(
      resolveInitialScreen({ nowMs: openAt, location: prodLocation }),
    ).toBe("IDLE");
    expect(
      resolveInitialScreen({ nowMs: closedAt, location: prodLocation }),
    ).toBe("CLOSED");
    expect(
      resolveInitialScreen({ nowMs: closedAt, location: prodBypassLocation }),
    ).toBe("CLOSED");
    expect(
      resolveInitialScreen({ nowMs: closedAt, location: localBypassLocation }),
    ).toBe("IDLE");
    expect(
      resolveInitialScreen({
        nowMs: openAt,
        location: prodLocation,
        blockedByOtherTab: true,
      }),
    ).toBe("MULTI_TAB");
    expect(
      resolveInitialScreen({
        nowMs: closedAt,
        location: localBypassLocation,
        blockedByOtherTab: true,
      }),
    ).toBe("MULTI_TAB");
  });
});

describe("formatRemainingTime", () => {
  it.each([
    { ms: 300_000, expected: "05:00" },
    { ms: 299_001, expected: "05:00" },
    { ms: 299_000, expected: "04:59" },
    { ms: 60_000, expected: "01:00" },
    { ms: 59_000, expected: "00:59" },
    { ms: 1_001, expected: "00:02" },
    { ms: 1_000, expected: "00:01" },
    { ms: 1, expected: "00:01" },
    { ms: 0, expected: "00:00" },
    { ms: -1, expected: "00:00" },
    { ms: -60_000, expected: "00:00" },
    { ms: Number.NaN, expected: "00:00" },
    { ms: Number.POSITIVE_INFINITY, expected: "00:00" },
    { ms: Number.NEGATIVE_INFINITY, expected: "00:00" },
  ])("formats $ms ms as $expected", ({ ms, expected }) => {
    expect(formatRemainingTime(ms)).toBe(expected);
  });
});

describe("formatDisconnectReason", () => {
  it("formats all protocol DisconnectReason values", () => {
    const reasons: readonly DisconnectReason[] = [
      "TIMEOUT",
      "PARTNER_LEFT",
      "SELF_LEFT",
      "VIOLATION",
      "CLOSED",
    ];
    for (const reason of reasons) {
      expect(formatDisconnectReason(reason)).toBe(
        DISCONNECT_REASON_MESSAGES[reason],
      );
      expect(formatDisconnectReason(reason).length).toBeGreaterThan(0);
    }
  });

  it("falls back safely for unknown reasons and Object.prototype property names", () => {
    expect(formatDisconnectReason("UNKNOWN")).toBe("チャットが終了しました。");
    expect(formatDisconnectReason("")).toBe("チャットが終了しました。");
    expect(formatDisconnectReason("toString")).toBe("チャットが終了しました。");
    expect(formatDisconnectReason("constructor")).toBe(
      "チャットが終了しました。",
    );
  });
});

describe("createTabGuard", () => {
  it("keeps the first tab active and blocks a second tab once", () => {
    const hub = new InMemoryBroadcastHub();
    const firstBlocked = vi.fn();
    const secondBlocked = vi.fn();

    const first = createTabGuard({
      channel: hub.connect(),
      tabId: "tab-1",
      openedAt: 1_000,
      onBlocked: firstBlocked,
    });
    const second = createTabGuard({
      channel: hub.connect(),
      tabId: "tab-2",
      openedAt: 2_000,
      onBlocked: secondBlocked,
    });

    expect(first.isBlocked()).toBe(false);
    expect(firstBlocked).not.toHaveBeenCalled();
    expect(second.isBlocked()).toBe(true);
    expect(secondBlocked).toHaveBeenCalledTimes(1);

    first.close();
    second.close();
  });

  it("does not allow a blocked tab to block a new tab after the leader closes", () => {
    const hub = new InMemoryBroadcastHub();
    const thirdBlocked = vi.fn();

    const leader = createTabGuard({
      channel: hub.connect(),
      tabId: "tab-1",
      openedAt: 1_000,
      onBlocked: vi.fn(),
    });
    const blockedTab = createTabGuard({
      channel: hub.connect(),
      tabId: "tab-2",
      openedAt: 2_000,
      onBlocked: vi.fn(),
    });

    expect(blockedTab.isBlocked()).toBe(true);
    leader.close();

    const third = createTabGuard({
      channel: hub.connect(),
      tabId: "tab-3",
      openedAt: 3_000,
      onBlocked: thirdBlocked,
    });

    expect(third.isBlocked()).toBe(false);
    expect(thirdBlocked).not.toHaveBeenCalled();

    blockedTab.close();
    third.close();
  });

  it("breaks simultaneous open ties deterministically leaving exactly one active tab", () => {
    const syncHubAFirst = new InMemoryBroadcastHub();
    const onBlockedA1 = vi.fn();
    const onBlockedB1 = vi.fn();

    const a1 = createTabGuard({
      channel: syncHubAFirst.connect(),
      tabId: "tab-a",
      openedAt: 5_000,
      onBlocked: onBlockedA1,
    });
    const b1 = createTabGuard({
      channel: syncHubAFirst.connect(),
      tabId: "tab-b",
      openedAt: 5_000,
      onBlocked: onBlockedB1,
    });

    expect([a1.isBlocked(), b1.isBlocked()].filter((v) => !v)).toHaveLength(1);
    expect(a1.isBlocked()).toBe(false);
    expect(b1.isBlocked()).toBe(true);
    expect(onBlockedA1).not.toHaveBeenCalled();
    expect(onBlockedB1).toHaveBeenCalledTimes(1);

    const syncHubBFirst = new InMemoryBroadcastHub();
    const onBlockedA2 = vi.fn();
    const onBlockedB2 = vi.fn();

    const b2 = createTabGuard({
      channel: syncHubBFirst.connect(),
      tabId: "tab-b",
      openedAt: 5_000,
      onBlocked: onBlockedB2,
    });
    const a2 = createTabGuard({
      channel: syncHubBFirst.connect(),
      tabId: "tab-a",
      openedAt: 5_000,
      onBlocked: onBlockedA2,
    });

    expect([a2.isBlocked(), b2.isBlocked()].filter((v) => !v)).toHaveLength(1);
    expect(a2.isBlocked()).toBe(false);
    expect(b2.isBlocked()).toBe(true);
    expect(onBlockedA2).not.toHaveBeenCalled();
    expect(onBlockedB2).toHaveBeenCalledTimes(1);

    const asyncHub = new InMemoryBroadcastHub({ manualFlush: true });
    const onBlockedA3 = vi.fn();
    const onBlockedB3 = vi.fn();

    const a3 = createTabGuard({
      channel: asyncHub.connect(),
      tabId: "tab-a",
      openedAt: 5_000,
      onBlocked: onBlockedA3,
    });
    const b3 = createTabGuard({
      channel: asyncHub.connect(),
      tabId: "tab-b",
      openedAt: 5_000,
      onBlocked: onBlockedB3,
    });
    asyncHub.flush();

    expect([a3.isBlocked(), b3.isBlocked()].filter((v) => !v)).toHaveLength(1);
    expect(a3.isBlocked()).toBe(false);
    expect(b3.isBlocked()).toBe(true);
    expect(onBlockedA3).not.toHaveBeenCalled();
    expect(onBlockedB3).toHaveBeenCalledTimes(1);

    a1.close();
    b1.close();
    a2.close();
    b2.close();
    a3.close();
    b3.close();
  });

  it("ignores malformed messages and makes close idempotent", () => {
    const hub = new InMemoryBroadcastHub();
    const channel = hub.connect();
    const onBlocked = vi.fn();
    const peerChannel = hub.connect();

    const guard = createTabGuard({
      channel,
      tabId: "tab-1",
      openedAt: 1_000,
      onBlocked,
    });

    peerChannel.postMessage(null);
    peerChannel.postMessage("invalid");
    peerChannel.postMessage({ type: "probe", tabId: "tab-2", openedAt: "bad" });
    peerChannel.postMessage({ type: "occupied", tabId: "tab-1" });

    expect(guard.isBlocked()).toBe(false);
    expect(onBlocked).not.toHaveBeenCalled();

    guard.close();
    guard.close();
    expect(channel.closeCount()).toBe(1);

    peerChannel.close();
  });

  it("degrades cleanly when channel is null or undefined", () => {
    const guardNull = createTabGuard({
      channel: null,
      tabId: "tab-1",
      openedAt: 1_000,
      onBlocked: vi.fn(),
    });
    const guardUndefined = createTabGuard({
      channel: undefined,
      tabId: "tab-2",
      openedAt: 1_000,
      onBlocked: vi.fn(),
    });

    expect(guardNull.isBlocked()).toBe(false);
    expect(() => guardNull.close()).not.toThrow();
    expect(guardUndefined.isBlocked()).toBe(false);
    expect(() => guardUndefined.close()).not.toThrow();
    expect(TAB_GUARD_CHANNEL_NAME).toBe("yoru5-tab-guard");
  });
});

describe("createAppShell", () => {
  it("owns single active screen visibility and configures Turnstile vs dev bypass", () => {
    const dom = createFakeAppDom("0x4AAAAAA_PUBLIC_KEY");
    const reload = vi.fn();
    let nowMs = jst("2026-06-15T23:10:00.000");
    let blocked = false;

    const shell = createAppShell(dom.root, {
      now: () => nowMs,
      location: { hostname: "yoru5.example", search: "" },
      reload,
      isBlocked: () => blocked,
    });

    expect(shell.getScreen()).toBe("IDLE");
    expect(shell.isDevBypass()).toBe(false);
    expect(shell.getSiteKey()).toBe("0x4AAAAAA_PUBLIC_KEY");
    expect(dom.elements.get("#turnstile-container")?.hidden).toBe(false);
    expect(dom.elements.get("#dev-enter-button")?.hidden).toBe(true);
    expect(dom.sections.filter((section) => !section.hidden)).toHaveLength(1);

    shell.setConnectionError(CONNECTION_ERROR_MESSAGE);
    expect(dom.elements.get("#connection-error")?.hidden).toBe(false);
    expect(dom.elements.get("#connection-error")?.textContent).toBe(
      CONNECTION_ERROR_MESSAGE,
    );

    shell.setScreen("CHATTING");
    shell.setCountdown(59_001);
    expect(dom.elements.get("#countdown")?.textContent).toBe("01:00");
    expect(dom.sections.filter((section) => !section.hidden)).toHaveLength(1);

    shell.setScreen("ENDED");
    shell.setEndedReason("TIMEOUT");
    expect(dom.elements.get("#ended-reason")?.textContent).toBe(
      DISCONNECT_REASON_MESSAGES.TIMEOUT,
    );

    nowMs = jst("2026-06-15T23:56:00.000");
    dom.elements.get("#reenter-button")?.click();
    expect(shell.getScreen()).toBe("CLOSED");
    expect(dom.elements.get("#connection-error")?.hidden).toBe(true);

    dom.elements.get("#reload-button")?.click();
    expect(reload).toHaveBeenCalledTimes(1);

    blocked = true;
    shell.setScreen("ENDED");
    dom.elements.get("#reenter-button")?.click();
    expect(shell.getScreen()).toBe("MULTI_TAB");

    expect(() => shell.setScreen("INVALID")).toThrow("Unknown screen");

    shell.destroy();
    dom.elements.get("#reload-button")?.click();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("enables dev enter button and hides Turnstile slot in localhost dev bypass mode", () => {
    const dom = createFakeAppDom("0x4AAAAAA_PUBLIC_KEY");
    const shell = createAppShell(dom.root, {
      now: () => jst("2026-06-15T12:00:00.000"),
      location: { hostname: "localhost", search: "?dev_bypass=1" },
      reload: vi.fn(),
    });

    expect(shell.getScreen()).toBe("IDLE");
    expect(shell.isDevBypass()).toBe(true);
    expect(dom.elements.get("#turnstile-container")?.hidden).toBe(true);
    expect(dom.elements.get("#dev-enter-button")?.hidden).toBe(false);

    shell.destroy();
  });
});

describe("public/index.html static contract", () => {
  it("contains required screens, attributes, disclaimers, and zero Turnstile scripts", async () => {
    const html = await readIndexHtmlFromDisk();

    expect(html).not.toMatch(/challenges\.cloudflare\.com/i);
    expect(html).not.toMatch(/turnstile\/v0\/api\.js/i);
    expect(html).not.toMatch(/<script[^>]+src="https?:\/\//i);
    expect(html).not.toMatch(/<link[^>]+href="https?:\/\//i);

    expect(html).toContain('href="/style.css"');
    expect(html).toContain('<script type="module" src="/app.js"></script>');
    expect(html).toContain('id="turnstile-container"');
    expect(html).toContain('data-sitekey=""');

    for (const screen of SCREEN_STATES) {
      expect(html).toContain(`data-screen="${screen}"`);
    }

    expect(html).toMatch(
      /<section[^>]*data-screen="CLOSED"(?![^>]*\bhidden\b)/,
    );
    for (const hiddenScreen of SCREEN_STATES.filter((s) => s !== "CLOSED")) {
      expect(html).toMatch(
        new RegExp(
          `<section[^>]*data-screen="${hiddenScreen}"[^>]*\\bhidden\\b`,
        ),
      );
    }

    expect(html).toMatch(
      /<input[^>]*id="message-input"[^>]*type="text"[^>]*maxlength="200"/,
    );
    expect(html).toContain("ログ");
    expect(html).toContain("保存しません");
    expect(html).toContain("連絡先交換");
    expect(html).toContain("即切断");
  });
});
