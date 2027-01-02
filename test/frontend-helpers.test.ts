import { describe, expect, it, vi } from "vitest";
import {
  buildWebSocketUrl,
  CHAR_COUNT_THRESHOLD,
  CONNECTION_ERROR_MESSAGE,
  COUNTDOWN_TICK_MS,
  checkClientRateLimit,
  computeViewportLayout,
  createAppShell,
  createChatClient,
  createTabGuard,
  DEFAULT_DOCUMENT_TITLE,
  DISCONNECT_REASON_MESSAGES,
  ENDING_SOON_MS,
  ERROR_CODE_MESSAGES,
  formatCharCountHint,
  formatDisconnectReason,
  formatErrorCode,
  formatRemainingTime,
  getRateLimitRetryDelayMs,
  isDevBypassEnabled,
  isEntryOpen,
  KEYBOARD_OPEN_THRESHOLD_PX,
  MATCHED_DOCUMENT_TITLE,
  MAX_MESSAGE_LENGTH,
  PING_INTERVAL_MS,
  parseServerMessage,
  RATE_LIMIT_THRESHOLD,
  RATE_LIMIT_WINDOW_MS,
  resolveInitialScreen,
  SCREEN_STATES,
  shouldSendOnKeydown,
  TAB_GUARD_CHANNEL_NAME,
  TURNSTILE_SCRIPT_URL,
  validateOutgoingMessage,
} from "../public/app.js";
import {
  MAX_MESSAGE_LENGTH as SERVER_MAX_MESSAGE_LENGTH,
  RATE_LIMIT_THRESHOLD as SERVER_RATE_LIMIT_THRESHOLD,
  RATE_LIMIT_WINDOW_MS as SERVER_RATE_LIMIT_WINDOW_MS,
} from "../src/moderation";
import type { DisconnectReason, ErrorCode } from "../src/protocol";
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

type GenericListener = (event?: unknown) => void;

interface FakeNode {
  tagName: string;
  className: string;
  textContent: string;
  innerHTMLWrites: number;
  src: string;
  async: boolean;
  defer: boolean;
  removed: boolean;
  addEventListener: (type: string, listener: GenericListener) => void;
  removeEventListener: (type: string, listener: GenericListener) => void;
  dispatch: (type: string, event?: unknown) => void;
  remove: () => void;
}

function createFakeNode(tagName: string): FakeNode {
  const listeners = new Map<string, Set<GenericListener>>();
  let innerHTMLWrites = 0;

  const node: FakeNode = {
    tagName,
    className: "",
    textContent: "",
    get innerHTMLWrites() {
      return innerHTMLWrites;
    },
    src: "",
    async: false,
    defer: false,
    removed: false,
    addEventListener: (type, listener) => {
      const set = listeners.get(type) ?? new Set<GenericListener>();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener: (type, listener) => {
      listeners.get(type)?.delete(listener);
    },
    dispatch: (type, event) => {
      for (const listener of Array.from(listeners.get(type) ?? [])) {
        listener(event);
      }
    },
    remove: () => {
      node.removed = true;
    },
  };

  Object.defineProperty(node, "innerHTML", {
    get: () => "",
    set: () => {
      innerHTMLWrites += 1;
    },
  });

  return node;
}

interface FakeElement {
  id: string;
  hidden: boolean;
  disabled: boolean;
  value: string;
  textContent: string;
  dataset: Record<string, string>;
  style: Record<string, string>;
  children: FakeNode[];
  scrollTop: number;
  scrollHeight: number;
  focusCount: number;
  addEventListener: (type: string, listener: GenericListener) => void;
  removeEventListener: (type: string, listener: GenericListener) => void;
  dispatch: (type: string, event?: unknown) => void;
  click: () => void;
  focus: () => void;
  appendChild: (child: FakeNode) => FakeNode;
  replaceChildren: () => void;
}

function createFakeElement(
  id: string,
  options: { hidden?: boolean; dataset?: Record<string, string> } = {},
): FakeElement {
  const listeners = new Map<string, Set<GenericListener>>();
  const element: FakeElement = {
    id,
    hidden: options.hidden ?? false,
    disabled: false,
    value: "",
    textContent: "",
    dataset: { ...(options.dataset ?? {}) },
    style: {},
    children: [],
    scrollTop: 0,
    scrollHeight: 0,
    focusCount: 0,
    addEventListener: (type, listener) => {
      const set = listeners.get(type) ?? new Set<GenericListener>();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener: (type, listener) => {
      listeners.get(type)?.delete(listener);
    },
    dispatch: (type, event) => {
      for (const listener of Array.from(listeners.get(type) ?? [])) {
        listener(event);
      }
    },
    click: () => {
      element.dispatch("click");
    },
    focus: () => {
      element.focusCount += 1;
    },
    appendChild: (child) => {
      element.children.push(child);
      element.scrollHeight = element.children.length * 40;
      return child;
    },
    replaceChildren: () => {
      element.children = [];
      element.scrollHeight = 0;
    },
  };
  return element;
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
    ["#enter-button", createFakeElement("enter-button")],
    [
      "#connection-error",
      createFakeElement("connection-error", { hidden: true }),
    ],
    ["#queued-leave-button", createFakeElement("queued-leave-button")],
    ["#chat-leave-button", createFakeElement("chat-leave-button")],
    ["#countdown", createFakeElement("countdown")],
    ["#countdown-bar", createFakeElement("countdown-bar")],
    ["#chat-topic", createFakeElement("chat-topic", { hidden: true })],
    ["#chat-topic-text", createFakeElement("chat-topic-text")],
    ["#message-list", createFakeElement("message-list")],
    ["#system-notice", createFakeElement("system-notice", { hidden: true })],
    ["#char-count", createFakeElement("char-count", { hidden: true })],
    ["#chat-form", createFakeElement("chat-form")],
    ["#message-input", createFakeElement("message-input")],
    ["#ended-reason", createFakeElement("ended-reason")],
    ["#reload-button", createFakeElement("reload-button")],
    ["#reenter-button", createFakeElement("reenter-button")],
  ]);

  const ownerDocument = {
    createElement: (tagName: string) => createFakeNode(tagName),
  };

  const chattingSection = sections.find(
    (section) => section.dataset.screen === "CHATTING",
  );

  const rootCssProps = new Map<string, string>();

  const root = {
    dataset: {
      currentScreen: "CLOSED",
      keyboardOpen: "false",
    } as Record<string, string>,
    style: {
      setProperty: (name: string, value: string) => {
        rootCssProps.set(name, value);
      },
      removeProperty: (name: string) => {
        rootCssProps.delete(name);
      },
      getPropertyValue: (name: string) => rootCssProps.get(name) ?? "",
    },
    ownerDocument,
    querySelectorAll: (selector: string) =>
      selector === "[data-screen]" ? sections : [],
    querySelector: (selector: string) => {
      if (selector === '[data-screen="CHATTING"]') {
        return chattingSection ?? null;
      }
      return elements.get(selector) ?? null;
    },
  };

  return { root, rootCssProps, sections, elements, ownerDocument };
}

class FakeWebSocket {
  readonly url: string;
  readyState = 1;
  readonly sent: string[] = [];
  closeCalls = 0;
  throwOnSend = false;
  private readonly listeners = new Map<string, Set<GenericListener>>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: GenericListener): void {
    const set = this.listeners.get(type) ?? new Set<GenericListener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: GenericListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string): void {
    if (this.throwOnSend) {
      throw new Error("Socket send failed");
    }
    this.sent.push(data);
  }

  close(): void {
    this.closeCalls += 1;
    this.readyState = 3;
  }

  emitMessage(payload: unknown): void {
    const data =
      typeof payload === "string" ? payload : JSON.stringify(payload);
    this.dispatch("message", { data });
  }

  emitError(): void {
    this.dispatch("error", {});
  }

  emitClose(): void {
    this.readyState = 3;
    this.dispatch("close", {});
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  private dispatch(type: string, event: unknown): void {
    for (const listener of Array.from(this.listeners.get(type) ?? [])) {
      listener(event);
    }
  }
}

class FakeIntervalScheduler {
  private nextId = 1;
  private readonly timers = new Map<number, { fn: () => void; ms: number }>();

  setInterval = (fn: () => void, ms: number): number => {
    const id = this.nextId;
    this.nextId += 1;
    this.timers.set(id, { fn, ms });
    return id;
  };

  clearInterval = (id: number): void => {
    this.timers.delete(id);
  };

  activeCount(): number {
    return this.timers.size;
  }

  triggerByDelay(ms: number): void {
    for (const entry of Array.from(this.timers.values())) {
      if (entry.ms === ms) {
        entry.fn();
      }
    }
  }
}

interface FakeWindowTarget {
  turnstile?: FakeTurnstileApi;
  addEventListener: (type: string, listener: GenericListener) => void;
  removeEventListener: (type: string, listener: GenericListener) => void;
  dispatchBeforeUnload: () => {
    defaultPrevented: boolean;
    returnValue: unknown;
  };
  beforeUnloadListenerCount: () => number;
}

function createFakeWindowTarget(): FakeWindowTarget {
  const listeners = new Map<string, Set<GenericListener>>();
  return {
    addEventListener: (type, listener) => {
      const set = listeners.get(type) ?? new Set<GenericListener>();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener: (type, listener) => {
      listeners.get(type)?.delete(listener);
    },
    dispatchBeforeUnload: () => {
      const event = {
        defaultPrevented: false,
        returnValue: undefined as unknown,
        preventDefault() {
          event.defaultPrevented = true;
        },
      };
      for (const listener of Array.from(listeners.get("beforeunload") ?? [])) {
        listener(event);
      }
      return {
        defaultPrevented: event.defaultPrevented,
        returnValue: event.returnValue,
      };
    },
    beforeUnloadListenerCount: () => listeners.get("beforeunload")?.size ?? 0,
  };
}

interface TurnstileRenderOptions {
  sitekey: string;
  theme?: string;
  execution?: string;
  callback: (token: string) => void;
  "error-callback": () => void;
  "expired-callback": () => void;
  "timeout-callback": () => void;
}

interface FakeTurnstileApi {
  render: ReturnType<typeof vi.fn>;
  execute: ReturnType<typeof vi.fn>;
  reset: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
  lastOptions: () => TurnstileRenderOptions | null;
}

function createFakeTurnstileApi(): FakeTurnstileApi {
  let latestOptions: TurnstileRenderOptions | null = null;
  let nextWidgetIndex = 0;

  return {
    render: vi.fn((_container: unknown, options: TurnstileRenderOptions) => {
      latestOptions = options;
      const widgetId = `widget-${nextWidgetIndex}`;
      nextWidgetIndex += 1;
      return widgetId;
    }),
    execute: vi.fn(),
    reset: vi.fn(),
    remove: vi.fn(),
    lastOptions: () => latestOptions,
  };
}

function createFakeDocumentTarget() {
  const appendedScripts: FakeNode[] = [];
  const head = {
    appendChild: (node: FakeNode) => {
      appendedScripts.push(node);
      return node;
    },
  };
  return {
    title: DEFAULT_DOCUMENT_TITLE,
    head,
    appendedScripts,
    createElement: (tagName: string) => createFakeNode(tagName),
    querySelector: (selector: string) =>
      appendedScripts.find(
        (script) =>
          !script.removed && selector === `script[src="${script.src}"]`,
      ) ?? null,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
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
    expect(dom.elements.get("#enter-button")?.hidden).toBe(false);
    expect(dom.elements.get("#enter-button")?.textContent).toBe("入室する");
    expect(dom.elements.get("#enter-button")?.disabled).toBe(false);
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

  it("disables enter button by default when sitekey is empty in normal mode", () => {
    const dom = createFakeAppDom("");
    const shell = createAppShell(dom.root, {
      now: () => jst("2026-06-15T23:10:00.000"),
      location: { hostname: "yoru5.example", search: "" },
      reload: vi.fn(),
    });

    expect(shell.getScreen()).toBe("IDLE");
    expect(shell.isDevBypass()).toBe(false);
    expect(dom.elements.get("#turnstile-container")?.hidden).toBe(false);
    expect(dom.elements.get("#enter-button")?.hidden).toBe(false);
    expect(dom.elements.get("#enter-button")?.textContent).toBe("入室する");
    expect(dom.elements.get("#enter-button")?.disabled).toBe(true);

    shell.destroy();
  });

  it("configures unified enter button and hides Turnstile slot in localhost dev bypass mode", () => {
    const dom = createFakeAppDom("0x4AAAAAA_PUBLIC_KEY");
    const shell = createAppShell(dom.root, {
      now: () => jst("2026-06-15T12:00:00.000"),
      location: { hostname: "localhost", search: "?dev_bypass=1" },
      reload: vi.fn(),
    });

    expect(shell.getScreen()).toBe("IDLE");
    expect(shell.isDevBypass()).toBe(true);
    expect(dom.elements.get("#turnstile-container")?.hidden).toBe(true);
    expect(dom.elements.get("#enter-button")?.hidden).toBe(false);
    expect(dom.elements.get("#enter-button")?.textContent).toBe(
      "入室する（ローカル開発モード）",
    );
    expect(dom.elements.get("#enter-button")?.disabled).toBe(false);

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

    expect(html).toContain(`<title>${DEFAULT_DOCUMENT_TITLE}</title>`);
    expect(html).toContain("viewport-fit=cover");
    expect(html).toContain("interactive-widget=resizes-content");
    expect(html).toContain('data-keyboard-open="false"');
    expect(html).toContain(
      '<link rel="icon" type="image/svg+xml" href="/favicon.svg">',
    );
    expect(html).toContain('href="/style.css"');
    expect(html).toContain('<script type="module" src="/app.js"></script>');
    expect(html).toContain('id="turnstile-container"');
    expect(html).toContain('id="enter-button"');
    expect(html).not.toContain('id="dev-enter-button"');
    expect(html).toMatch(
      /<button[^>]*id="enter-button"(?![^>]*\bhidden\b)[^>]*>/,
    );
    expect(html).toContain('id="countdown-bar"');
    expect(html).toContain('id="chat-topic"');
    expect(html).toContain('id="chat-topic-text"');
    expect(html).toContain('id="char-count"');
    expect(html).toMatch(/id="turnstile-container"[^>]*\bdata-sitekey="/);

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

describe("buildWebSocketUrl", () => {
  it("builds wss/ws URLs with optional URL-encoded token", () => {
    expect(
      buildWebSocketUrl(
        { protocol: "https:", host: "yoru5.example" },
        "tok+1/2=3&4",
      ),
    ).toBe("wss://yoru5.example/ws?token=tok%2B1%2F2%3D3%264");

    expect(
      buildWebSocketUrl({ protocol: "http:", host: "127.0.0.1:8787" }, ""),
    ).toBe("ws://127.0.0.1:8787/ws");

    expect(
      buildWebSocketUrl({ protocol: "http:", host: "[::1]:8787" }, undefined),
    ).toBe("ws://[::1]:8787/ws");
  });

  it("returns null for missing or invalid host values", () => {
    expect(buildWebSocketUrl(null, "abc")).toBeNull();
    expect(
      buildWebSocketUrl({ protocol: "https:", host: "" }, "abc"),
    ).toBeNull();
    expect(
      buildWebSocketUrl({ protocol: "https:", host: "   " }, "abc"),
    ).toBeNull();
    expect(
      buildWebSocketUrl(
        { protocol: "https:", host: "yoru5.example/evil" },
        "abc",
      ),
    ).toBeNull();
    expect(
      buildWebSocketUrl(
        { protocol: "https:", host: "user@yoru5.example" },
        "abc",
      ),
    ).toBeNull();
    expect(
      buildWebSocketUrl(
        { protocol: "https:", host: "yoru5.example?foo=1" },
        "abc",
      ),
    ).toBeNull();
  });
});

describe("parseServerMessage", () => {
  it("parses all valid server protocol messages", () => {
    expect(parseServerMessage(JSON.stringify({ type: "pong" }))).toEqual({
      type: "pong",
    });
    expect(parseServerMessage(JSON.stringify({ type: "queued" }))).toEqual({
      type: "queued",
    });
    expect(
      parseServerMessage(
        JSON.stringify({ type: "matched", durationMs: 300_000 }),
      ),
    ).toEqual({ type: "matched", durationMs: 300_000 });
    expect(
      parseServerMessage(
        JSON.stringify({
          type: "matched",
          durationMs: 300_000,
          topic: "  今日いちばんおいしかったものは？ ",
        }),
      ),
    ).toEqual({
      type: "matched",
      durationMs: 300_000,
      topic: "今日いちばんおいしかったものは？",
    });
    expect(
      parseServerMessage(
        JSON.stringify({ type: "matched", durationMs: 300_000, topic: "   " }),
      ),
    ).toEqual({ type: "matched", durationMs: 300_000 });
    expect(
      parseServerMessage(JSON.stringify({ type: "matched", durationMs: 0 })),
    ).toEqual({ type: "matched", durationMs: 0 });
    expect(
      parseServerMessage(JSON.stringify({ type: "message", text: "hello" })),
    ).toEqual({ type: "message", text: "hello" });
    expect(
      parseServerMessage(JSON.stringify({ type: "error", code: "RATE_LIMIT" })),
    ).toEqual({ type: "error", code: "RATE_LIMIT" });
    expect(
      parseServerMessage(JSON.stringify({ type: "error", code: "TOO_LONG" })),
    ).toEqual({ type: "error", code: "TOO_LONG" });
    expect(
      parseServerMessage(
        JSON.stringify({ type: "disconnected", reason: "TIMEOUT" }),
      ),
    ).toEqual({ type: "disconnected", reason: "TIMEOUT" });
  });

  it("rejects malformed payloads safely", () => {
    for (const bad of [
      null,
      123,
      "not json",
      "null",
      "[]",
      JSON.stringify({ type: "unknown" }),
      JSON.stringify({ type: "matched", durationMs: -1 }),
      JSON.stringify({ type: "matched", durationMs: "300000" }),
      JSON.stringify({ type: "matched", durationMs: 300_000, topic: 123 }),
      JSON.stringify({ type: "message", text: 42 }),
      JSON.stringify({ type: "error", code: "OTHER" }),
      JSON.stringify({ type: "error", code: "toString" }),
      JSON.stringify({ type: "disconnected", reason: 123 }),
    ]) {
      expect(parseServerMessage(bad)).toBeNull();
    }
  });
});

describe("formatErrorCode", () => {
  it("formats known protocol ErrorCode values and returns null otherwise", () => {
    const codes: readonly ErrorCode[] = ["RATE_LIMIT", "TOO_LONG"];
    for (const code of codes) {
      expect(formatErrorCode(code)).toBe(ERROR_CODE_MESSAGES[code]);
    }
    expect(formatErrorCode("UNKNOWN")).toBeNull();
    expect(formatErrorCode("toString")).toBeNull();
    expect(formatErrorCode("")).toBeNull();
  });
});

describe("shouldSendOnKeydown", () => {
  it("allows only unmodified non-composing Enter keydowns", () => {
    expect(
      shouldSendOnKeydown({
        key: "Enter",
        isComposing: false,
        keyCode: 13,
        shiftKey: false,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
      }),
    ).toBe(true);

    expect(
      shouldSendOnKeydown({ key: "Enter", isComposing: true, keyCode: 13 }),
    ).toBe(false);
    expect(
      shouldSendOnKeydown(
        { key: "Enter", isComposing: false, keyCode: 13 },
        true,
      ),
    ).toBe(false);
    expect(
      shouldSendOnKeydown({ key: "Enter", isComposing: false, keyCode: 229 }),
    ).toBe(false);
    expect(shouldSendOnKeydown({ key: "Enter", shiftKey: true })).toBe(false);
    expect(shouldSendOnKeydown({ key: "Enter", altKey: true })).toBe(false);
    expect(shouldSendOnKeydown({ key: "Enter", ctrlKey: true })).toBe(false);
    expect(shouldSendOnKeydown({ key: "Enter", metaKey: true })).toBe(false);
    expect(shouldSendOnKeydown({ key: "a" })).toBe(false);
    expect(shouldSendOnKeydown(null)).toBe(false);
  });
});

describe("validateOutgoingMessage and checkClientRateLimit", () => {
  it("matches server moderation limits", () => {
    expect(MAX_MESSAGE_LENGTH).toBe(SERVER_MAX_MESSAGE_LENGTH);
    expect(RATE_LIMIT_WINDOW_MS).toBe(SERVER_RATE_LIMIT_WINDOW_MS);
    expect(RATE_LIMIT_THRESHOLD).toBe(SERVER_RATE_LIMIT_THRESHOLD);
  });

  it("ignores empty, whitespace-only, non-string, and control-character inputs", () => {
    expect(validateOutgoingMessage("")).toEqual({ kind: "ignore" });
    expect(validateOutgoingMessage("   \t\n ")).toEqual({ kind: "ignore" });
    expect(validateOutgoingMessage(null)).toEqual({ kind: "ignore" });
    expect(validateOutgoingMessage("hello\nworld")).toEqual({
      kind: "ignore",
    });
    expect(validateOutgoingMessage("hello\x00world")).toEqual({
      kind: "ignore",
    });
    expect(validateOutgoingMessage("hello\x7f")).toEqual({ kind: "ignore" });
  });

  it("enforces the 200 UTF-16 code-unit length boundary and preserves valid text", () => {
    const exact = "あ".repeat(200);
    const over = "あ".repeat(201);
    expect(validateOutgoingMessage(" hello ")).toEqual({
      kind: "allow",
      text: " hello ",
    });
    expect(validateOutgoingMessage("<b>xss</b>")).toEqual({
      kind: "allow",
      text: "<b>xss</b>",
    });
    expect(validateOutgoingMessage(exact)).toEqual({
      kind: "allow",
      text: exact,
    });
    expect(validateOutgoingMessage(over)).toEqual({
      kind: "error",
      code: "TOO_LONG",
    });
  });

  it("blocks the 5th message inside a 10-second sliding window and allows once expired", () => {
    const r1 = checkClientRateLimit([], 1000);
    expect(r1).toEqual({ kind: "allow", timestamps: [1000] });

    const r2 = checkClientRateLimit(r1.timestamps, 2000);
    const r3 = checkClientRateLimit(r2.timestamps, 3000);
    const r4 = checkClientRateLimit(r3.timestamps, 4000);
    expect(r4).toEqual({
      kind: "allow",
      timestamps: [1000, 2000, 3000, 4000],
    });

    const r5 = checkClientRateLimit(r4.timestamps, 5000);
    expect(r5).toEqual({
      kind: "error",
      code: "RATE_LIMIT",
      timestamps: [1000, 2000, 3000, 4000],
    });

    const r5AfterExpiry = checkClientRateLimit(r5.timestamps, 11_000);
    expect(r5AfterExpiry).toEqual({
      kind: "allow",
      timestamps: [2000, 3000, 4000, 11_000],
    });
  });

  it("formats remaining character hints only at or above CHAR_COUNT_THRESHOLD and calculates retry delay", () => {
    expect(CHAR_COUNT_THRESHOLD).toBe(180);
    expect(formatCharCountHint(0)).toBe("");
    expect(formatCharCountHint(179)).toBe("");
    expect(formatCharCountHint(180)).toBe("あと 20 文字");
    expect(formatCharCountHint(200)).toBe("あと 0 文字");
    expect(formatCharCountHint(203)).toBe("3 文字超過しています");

    expect(getRateLimitRetryDelayMs([1000, 2000, 3000], 4000)).toBe(0);
    expect(getRateLimitRetryDelayMs([1000, 2000, 3000, 4000], 5000)).toBe(6000);
    expect(getRateLimitRetryDelayMs([1000, 2000, 3000, 4000], 11_000)).toBe(0);
  });

  it("computes mobile viewport height, scroll reset, and keyboard state across iOS Safari and Android Chrome", () => {
    expect(KEYBOARD_OPEN_THRESHOLD_PX).toBe(120);

    const initial = computeViewportLayout({
      innerHeight: 800,
      visualViewportHeight: 800,
      visualViewportWidth: 390,
      visualViewportOffsetTop: 0,
      visualViewportScale: 1,
      isInputFocused: false,
    });
    expect(initial).toEqual({
      appHeightPx: 800,
      keyboardOpen: false,
      shouldResetScroll: false,
      baselineHeight: 800,
      baselineWidth: 390,
    });

    const iosKeyboard = computeViewportLayout({
      innerHeight: 800,
      visualViewportHeight: 460,
      visualViewportWidth: 390,
      visualViewportOffsetTop: 112,
      visualViewportScale: 1,
      baselineHeight: initial.baselineHeight,
      baselineWidth: initial.baselineWidth,
      isInputFocused: true,
    });
    expect(iosKeyboard).toEqual({
      appHeightPx: 460,
      keyboardOpen: true,
      shouldResetScroll: true,
      baselineHeight: 800,
      baselineWidth: 390,
    });

    const androidKeyboard = computeViewportLayout({
      innerHeight: 460,
      visualViewportHeight: 460,
      visualViewportWidth: 390,
      visualViewportOffsetTop: 0,
      visualViewportScale: 1,
      baselineHeight: initial.baselineHeight,
      baselineWidth: initial.baselineWidth,
      isInputFocused: true,
    });
    expect(androidKeyboard).toEqual({
      appHeightPx: 460,
      keyboardOpen: true,
      shouldResetScroll: false,
      baselineHeight: 800,
      baselineWidth: 390,
    });

    const rotatedLandscape = computeViewportLayout({
      innerHeight: 390,
      visualViewportHeight: 390,
      visualViewportWidth: 844,
      visualViewportOffsetTop: 0,
      visualViewportScale: 1,
      baselineHeight: initial.baselineHeight,
      baselineWidth: initial.baselineWidth,
      isInputFocused: true,
    });
    expect(rotatedLandscape.keyboardOpen).toBe(false);
    expect(rotatedLandscape.baselineHeight).toBe(390);

    const pinchZoomed = computeViewportLayout({
      innerHeight: 800,
      visualViewportHeight: 500,
      visualViewportWidth: 260,
      visualViewportOffsetTop: 80,
      visualViewportScale: 1.5,
      baselineHeight: 800,
      baselineWidth: 390,
      isInputFocused: true,
    });
    expect(pinchZoomed).toEqual({
      appHeightPx: null,
      keyboardOpen: false,
      shouldResetScroll: false,
      baselineHeight: 800,
      baselineWidth: 390,
    });
  });
});

describe("createAppShell chat extensions", () => {
  it("renders messages with textContent, scrolls list, toggles notice/dev button, and invokes onReenter", () => {
    const dom = createFakeAppDom("0x4AAAAAA");
    const onReenter = vi.fn();
    const shell = createAppShell(dom.root, {
      now: () => jst("2026-06-15T23:10:00.000"),
      location: { hostname: "localhost", search: "?dev_bypass=1" },
      reload: vi.fn(),
      onReenter,
    });

    shell.appendMessage("self", "hello");
    shell.appendMessage("partner", "<b>xss</b>");

    const messageList = dom.elements.get("#message-list");
    expect(messageList?.children).toHaveLength(2);
    expect(messageList?.children[0]?.className).toBe("message message-self");
    expect(messageList?.children[0]?.textContent).toBe("hello");
    expect(messageList?.children[0]?.innerHTMLWrites).toBe(0);
    expect(messageList?.children[1]?.className).toBe("message message-partner");
    expect(messageList?.children[1]?.textContent).toBe("<b>xss</b>");
    expect(messageList?.children[1]?.innerHTMLWrites).toBe(0);
    expect(messageList?.scrollTop).toBe(messageList?.scrollHeight);

    shell.clearMessages();
    expect(messageList?.children).toHaveLength(0);

    shell.setSystemNotice(ERROR_CODE_MESSAGES.RATE_LIMIT);
    expect(dom.elements.get("#system-notice")?.hidden).toBe(false);
    expect(dom.elements.get("#system-notice")?.textContent).toBe(
      ERROR_CODE_MESSAGES.RATE_LIMIT,
    );
    shell.setSystemNotice("");
    expect(dom.elements.get("#system-notice")?.hidden).toBe(true);

    shell.setEnterDisabled(true);
    expect(dom.elements.get("#enter-button")?.disabled).toBe(true);
    shell.setEnterDisabled(false);
    expect(dom.elements.get("#enter-button")?.disabled).toBe(false);

    shell.setScreen("ENDED");
    dom.elements.get("#reenter-button")?.click();
    expect(onReenter).toHaveBeenCalledTimes(1);
    expect(onReenter).toHaveBeenCalledWith("IDLE");

    shell.destroy();
  });

  it("syncs root currentScreen, countdown progress bar width, and ending-soon state", () => {
    const dom = createFakeAppDom("0x4AAAAAA");
    const shell = createAppShell(dom.root, {
      now: () => jst("2026-06-15T23:10:00.000"),
      location: { hostname: "yoru5.example", search: "" },
      reload: vi.fn(),
    });
    const chatCard = dom.sections.find(
      (section) => section.dataset.screen === "CHATTING",
    );
    const bar = dom.elements.get("#countdown-bar");

    expect(dom.root.dataset.currentScreen).toBe("IDLE");
    shell.setScreen("CHATTING");
    expect(dom.root.dataset.currentScreen).toBe("CHATTING");

    shell.setCountdown(300_000, 300_000);
    expect(bar?.style.width).toBe("100.00%");
    expect(chatCard?.dataset.ending).toBe("false");

    shell.setCountdown(150_000, 300_000);
    expect(bar?.style.width).toBe("50.00%");
    expect(chatCard?.dataset.ending).toBe("false");

    shell.setCountdown(ENDING_SOON_MS, 300_000);
    expect(bar?.style.width).toBe("10.00%");
    expect(chatCard?.dataset.ending).toBe("true");

    shell.setCountdown(0, 300_000);
    expect(bar?.style.width).toBe("0.00%");
    expect(chatCard?.dataset.ending).toBe("false");

    shell.destroy();
  });
});

describe("createChatClient", () => {
  it("runs dev-bypass connect, ping, countdown, chat I/O, IME guard, and clean ENDED without reconnecting", () => {
    const dom = createFakeAppDom("0x4AAAAAA");
    let nowMs = jst("2026-06-15T12:00:00.000");
    const scheduler = new FakeIntervalScheduler();
    const windowTarget = createFakeWindowTarget();
    const documentTarget = createFakeDocumentTarget();
    const sockets: FakeWebSocket[] = [];
    const loadTurnstile = vi.fn();

    let client: ReturnType<typeof createChatClient> | null = null;
    const shell = createAppShell(dom.root, {
      now: () => nowMs,
      location: {
        protocol: "http:",
        host: "localhost:8787",
        hostname: "localhost",
        search: "?dev_bypass=1",
      },
      reload: vi.fn(),
      onReenter: (nextScreen: string) => client?.handleReenter(nextScreen),
    });

    client = createChatClient({
      root: dom.root,
      shell,
      location: {
        protocol: "http:",
        host: "localhost:8787",
        hostname: "localhost",
        search: "?dev_bypass=1",
      },
      now: () => nowMs,
      createWebSocket: (url: string) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      loadTurnstile,
      setIntervalFn: scheduler.setInterval,
      clearIntervalFn: scheduler.clearInterval,
      windowTarget,
      documentTarget,
    });

    expect(loadTurnstile).not.toHaveBeenCalled();
    expect(client.getPhase()).toBe("IDLE");

    dom.elements.get("#enter-button")?.click();
    expect(client.getPhase()).toBe("CONNECTING");
    expect(dom.elements.get("#enter-button")?.disabled).toBe(true);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.url).toBe("ws://localhost:8787/ws");

    sockets[0]?.emitMessage({ type: "queued" });
    expect(client.getPhase()).toBe("QUEUED");
    expect(shell.getScreen()).toBe("QUEUED");
    expect(windowTarget.beforeUnloadListenerCount()).toBe(1);

    const unloadResult = windowTarget.dispatchBeforeUnload();
    expect(unloadResult.defaultPrevented).toBe(true);
    expect(unloadResult.returnValue).toBe("");

    scheduler.triggerByDelay(PING_INTERVAL_MS);
    expect(sockets[0]?.sent).toEqual([JSON.stringify({ type: "ping" })]);

    sockets[0]?.emitMessage({ type: "matched", durationMs: 300_000 });
    expect(client.getPhase()).toBe("CHATTING");
    expect(shell.getScreen()).toBe("CHATTING");
    expect(documentTarget.title).toBe(MATCHED_DOCUMENT_TITLE);
    expect(dom.elements.get("#countdown")?.textContent).toBe("05:00");
    expect(dom.elements.get("#message-input")?.focusCount).toBe(1);

    nowMs += 61_000;
    scheduler.triggerByDelay(COUNTDOWN_TICK_MS);
    expect(dom.elements.get("#countdown")?.textContent).toBe("03:59");

    sockets[0]?.emitMessage({
      type: "message",
      text: '<img src=x onerror="alert(1)">',
    });
    const list = dom.elements.get("#message-list");
    expect(list?.children).toHaveLength(1);
    expect(list?.children[0]?.className).toBe("message message-partner");
    expect(list?.children[0]?.textContent).toBe(
      '<img src=x onerror="alert(1)">',
    );
    expect(list?.children[0]?.innerHTMLWrites).toBe(0);

    sockets[0]?.emitMessage({ type: "error", code: "RATE_LIMIT" });
    expect(dom.elements.get("#system-notice")?.hidden).toBe(false);
    expect(dom.elements.get("#system-notice")?.textContent).toBe(
      ERROR_CODE_MESSAGES.RATE_LIMIT,
    );
    expect(client.getPhase()).toBe("CHATTING");

    const input = dom.elements.get("#message-input");
    const form = dom.elements.get("#chat-form");
    if (!input || !form) {
      throw new Error("Missing chat elements");
    }

    input.value = "変換中";
    let prevented = false;
    input.dispatch("keydown", {
      key: "Enter",
      isComposing: true,
      keyCode: 13,
      preventDefault: () => {
        prevented = true;
      },
    });
    expect(prevented).toBe(false);
    expect(sockets[0]?.sent).toHaveLength(1);

    input.dispatch("compositionstart");
    input.dispatch("keydown", {
      key: "Enter",
      isComposing: false,
      keyCode: 13,
      preventDefault: () => {
        prevented = true;
      },
    });
    form.dispatch("submit", { preventDefault: () => {} });
    expect(sockets[0]?.sent).toHaveLength(1);

    input.dispatch("compositionend");
    input.value = "   ";
    input.dispatch("keydown", {
      key: "Enter",
      isComposing: false,
      keyCode: 13,
      preventDefault: () => {
        prevented = true;
      },
    });
    expect(sockets[0]?.sent).toHaveLength(1);

    input.value = "こんにちは";
    prevented = false;
    input.dispatch("keydown", {
      key: "Enter",
      isComposing: false,
      keyCode: 13,
      preventDefault: () => {
        prevented = true;
      },
    });
    expect(prevented).toBe(true);
    expect(input.value).toBe("");
    expect(dom.elements.get("#system-notice")?.hidden).toBe(true);
    expect(list?.children[1]?.className).toBe("message message-self");
    expect(list?.children[1]?.textContent).toBe("こんにちは");
    expect(sockets[0]?.sent[1]).toBe(
      JSON.stringify({ type: "message", text: "こんにちは" }),
    );

    nowMs += 240_000;
    scheduler.triggerByDelay(COUNTDOWN_TICK_MS);
    expect(dom.elements.get("#countdown")?.textContent).toBe("00:00");

    sockets[0]?.emitMessage({ type: "disconnected", reason: "TIMEOUT" });
    expect(client.getPhase()).toBe("ENDED");
    expect(shell.getScreen()).toBe("ENDED");
    expect(dom.elements.get("#ended-reason")?.textContent).toBe(
      DISCONNECT_REASON_MESSAGES.TIMEOUT,
    );
    expect(documentTarget.title).toBe(DEFAULT_DOCUMENT_TITLE);
    expect(windowTarget.beforeUnloadListenerCount()).toBe(0);
    expect(scheduler.activeCount()).toBe(0);
    expect(sockets[0]?.closeCalls).toBe(1);
    expect(sockets).toHaveLength(1);

    dom.elements.get("#reenter-button")?.click();
    expect(client.getPhase()).toBe("IDLE");
    expect(shell.getScreen()).toBe("IDLE");
    expect(list?.children).toHaveLength(0);
    expect(dom.elements.get("#countdown")?.textContent).toBe("05:00");
    expect(dom.elements.get("#enter-button")?.disabled).toBe(false);

    client.destroy();
    shell.destroy();
  });

  it("renders Turnstile in dark explicit-execute mode, resets on IDLE return without synchronous reset on click, and removes on CLOSED reenter", async () => {
    const dom = createFakeAppDom("0x4AAAAAA_LIVE");
    let nowMs = jst("2026-06-15T23:10:00.000");
    const turnstile = createFakeTurnstileApi();
    const loadTurnstile = vi.fn().mockResolvedValue(turnstile);
    const sockets: FakeWebSocket[] = [];
    const windowTarget = createFakeWindowTarget();
    const documentTarget = createFakeDocumentTarget();
    const enterButton = dom.elements.get("#enter-button");

    let client: ReturnType<typeof createChatClient> | null = null;
    const shell = createAppShell(dom.root, {
      now: () => nowMs,
      location: {
        protocol: "https:",
        host: "yoru5.example",
        hostname: "yoru5.example",
        search: "",
      },
      reload: vi.fn(),
      onReenter: (nextScreen: string) => client?.handleReenter(nextScreen),
    });

    client = createChatClient({
      root: dom.root,
      shell,
      location: {
        protocol: "https:",
        host: "yoru5.example",
        hostname: "yoru5.example",
        search: "",
      },
      now: () => nowMs,
      createWebSocket: (url: string) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      loadTurnstile,
      windowTarget,
      documentTarget,
    });

    expect(loadTurnstile).toHaveBeenCalledTimes(1);
    await flushMicrotasks();
    expect(turnstile.render).toHaveBeenCalledTimes(1);

    const options = turnstile.lastOptions();
    expect(options?.sitekey).toBe("0x4AAAAAA_LIVE");
    expect(options?.theme).toBe("dark");
    expect(options?.execution).toBe("execute");

    expect(turnstile.execute).not.toHaveBeenCalled();
    expect(turnstile.reset).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(0);
    expect(enterButton?.disabled).toBe(false);

    options?.callback("unsolicited-token");
    expect(client.getPhase()).toBe("IDLE");
    expect(sockets).toHaveLength(0);

    enterButton?.click();
    expect(client.getPhase()).toBe("VERIFYING");
    expect(enterButton?.disabled).toBe(true);
    expect(turnstile.reset).not.toHaveBeenCalled();
    expect(turnstile.execute).toHaveBeenCalledTimes(1);
    expect(turnstile.execute).toHaveBeenCalledWith("widget-0");
    expect(sockets).toHaveLength(0);

    options?.callback("token/abc+1");
    expect(client.getPhase()).toBe("CONNECTING");
    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.url).toBe(
      "wss://yoru5.example/ws?token=token%2Fabc%2B1",
    );

    sockets[0]?.emitError();
    sockets[0]?.emitClose();
    expect(client.getPhase()).toBe("IDLE");
    expect(shell.getScreen()).toBe("IDLE");
    expect(enterButton?.disabled).toBe(false);
    expect(dom.elements.get("#connection-error")?.hidden).toBe(false);
    expect(dom.elements.get("#connection-error")?.textContent).toBe(
      CONNECTION_ERROR_MESSAGE,
    );
    expect(turnstile.reset).toHaveBeenCalledTimes(1);
    expect(turnstile.reset).toHaveBeenCalledWith("widget-0");
    expect(turnstile.execute).toHaveBeenCalledTimes(1);

    options?.callback("idle-token");
    options?.["error-callback"]();
    options?.["expired-callback"]();
    options?.["timeout-callback"]();
    expect(client.getPhase()).toBe("IDLE");
    expect(turnstile.reset).toHaveBeenCalledTimes(1);
    expect(turnstile.execute).toHaveBeenCalledTimes(1);

    enterButton?.click();
    expect(client.getPhase()).toBe("VERIFYING");
    expect(enterButton?.disabled).toBe(true);
    expect(dom.elements.get("#connection-error")?.hidden).toBe(true);
    expect(turnstile.reset).toHaveBeenCalledTimes(1);
    expect(turnstile.execute).toHaveBeenCalledTimes(2);
    expect(turnstile.execute).toHaveBeenLastCalledWith("widget-0");

    options?.callback("token-2");
    expect(client.getPhase()).toBe("CONNECTING");
    sockets[1]?.emitMessage({ type: "queued" });
    sockets[1]?.emitMessage({ type: "disconnected", reason: "CLOSED" });
    expect(client.getPhase()).toBe("ENDED");

    dom.elements.get("#reenter-button")?.click();
    expect(client.getPhase()).toBe("IDLE");
    expect(shell.getScreen()).toBe("IDLE");
    expect(enterButton?.disabled).toBe(false);
    expect(turnstile.render).toHaveBeenCalledTimes(1);
    expect(turnstile.reset).toHaveBeenCalledTimes(2);
    expect(turnstile.reset).toHaveBeenLastCalledWith("widget-0");
    expect(turnstile.execute).toHaveBeenCalledTimes(2);

    enterButton?.click();
    expect(turnstile.reset).toHaveBeenCalledTimes(2);
    expect(turnstile.execute).toHaveBeenCalledTimes(3);
    options?.callback("token-3");
    sockets[2]?.emitMessage({ type: "queued" });
    sockets[2]?.emitMessage({ type: "disconnected", reason: "CLOSED" });

    nowMs = jst("2026-06-15T23:56:00.000");
    dom.elements.get("#reenter-button")?.click();
    expect(client.getPhase()).toBe("CLOSED");
    expect(shell.getScreen()).toBe("CLOSED");
    expect(turnstile.remove).toHaveBeenCalledWith("widget-0");

    client.destroy();
    shell.destroy();
  });

  it("returns to IDLE with error and resets on Turnstile error-callback and expired-callback during VERIFYING", async () => {
    const dom = createFakeAppDom("0x4AAAAAA_ERR");
    const turnstile = createFakeTurnstileApi();
    const loadTurnstile = vi.fn().mockResolvedValue(turnstile);
    const sockets: FakeWebSocket[] = [];
    const enterButton = dom.elements.get("#enter-button");

    const shell = createAppShell(dom.root, {
      now: () => jst("2026-06-15T23:10:00.000"),
      location: {
        protocol: "https:",
        host: "yoru5.example",
        hostname: "yoru5.example",
        search: "",
      },
    });

    const client = createChatClient({
      root: dom.root,
      shell,
      location: {
        protocol: "https:",
        host: "yoru5.example",
        hostname: "yoru5.example",
        search: "",
      },
      createWebSocket: (url: string) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      loadTurnstile,
    });

    await flushMicrotasks();
    const options = turnstile.lastOptions();

    options?.["expired-callback"]();
    options?.["error-callback"]();
    options?.["timeout-callback"]();
    expect(client.getPhase()).toBe("IDLE");
    expect(dom.elements.get("#connection-error")?.hidden).toBe(true);
    expect(turnstile.reset).not.toHaveBeenCalled();

    enterButton?.click();
    expect(client.getPhase()).toBe("VERIFYING");
    expect(enterButton?.disabled).toBe(true);
    expect(turnstile.reset).not.toHaveBeenCalled();
    expect(turnstile.execute).toHaveBeenCalledTimes(1);

    options?.["error-callback"]();
    expect(client.getPhase()).toBe("IDLE");
    expect(enterButton?.disabled).toBe(false);
    expect(dom.elements.get("#connection-error")?.hidden).toBe(false);
    expect(dom.elements.get("#connection-error")?.textContent).toBe(
      CONNECTION_ERROR_MESSAGE,
    );
    expect(turnstile.reset).toHaveBeenCalledTimes(1);
    expect(turnstile.reset).toHaveBeenLastCalledWith("widget-0");
    expect(turnstile.execute).toHaveBeenCalledTimes(1);

    enterButton?.click();
    expect(client.getPhase()).toBe("VERIFYING");
    expect(turnstile.reset).toHaveBeenCalledTimes(1);
    expect(turnstile.execute).toHaveBeenCalledTimes(2);

    options?.["expired-callback"]();
    expect(client.getPhase()).toBe("IDLE");
    expect(enterButton?.disabled).toBe(false);
    expect(dom.elements.get("#connection-error")?.hidden).toBe(false);
    expect(dom.elements.get("#connection-error")?.textContent).toBe(
      CONNECTION_ERROR_MESSAGE,
    );
    expect(turnstile.reset).toHaveBeenCalledTimes(2);
    expect(turnstile.reset).toHaveBeenLastCalledWith("widget-0");
    expect(turnstile.execute).toHaveBeenCalledTimes(2);

    enterButton?.click();
    expect(turnstile.reset).toHaveBeenCalledTimes(2);
    expect(turnstile.execute).toHaveBeenCalledTimes(3);
    options?.callback("tok-after-retry");
    expect(client.getPhase()).toBe("CONNECTING");
    expect(sockets).toHaveLength(1);

    client.destroy();
    shell.destroy();
  });

  it("handles Turnstile timeout-callback during VERIFYING, ignores callbacks fired during reset, and executes on next click without extra reset", async () => {
    const dom = createFakeAppDom("0x4AAAAAA_TIMEOUT");
    const turnstile = createFakeTurnstileApi();
    const loadTurnstile = vi.fn().mockResolvedValue(turnstile);
    const sockets: FakeWebSocket[] = [];
    const enterButton = dom.elements.get("#enter-button");

    const shell = createAppShell(dom.root, {
      now: () => jst("2026-06-15T23:10:00.000"),
      location: {
        protocol: "https:",
        host: "yoru5.example",
        hostname: "yoru5.example",
        search: "",
      },
    });

    const client = createChatClient({
      root: dom.root,
      shell,
      location: {
        protocol: "https:",
        host: "yoru5.example",
        hostname: "yoru5.example",
        search: "",
      },
      createWebSocket: (url: string) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      loadTurnstile,
    });

    await flushMicrotasks();
    const options = turnstile.lastOptions();

    turnstile.reset.mockImplementationOnce(() => {
      options?.["error-callback"]();
      options?.["timeout-callback"]();
      options?.callback("stale-during-reset");
    });

    enterButton?.click();
    expect(client.getPhase()).toBe("VERIFYING");
    expect(enterButton?.disabled).toBe(true);
    expect(turnstile.reset).not.toHaveBeenCalled();
    expect(turnstile.execute).toHaveBeenCalledTimes(1);

    options?.["timeout-callback"]();
    expect(client.getPhase()).toBe("IDLE");
    expect(enterButton?.disabled).toBe(false);
    expect(dom.elements.get("#connection-error")?.hidden).toBe(false);
    expect(dom.elements.get("#connection-error")?.textContent).toBe(
      CONNECTION_ERROR_MESSAGE,
    );
    expect(turnstile.reset).toHaveBeenCalledTimes(1);
    expect(turnstile.reset).toHaveBeenCalledWith("widget-0");
    expect(turnstile.execute).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(0);

    enterButton?.click();
    expect(client.getPhase()).toBe("VERIFYING");
    expect(enterButton?.disabled).toBe(true);
    expect(turnstile.reset).toHaveBeenCalledTimes(1);
    expect(turnstile.execute).toHaveBeenCalledTimes(2);
    expect(turnstile.execute).toHaveBeenLastCalledWith("widget-0");

    options?.callback("tok-after-timeout");
    expect(client.getPhase()).toBe("CONNECTING");
    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.url).toBe(
      "wss://yoru5.example/ws?token=tok-after-timeout",
    );

    client.destroy();
    shell.destroy();
  });

  it("removes the Turnstile widget if reset throws and re-renders cleanly on the next enter click", async () => {
    const dom = createFakeAppDom("0x4AAAAAA_RESET_THROW");
    const turnstile = createFakeTurnstileApi();
    turnstile.reset.mockImplementationOnce(() => {
      throw new Error("reset failed");
    });
    const loadTurnstile = vi.fn().mockResolvedValue(turnstile);
    const sockets: FakeWebSocket[] = [];
    const enterButton = dom.elements.get("#enter-button");

    const shell = createAppShell(dom.root, {
      now: () => jst("2026-06-15T23:10:00.000"),
      location: {
        protocol: "https:",
        host: "yoru5.example",
        hostname: "yoru5.example",
        search: "",
      },
    });

    const client = createChatClient({
      root: dom.root,
      shell,
      location: {
        protocol: "https:",
        host: "yoru5.example",
        hostname: "yoru5.example",
        search: "",
      },
      createWebSocket: (url: string) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      loadTurnstile,
    });

    await flushMicrotasks();
    expect(turnstile.render).toHaveBeenCalledTimes(1);

    enterButton?.click();
    expect(client.getPhase()).toBe("VERIFYING");
    expect(turnstile.execute).toHaveBeenCalledTimes(1);
    expect(turnstile.execute).toHaveBeenLastCalledWith("widget-0");

    turnstile.lastOptions()?.["error-callback"]();
    expect(client.getPhase()).toBe("IDLE");
    expect(enterButton?.disabled).toBe(false);
    expect(dom.elements.get("#connection-error")?.textContent).toBe(
      CONNECTION_ERROR_MESSAGE,
    );
    expect(turnstile.reset).toHaveBeenCalledTimes(1);
    expect(turnstile.reset).toHaveBeenCalledWith("widget-0");
    expect(turnstile.remove).toHaveBeenCalledTimes(1);
    expect(turnstile.remove).toHaveBeenCalledWith("widget-0");

    enterButton?.click();
    expect(client.getPhase()).toBe("VERIFYING");
    await flushMicrotasks();

    expect(turnstile.render).toHaveBeenCalledTimes(2);
    expect(turnstile.reset).toHaveBeenCalledTimes(1);
    expect(turnstile.execute).toHaveBeenCalledTimes(2);
    expect(turnstile.execute).toHaveBeenLastCalledWith("widget-1");

    turnstile.lastOptions()?.callback("tok-after-rerender");
    expect(client.getPhase()).toBe("CONNECTING");
    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.url).toBe(
      "wss://yoru5.example/ws?token=tok-after-rerender",
    );

    client.destroy();
    shell.destroy();
  });

  it("executes Turnstile once rendered when #enter-button is clicked while script is still loading", async () => {
    const dom = createFakeAppDom("0x4AAAAAA_PENDING");
    const turnstile = createFakeTurnstileApi();
    let resolveTurnstile: (api: FakeTurnstileApi) => void = () => {};
    const loadTurnstile = vi.fn(
      () =>
        new Promise<FakeTurnstileApi>((resolve) => {
          resolveTurnstile = resolve;
        }),
    );
    const sockets: FakeWebSocket[] = [];
    const enterButton = dom.elements.get("#enter-button");

    const shell = createAppShell(dom.root, {
      now: () => jst("2026-06-15T23:10:00.000"),
      location: {
        protocol: "https:",
        host: "yoru5.example",
        hostname: "yoru5.example",
        search: "",
      },
    });

    const client = createChatClient({
      root: dom.root,
      shell,
      location: {
        protocol: "https:",
        host: "yoru5.example",
        hostname: "yoru5.example",
        search: "",
      },
      createWebSocket: (url: string) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      loadTurnstile,
    });

    expect(loadTurnstile).toHaveBeenCalledTimes(1);
    expect(turnstile.render).not.toHaveBeenCalled();

    enterButton?.click();
    expect(client.getPhase()).toBe("VERIFYING");
    expect(enterButton?.disabled).toBe(true);
    expect(loadTurnstile).toHaveBeenCalledTimes(1);

    resolveTurnstile(turnstile);
    await flushMicrotasks();

    expect(turnstile.render).toHaveBeenCalledTimes(1);
    expect(turnstile.reset).not.toHaveBeenCalled();
    expect(turnstile.execute).toHaveBeenCalledTimes(1);
    expect(turnstile.execute).toHaveBeenCalledWith("widget-0");

    turnstile.lastOptions()?.callback("pending-token");
    expect(client.getPhase()).toBe("CONNECTING");
    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.url).toBe("wss://yoru5.example/ws?token=pending-token");

    client.destroy();
    shell.destroy();
  });

  it("recovers to IDLE when Turnstile script load or execute/reset throws during VERIFYING", async () => {
    const dom = createFakeAppDom("0x4AAAAAA_THROW");
    const turnstile = createFakeTurnstileApi();
    turnstile.execute.mockImplementationOnce(() => {
      throw new Error("execute failed");
    });

    let shouldFailLoad = true;
    const loadTurnstile = vi.fn(() =>
      shouldFailLoad
        ? Promise.reject(new Error("script failed"))
        : Promise.resolve(turnstile),
    );
    const enterButton = dom.elements.get("#enter-button");

    const shell = createAppShell(dom.root, {
      now: () => jst("2026-06-15T23:10:00.000"),
      location: {
        protocol: "https:",
        host: "yoru5.example",
        hostname: "yoru5.example",
        search: "",
      },
    });
    const client = createChatClient({
      root: dom.root,
      shell,
      location: {
        protocol: "https:",
        host: "yoru5.example",
        hostname: "yoru5.example",
        search: "",
      },
      loadTurnstile,
    });

    enterButton?.click();
    expect(client.getPhase()).toBe("VERIFYING");
    expect(enterButton?.disabled).toBe(true);

    await flushMicrotasks();
    expect(client.getPhase()).toBe("IDLE");
    expect(enterButton?.disabled).toBe(false);
    expect(dom.elements.get("#connection-error")?.textContent).toBe(
      CONNECTION_ERROR_MESSAGE,
    );

    shouldFailLoad = false;
    enterButton?.click();
    expect(client.getPhase()).toBe("VERIFYING");
    await flushMicrotasks();

    expect(turnstile.render).toHaveBeenCalledTimes(1);
    expect(turnstile.execute).toHaveBeenCalledTimes(1);
    expect(turnstile.reset).toHaveBeenCalledTimes(1);
    expect(client.getPhase()).toBe("IDLE");
    expect(enterButton?.disabled).toBe(false);
    expect(dom.elements.get("#connection-error")?.textContent).toBe(
      CONNECTION_ERROR_MESSAGE,
    );

    enterButton?.click();
    expect(client.getPhase()).toBe("VERIFYING");
    expect(turnstile.reset).toHaveBeenCalledTimes(1);
    expect(turnstile.execute).toHaveBeenCalledTimes(2);

    client.destroy();
    shell.destroy();
  });

  it("never loads Turnstile when CLOSED, MULTI_TAB, or sitekey is empty", () => {
    const loadTurnstile = vi.fn();

    const closedDom = createFakeAppDom("0x4AAAAAA");
    const closedShell = createAppShell(closedDom.root, {
      now: () => jst("2026-06-15T12:00:00.000"),
      location: { hostname: "yoru5.example", search: "" },
    });
    const closedClient = createChatClient({
      root: closedDom.root,
      shell: closedShell,
      loadTurnstile,
    });
    expect(closedClient.getPhase()).toBe("CLOSED");

    const blockedDom = createFakeAppDom("0x4AAAAAA");
    const blockedShell = createAppShell(blockedDom.root, {
      now: () => jst("2026-06-15T23:10:00.000"),
      location: { hostname: "yoru5.example", search: "" },
      isBlocked: () => true,
    });
    const blockedClient = createChatClient({
      root: blockedDom.root,
      shell: blockedShell,
      loadTurnstile,
    });
    expect(blockedClient.getPhase()).toBe("MULTI_TAB");

    const emptyKeyDom = createFakeAppDom("");
    const emptyKeyShell = createAppShell(emptyKeyDom.root, {
      now: () => jst("2026-06-15T23:10:00.000"),
      location: { hostname: "yoru5.example", search: "" },
    });
    const emptyKeyClient = createChatClient({
      root: emptyKeyDom.root,
      shell: emptyKeyShell,
      loadTurnstile,
    });
    expect(emptyKeyClient.getPhase()).toBe("IDLE");
    expect(emptyKeyDom.elements.get("#enter-button")?.disabled).toBe(true);
    emptyKeyDom.elements.get("#enter-button")?.click();
    expect(emptyKeyClient.getPhase()).toBe("IDLE");
    expect(loadTurnstile).not.toHaveBeenCalled();

    closedClient.destroy();
    blockedClient.destroy();
    emptyKeyClient.destroy();
    closedShell.destroy();
    blockedShell.destroy();
    emptyKeyShell.destroy();
  });

  it("injects default Turnstile script once and renders on script load", async () => {
    const dom = createFakeAppDom("0x4AAAAAA_SCRIPT");
    const documentTarget = createFakeDocumentTarget();
    const windowTarget = createFakeWindowTarget();
    const turnstile = createFakeTurnstileApi();

    const shell = createAppShell(dom.root, {
      now: () => jst("2026-06-15T23:10:00.000"),
      location: { hostname: "yoru5.example", search: "" },
    });

    const client = createChatClient({
      root: dom.root,
      shell,
      location: {
        protocol: "https:",
        host: "yoru5.example",
        hostname: "yoru5.example",
        search: "",
      },
      windowTarget,
      documentTarget,
    });

    expect(documentTarget.appendedScripts).toHaveLength(1);
    const script = documentTarget.appendedScripts[0];
    expect(script?.src).toBe(TURNSTILE_SCRIPT_URL);
    expect(script?.async).toBe(true);
    expect(script?.defer).toBe(true);

    windowTarget.turnstile = turnstile;
    script?.dispatch("load");
    await flushMicrotasks();

    expect(turnstile.render).toHaveBeenCalledTimes(1);

    client.destroy();
    shell.destroy();
  });

  it("handles leave buttons once, fallback SELF_LEFT on close/error, unexpected close, and blockByOtherTab", async () => {
    const dom = createFakeAppDom("0x4AAAAAA");
    const scheduler = new FakeIntervalScheduler();
    const windowTarget = createFakeWindowTarget();
    const documentTarget = createFakeDocumentTarget();
    const sockets: FakeWebSocket[] = [];

    let client: ReturnType<typeof createChatClient> | null = null;
    const shell = createAppShell(dom.root, {
      now: () => jst("2026-06-15T12:00:00.000"),
      location: {
        protocol: "http:",
        host: "127.0.0.1:8787",
        hostname: "127.0.0.1",
        search: "?dev_bypass=1",
      },
      onReenter: (nextScreen: string) => client?.handleReenter(nextScreen),
    });

    client = createChatClient({
      root: dom.root,
      shell,
      location: {
        protocol: "http:",
        host: "127.0.0.1:8787",
        hostname: "127.0.0.1",
        search: "?dev_bypass=1",
      },
      createWebSocket: (url: string) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      setIntervalFn: scheduler.setInterval,
      clearIntervalFn: scheduler.clearInterval,
      windowTarget,
      documentTarget,
    });

    dom.elements.get("#enter-button")?.click();
    sockets[0]?.emitMessage({ type: "queued" });
    dom.elements.get("#queued-leave-button")?.click();
    dom.elements.get("#queued-leave-button")?.click();
    expect(sockets[0]?.sent).toEqual([JSON.stringify({ type: "leave" })]);

    sockets[0]?.emitClose();
    expect(client.getPhase()).toBe("ENDED");
    expect(dom.elements.get("#ended-reason")?.textContent).toBe(
      DISCONNECT_REASON_MESSAGES.SELF_LEFT,
    );

    dom.elements.get("#reenter-button")?.click();
    dom.elements.get("#enter-button")?.click();
    sockets[1]?.emitMessage({ type: "matched", durationMs: 300_000 });
    if (sockets[1]) {
      sockets[1].throwOnSend = true;
    }
    dom.elements.get("#chat-leave-button")?.click();
    expect(client.getPhase()).toBe("ENDED");
    expect(dom.elements.get("#ended-reason")?.textContent).toBe(
      DISCONNECT_REASON_MESSAGES.SELF_LEFT,
    );

    dom.elements.get("#reenter-button")?.click();
    dom.elements.get("#enter-button")?.click();
    sockets[2]?.emitMessage({ type: "matched", durationMs: 300_000 });
    sockets[2]?.emitClose();
    expect(client.getPhase()).toBe("ENDED");
    expect(dom.elements.get("#ended-reason")?.textContent).toBe(
      "チャットが終了しました。",
    );
    expect(sockets).toHaveLength(3);

    dom.elements.get("#reenter-button")?.click();
    dom.elements.get("#enter-button")?.click();
    sockets[3]?.emitMessage({ type: "matched", durationMs: 300_000 });
    client.blockByOtherTab();
    expect(client.getPhase()).toBe("MULTI_TAB");
    expect(shell.getScreen()).toBe("MULTI_TAB");
    expect(documentTarget.title).toBe(DEFAULT_DOCUMENT_TITLE);
    expect(windowTarget.beforeUnloadListenerCount()).toBe(0);
    expect(scheduler.activeCount()).toBe(0);
    expect(sockets[3]?.closeCalls).toBe(1);

    client.destroy();
    shell.destroy();
  });

  it("does not mount Turnstile if blocked by another tab before Turnstile resolves", async () => {
    const dom = createFakeAppDom("0x4AAAAAA_LATE");
    const turnstile = createFakeTurnstileApi();
    let resolveTurnstile: (api: FakeTurnstileApi) => void = () => {};
    const loadTurnstile = vi.fn(
      () =>
        new Promise<FakeTurnstileApi>((resolve) => {
          resolveTurnstile = resolve;
        }),
    );

    const shell = createAppShell(dom.root, {
      now: () => jst("2026-06-15T23:10:00.000"),
      location: { hostname: "yoru5.example", search: "" },
    });
    const client = createChatClient({
      root: dom.root,
      shell,
      loadTurnstile,
    });

    client.blockByOtherTab();
    resolveTurnstile(turnstile);
    await flushMicrotasks();

    expect(turnstile.render).not.toHaveBeenCalled();
    expect(client.getPhase()).toBe("MULTI_TAB");

    client.destroy();
    shell.destroy();
  });

  it("blocks over-length, control-char, and rate-limited sends before WebSocket delivery and resets on reenter", () => {
    const dom = createFakeAppDom("0x4AAAAAA");
    let nowMs = jst("2026-06-15T23:10:00.000");
    const scheduler = new FakeIntervalScheduler();
    const timeouts = new Map<number, { fn: () => void; ms: number }>();
    let nextTimeoutId = 1;
    const setTimeoutFn = (fn: () => void, ms: number) => {
      const id = nextTimeoutId++;
      timeouts.set(id, { fn, ms });
      return id;
    };
    const clearTimeoutFn = (id: number) => {
      timeouts.delete(id);
    };
    const sockets: FakeWebSocket[] = [];
    const location = {
      protocol: "http:",
      host: "localhost:8787",
      hostname: "localhost",
      search: "?dev_bypass=1",
    };

    let client: ReturnType<typeof createChatClient> | null = null;
    const shell = createAppShell(dom.root, {
      now: () => nowMs,
      location,
      reload: vi.fn(),
      onReenter: (nextScreen: string) => client?.handleReenter(nextScreen),
    });
    client = createChatClient({
      root: dom.root,
      shell,
      location,
      now: () => nowMs,
      createWebSocket: (url: string) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      setIntervalFn: scheduler.setInterval,
      clearIntervalFn: scheduler.clearInterval,
      setTimeoutFn,
      clearTimeoutFn,
    });

    dom.elements.get("#enter-button")?.click();
    sockets[0]?.emitMessage({ type: "queued" });
    sockets[0]?.emitMessage({
      type: "matched",
      durationMs: 300_000,
      topic: "夜になると食べたくなるものは？",
    });

    const input = dom.elements.get("#message-input");
    const form = dom.elements.get("#chat-form");
    const notice = dom.elements.get("#system-notice");
    const charCount = dom.elements.get("#char-count");
    const chatTopic = dom.elements.get("#chat-topic");
    const chatTopicText = dom.elements.get("#chat-topic-text");
    const list = dom.elements.get("#message-list");
    if (
      !input ||
      !form ||
      !notice ||
      !charCount ||
      !chatTopic ||
      !chatTopicText ||
      !list
    ) {
      throw new Error("Missing chat elements");
    }

    expect(chatTopic.hidden).toBe(false);
    expect(chatTopicText.textContent).toBe("夜になると食べたくなるものは？");

    input.value = "あ".repeat(179);
    input.dispatch("input");
    expect(charCount.hidden).toBe(true);

    input.value = "あ".repeat(180);
    input.dispatch("input");
    expect(charCount.hidden).toBe(false);
    expect(charCount.textContent).toBe("あと 20 文字");
    expect(charCount.dataset.limit).toBe("false");

    input.value = "あ".repeat(200);
    input.dispatch("input");
    expect(charCount.hidden).toBe(false);
    expect(charCount.textContent).toBe("あと 0 文字");
    expect(charCount.dataset.limit).toBe("true");

    const submitText = (text: string) => {
      input.value = text;
      input.dispatch("input");
      form.dispatch("submit", { preventDefault: () => {} });
    };

    const tooLong = "x".repeat(201);
    submitText(tooLong);
    expect(sockets[0]?.sent).toEqual([]);
    expect(list.children).toHaveLength(0);
    expect(input.value).toBe(tooLong);
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toBe(ERROR_CODE_MESSAGES.TOO_LONG);
    expect(charCount.textContent).toBe("1 文字超過しています");

    submitText("line1\nline2");
    expect(sockets[0]?.sent).toEqual([]);
    expect(list.children).toHaveLength(0);

    submitText("msg-1");
    expect(charCount.hidden).toBe(true);
    nowMs += 1000;
    submitText("msg-2");
    nowMs += 1000;
    submitText("msg-3");
    nowMs += 1000;
    submitText("msg-4");
    expect(sockets[0]?.sent).toHaveLength(4);
    expect(list.children).toHaveLength(4);
    expect(notice.hidden).toBe(true);

    nowMs += 1000;
    submitText("msg-5-blocked");
    expect(sockets[0]?.sent).toHaveLength(4);
    expect(list.children).toHaveLength(4);
    expect(input.value).toBe("msg-5-blocked");
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toBe(ERROR_CODE_MESSAGES.RATE_LIMIT);
    expect(timeouts.size).toBe(1);
    const scheduled = Array.from(timeouts.values())[0];
    expect(scheduled?.ms).toBe(6000);

    nowMs += 6000;
    scheduled?.fn();
    timeouts.clear();
    expect(notice.hidden).toBe(true);

    form.dispatch("submit", { preventDefault: () => {} });
    expect(sockets[0]?.sent).toHaveLength(5);
    expect(sockets[0]?.sent[4]).toBe(
      JSON.stringify({ type: "message", text: "msg-5-blocked" }),
    );
    expect(list.children).toHaveLength(5);
    expect(input.value).toBe("");
    expect(notice.hidden).toBe(true);
    expect(charCount.hidden).toBe(true);

    sockets[0]?.emitMessage({ type: "disconnected", reason: "PARTNER_LEFT" });
    expect(timeouts.size).toBe(0);
    expect(chatTopic.hidden).toBe(true);
    expect(chatTopicText.textContent).toBe("");
    dom.elements.get("#reenter-button")?.click();
    dom.elements.get("#enter-button")?.click();
    sockets[1]?.emitMessage({ type: "queued" });
    sockets[1]?.emitMessage({ type: "matched", durationMs: 300_000 });
    expect(chatTopic.hidden).toBe(true);

    submitText("fresh-session-msg");
    expect(sockets[1]?.sent).toEqual([
      JSON.stringify({ type: "message", text: "fresh-session-msg" }),
    ]);

    client.destroy();
    shell.destroy();
  });

  it("tracks visualViewport height, keyboard state, scroll reset, and cleanup during CHATTING", () => {
    const dom = createFakeAppDom("0x4AAAAAA");
    const sockets: FakeWebSocket[] = [];
    const vvListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<() => void>>();
    const scrollTo = vi.fn();

    const visualViewport = {
      height: 800,
      width: 390,
      offsetTop: 0,
      scale: 1,
      addEventListener: (type: string, listener: () => void) => {
        const set = vvListeners.get(type) ?? new Set();
        set.add(listener);
        vvListeners.set(type, set);
      },
      removeEventListener: (type: string, listener: () => void) => {
        vvListeners.get(type)?.delete(listener);
      },
      emit: (type: string) => {
        for (const fn of Array.from(vvListeners.get(type) ?? [])) {
          fn();
        }
      },
    };

    const windowTarget = {
      innerHeight: 800,
      innerWidth: 390,
      visualViewport,
      scrollTo,
      addEventListener: (type: string, listener: () => void) => {
        const set = winListeners.get(type) ?? new Set();
        set.add(listener);
        winListeners.set(type, set);
      },
      removeEventListener: (type: string, listener: () => void) => {
        winListeners.get(type)?.delete(listener);
      },
    };

    const location = {
      protocol: "http:",
      host: "localhost:8787",
      hostname: "localhost",
      search: "?dev_bypass=1",
    };

    const shell = createAppShell(dom.root, {
      now: () => jst("2026-06-15T23:10:00.000"),
      location,
      reload: vi.fn(),
    });
    const client = createChatClient({
      root: dom.root,
      shell,
      location,
      now: () => jst("2026-06-15T23:10:00.000"),
      createWebSocket: (url: string) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      windowTarget,
    });

    dom.elements.get("#enter-button")?.click();
    sockets[0]?.emitMessage({ type: "queued" });
    sockets[0]?.emitMessage({ type: "matched", durationMs: 300_000 });

    expect(dom.rootCssProps.get("--app-height")).toBe("800px");
    expect(dom.root.dataset.keyboardOpen).toBe("false");

    const list = dom.elements.get("#message-list");
    const input = dom.elements.get("#message-input");
    if (!list || !input) {
      throw new Error("Missing message list or input");
    }
    shell.appendMessage("partner", "hello");
    list.scrollTop = 0;

    input.dispatch("focus");
    visualViewport.height = 460;
    visualViewport.offsetTop = 96;
    visualViewport.emit("resize");

    expect(dom.rootCssProps.get("--app-height")).toBe("460px");
    expect(dom.root.dataset.keyboardOpen).toBe("true");
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
    expect(list.scrollTop).toBe(list.scrollHeight);

    visualViewport.height = 800;
    visualViewport.offsetTop = 0;
    input.dispatch("blur");
    visualViewport.emit("resize");
    expect(dom.rootCssProps.get("--app-height")).toBe("800px");
    expect(dom.root.dataset.keyboardOpen).toBe("false");

    sockets[0]?.emitMessage({ type: "disconnected", reason: "TIMEOUT" });
    expect(dom.rootCssProps.has("--app-height")).toBe(false);
    expect(dom.root.dataset.keyboardOpen).toBe("false");

    client.destroy();
    shell.destroy();
    expect(vvListeners.get("resize")?.size ?? 0).toBe(0);
    expect(vvListeners.get("scroll")?.size ?? 0).toBe(0);
    expect(winListeners.get("resize")?.size ?? 0).toBe(0);
  });
});
