const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const JST_OFFSET_MS = 9 * MS_PER_HOUR;
const OPEN_MS_OF_DAY = 23 * MS_PER_HOUR;
const LAST_ORDER_MS_OF_DAY = 23 * MS_PER_HOUR + 55 * MS_PER_MINUTE;
const DEFAULT_CHAT_DURATION_MS = 5 * MS_PER_MINUTE;

const DEFAULT_DISCONNECT_MESSAGE = "チャットが終了しました。";

export const DEFAULT_DOCUMENT_TITLE = "よるご";
export const MATCHED_DOCUMENT_TITLE = "● マッチしました - よるご";
export const PING_INTERVAL_MS = 15_000;
export const COUNTDOWN_TICK_MS = 250;
export const ENDING_SOON_MS = 30_000;
export const MAX_MESSAGE_LENGTH = 200;
export const CHAR_COUNT_THRESHOLD = 180;
export const RATE_LIMIT_WINDOW_MS = 10_000;
export const RATE_LIMIT_THRESHOLD = 5;
export const KEYBOARD_OPEN_THRESHOLD_PX = 120;
export const TURNSTILE_SCRIPT_URL =
  "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

export const SCREEN_STATES = Object.freeze([
  "CLOSED",
  "IDLE",
  "QUEUED",
  "CHATTING",
  "ENDED",
  "MULTI_TAB",
]);

const SCREEN_SET = new Set(SCREEN_STATES);

export const DISCONNECT_REASON_MESSAGES = Object.freeze({
  TIMEOUT: "5分間が経過したため、チャットを終了しました。",
  PARTNER_LEFT: "相手が退出したため、チャットを終了しました。",
  SELF_LEFT: "チャットから退出しました。",
  VIOLATION: "利用ルールに違反する行為が検知されたため、切断されました。",
  CLOSED: "本日の営業時間が終了したため、チャットを終了しました。",
});

export const ERROR_CODE_MESSAGES = Object.freeze({
  RATE_LIMIT: "送信ペースが速すぎます。少し待ってから送信してください。",
  TOO_LONG: "メッセージは200文字以内で入力してください。",
});

export const CONNECTION_ERROR_MESSAGE =
  "混雑中または本日の受付を終了しました。";

export const TAB_GUARD_CHANNEL_NAME = "yoru5-tab-guard";

const turnstileLoadCache = new WeakMap();

export function isEntryOpen(nowMs) {
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
    return false;
  }
  const shifted = nowMs + JST_OFFSET_MS;
  const jstMsOfDay = ((shifted % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY;
  return jstMsOfDay >= OPEN_MS_OF_DAY && jstMsOfDay < LAST_ORDER_MS_OF_DAY;
}

export function isDevBypassEnabled(locationLike) {
  if (!locationLike) {
    return false;
  }
  const { hostname, search } = locationLike;
  if (hostname !== "localhost" && hostname !== "127.0.0.1") {
    return false;
  }
  return (
    new URLSearchParams(typeof search === "string" ? search : "").get(
      "dev_bypass",
    ) === "1"
  );
}

export function resolveInitialScreen({
  nowMs,
  location,
  blockedByOtherTab = false,
}) {
  if (blockedByOtherTab) {
    return "MULTI_TAB";
  }
  if (isDevBypassEnabled(location) || isEntryOpen(nowMs)) {
    return "IDLE";
  }
  return "CLOSED";
}

export function formatRemainingTime(remainingMs) {
  if (
    typeof remainingMs !== "number" ||
    !Number.isFinite(remainingMs) ||
    remainingMs <= 0
  ) {
    return "00:00";
  }
  const totalSeconds = Math.ceil(remainingMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function formatDisconnectReason(reason) {
  if (
    typeof reason === "string" &&
    Object.hasOwn(DISCONNECT_REASON_MESSAGES, reason)
  ) {
    return DISCONNECT_REASON_MESSAGES[reason];
  }
  return DEFAULT_DISCONNECT_MESSAGE;
}

export function formatErrorCode(code) {
  if (typeof code === "string" && Object.hasOwn(ERROR_CODE_MESSAGES, code)) {
    return ERROR_CODE_MESSAGES[code];
  }
  return null;
}

export function buildWebSocketUrl(locationLike, token) {
  if (!locationLike || typeof locationLike.host !== "string") {
    return null;
  }
  const host = locationLike.host.trim();
  if (host.length === 0 || /[\s/?#@\\]/.test(host)) {
    return null;
  }
  const protocol = locationLike.protocol === "https:" ? "wss:" : "ws:";
  try {
    const parsed = new URL(`${protocol}//${host}/ws`);
    if (parsed.pathname !== "/ws" || parsed.hostname.length === 0) {
      return null;
    }
  } catch {
    return null;
  }
  const query =
    typeof token === "string" && token.length > 0
      ? `?token=${encodeURIComponent(token)}`
      : "";
  return `${protocol}//${host}/ws${query}`;
}

export function parseServerMessage(raw) {
  if (typeof raw !== "string") {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  switch (parsed.type) {
    case "pong":
      return { type: "pong" };
    case "queued":
      return { type: "queued" };
    case "matched": {
      if (
        typeof parsed.durationMs !== "number" ||
        !Number.isFinite(parsed.durationMs) ||
        parsed.durationMs < 0
      ) {
        return null;
      }
      if (parsed.topic !== undefined && typeof parsed.topic !== "string") {
        return null;
      }
      const topic = parsed.topic?.trim();
      return topic
        ? { type: "matched", durationMs: parsed.durationMs, topic }
        : { type: "matched", durationMs: parsed.durationMs };
    }
    case "message":
      return typeof parsed.text === "string"
        ? { type: "message", text: parsed.text }
        : null;
    case "error":
      return typeof parsed.code === "string" &&
        Object.hasOwn(ERROR_CODE_MESSAGES, parsed.code)
        ? { type: "error", code: parsed.code }
        : null;
    case "disconnected":
      return typeof parsed.reason === "string"
        ? { type: "disconnected", reason: parsed.reason }
        : null;
    default:
      return null;
  }
}

export function shouldSendOnKeydown(event, isComposing = false) {
  return (
    event?.key === "Enter" &&
    event.isComposing !== true &&
    !isComposing &&
    event.keyCode !== 229 &&
    !event.shiftKey &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey
  );
}

function hasControlCharacter(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function validateOutgoingMessage(rawText) {
  if (
    typeof rawText !== "string" ||
    hasControlCharacter(rawText) ||
    rawText.trim().length === 0
  ) {
    return { kind: "ignore" };
  }
  if (rawText.length > MAX_MESSAGE_LENGTH) {
    return { kind: "error", code: "TOO_LONG" };
  }
  return { kind: "allow", text: rawText };
}

export function formatCharCountHint(textLength) {
  if (
    typeof textLength !== "number" ||
    !Number.isFinite(textLength) ||
    textLength < CHAR_COUNT_THRESHOLD
  ) {
    return "";
  }
  const remaining = MAX_MESSAGE_LENGTH - textLength;
  if (remaining < 0) {
    return `${Math.abs(remaining)} 文字超過しています`;
  }
  return `あと ${remaining} 文字`;
}

export function getRateLimitRetryDelayMs(timestamps, nowMs) {
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
    return 0;
  }
  const windowStart = nowMs - RATE_LIMIT_WINDOW_MS;
  const recentTimestamps = Array.isArray(timestamps)
    ? timestamps.filter(
        (timestamp) =>
          typeof timestamp === "number" &&
          Number.isFinite(timestamp) &&
          timestamp > windowStart,
      )
    : [];

  if (recentTimestamps.length + 1 < RATE_LIMIT_THRESHOLD) {
    return 0;
  }

  const oldest = Math.min(...recentTimestamps);
  return Math.max(1, oldest + RATE_LIMIT_WINDOW_MS - nowMs);
}

export function computeViewportLayout(options) {
  const {
    innerHeight,
    visualViewportHeight,
    visualViewportWidth,
    visualViewportOffsetTop = 0,
    visualViewportScale = 1,
    baselineHeight,
    baselineWidth,
    isInputFocused = false,
  } = options ?? {};
  const prevBaselineHeight =
    typeof baselineHeight === "number" && Number.isFinite(baselineHeight)
      ? baselineHeight
      : null;
  const prevBaselineWidth =
    typeof baselineWidth === "number" && Number.isFinite(baselineWidth)
      ? baselineWidth
      : null;

  if (
    typeof visualViewportScale === "number" &&
    Number.isFinite(visualViewportScale) &&
    visualViewportScale > 1.01
  ) {
    return {
      appHeightPx: null,
      keyboardOpen: false,
      shouldResetScroll: false,
      baselineHeight: prevBaselineHeight,
      baselineWidth: prevBaselineWidth,
    };
  }

  const currentHeight =
    typeof visualViewportHeight === "number" &&
    Number.isFinite(visualViewportHeight) &&
    visualViewportHeight > 0
      ? visualViewportHeight
      : typeof innerHeight === "number" &&
          Number.isFinite(innerHeight) &&
          innerHeight > 0
        ? innerHeight
        : null;

  if (currentHeight === null) {
    return {
      appHeightPx: null,
      keyboardOpen: false,
      shouldResetScroll: false,
      baselineHeight: prevBaselineHeight,
      baselineWidth: prevBaselineWidth,
    };
  }

  const currentWidth =
    typeof visualViewportWidth === "number" &&
    Number.isFinite(visualViewportWidth) &&
    visualViewportWidth > 0
      ? visualViewportWidth
      : null;

  const widthChanged =
    prevBaselineWidth !== null &&
    currentWidth !== null &&
    Math.abs(currentWidth - prevBaselineWidth) > 1;

  const nextBaselineHeight =
    widthChanged || prevBaselineHeight === null
      ? currentHeight
      : Math.max(prevBaselineHeight, currentHeight);

  const visualShrink =
    typeof innerHeight === "number" && Number.isFinite(innerHeight)
      ? innerHeight - currentHeight
      : 0;
  const baselineShrink = nextBaselineHeight - currentHeight;

  const keyboardOpen =
    visualShrink > KEYBOARD_OPEN_THRESHOLD_PX ||
    (isInputFocused && baselineShrink > KEYBOARD_OPEN_THRESHOLD_PX);

  const shouldResetScroll =
    typeof visualViewportOffsetTop === "number" &&
    Number.isFinite(visualViewportOffsetTop) &&
    visualViewportOffsetTop > 0;

  return {
    appHeightPx: Math.round(currentHeight),
    keyboardOpen,
    shouldResetScroll,
    baselineHeight: nextBaselineHeight,
    baselineWidth: currentWidth ?? prevBaselineWidth,
  };
}

export function checkClientRateLimit(timestamps, nowMs) {
  const windowStart = nowMs - RATE_LIMIT_WINDOW_MS;
  const recentTimestamps = Array.isArray(timestamps)
    ? timestamps.filter(
        (timestamp) =>
          typeof timestamp === "number" &&
          Number.isFinite(timestamp) &&
          timestamp > windowStart,
      )
    : [];

  if (recentTimestamps.length + 1 >= RATE_LIMIT_THRESHOLD) {
    return {
      kind: "error",
      code: "RATE_LIMIT",
      timestamps: recentTimestamps,
    };
  }

  return {
    kind: "allow",
    timestamps: [...recentTimestamps, nowMs],
  };
}

export function createTabGuard({ channel, tabId, openedAt, onBlocked }) {
  if (channel === null || channel === undefined) {
    return {
      isBlocked: () => false,
      close: () => {},
    };
  }

  let blocked = false;
  let closed = false;

  const markBlocked = () => {
    if (blocked || closed) {
      return;
    }
    blocked = true;
    onBlocked?.();
  };

  const handleMessage = (event) => {
    if (blocked || closed) {
      return;
    }
    const data = event?.data;
    if (!data || typeof data !== "object") {
      return;
    }
    const { type, tabId: peerId, openedAt: peerOpenedAt } = data;
    if (typeof peerId !== "string" || peerId === tabId) {
      return;
    }

    if (
      type === "probe" &&
      typeof peerOpenedAt === "number" &&
      Number.isFinite(peerOpenedAt)
    ) {
      if (
        openedAt < peerOpenedAt ||
        (openedAt === peerOpenedAt && tabId < peerId)
      ) {
        channel.postMessage({ type: "occupied", tabId });
      } else if (
        peerOpenedAt < openedAt ||
        (peerOpenedAt === openedAt && peerId < tabId)
      ) {
        markBlocked();
      }
      return;
    }

    if (type === "occupied") {
      markBlocked();
    }
  };

  channel.addEventListener("message", handleMessage);
  channel.postMessage({ type: "probe", tabId, openedAt });

  return {
    isBlocked: () => blocked,
    close: () => {
      if (closed) {
        return;
      }
      closed = true;
      channel.removeEventListener("message", handleMessage);
      channel.close();
    },
  };
}

export function createAppShell(root, deps = {}) {
  const now = deps.now ?? (() => Date.now());
  const locationLike =
    deps.location ??
    (typeof window !== "undefined"
      ? window.location
      : { hostname: "", search: "" });
  const reload =
    deps.reload ??
    (() => {
      if (typeof window !== "undefined") {
        window.location.reload();
      }
    });
  const isBlocked = deps.isBlocked ?? (() => false);
  const createElement =
    deps.createElement ??
    (root.ownerDocument?.createElement
      ? root.ownerDocument.createElement.bind(root.ownerDocument)
      : typeof document !== "undefined"
        ? document.createElement.bind(document)
        : null);

  const sections = Array.from(root.querySelectorAll("[data-screen]"));
  const chatCardEl = root.querySelector('[data-screen="CHATTING"]');
  const turnstileContainer = root.querySelector("#turnstile-container");
  const enterButton = root.querySelector("#enter-button");
  const connectionErrorEl = root.querySelector("#connection-error");
  const countdownEl = root.querySelector("#countdown");
  const countdownBarEl = root.querySelector("#countdown-bar");
  const chatTopicEl = root.querySelector("#chat-topic");
  const chatTopicTextEl = root.querySelector("#chat-topic-text");
  const messageListEl = root.querySelector("#message-list");
  const systemNoticeEl = root.querySelector("#system-notice");
  const charCountEl = root.querySelector("#char-count");
  const endedReasonEl = root.querySelector("#ended-reason");
  const reloadButton = root.querySelector("#reload-button");
  const reenterButton = root.querySelector("#reenter-button");

  const getSiteKey = () => (turnstileContainer?.dataset?.sitekey ?? "").trim();

  const devBypass = isDevBypassEnabled(locationLike);
  if (turnstileContainer) {
    turnstileContainer.hidden = devBypass;
  }
  if (enterButton) {
    enterButton.hidden = false;
    enterButton.textContent = devBypass
      ? "入室する（ローカル開発モード）"
      : "入室する";
    enterButton.disabled = !devBypass && getSiteKey().length === 0;
  }

  let currentScreen = "CLOSED";

  const setScreen = (nextScreen) => {
    if (!SCREEN_SET.has(nextScreen)) {
      throw new Error(`Unknown screen: ${String(nextScreen)}`);
    }
    for (const section of sections) {
      section.hidden = section.dataset.screen !== nextScreen;
    }
    if (root.dataset) {
      root.dataset.currentScreen = nextScreen;
    }
    currentScreen = nextScreen;
    return currentScreen;
  };

  const setConnectionError = (message) => {
    if (!connectionErrorEl) {
      return;
    }
    if (typeof message === "string" && message.length > 0) {
      connectionErrorEl.textContent = message;
      connectionErrorEl.hidden = false;
    } else {
      connectionErrorEl.textContent = "";
      connectionErrorEl.hidden = true;
    }
  };

  const setEndedReason = (reason) => {
    if (!endedReasonEl) {
      return;
    }
    endedReasonEl.textContent = formatDisconnectReason(reason);
  };

  const setCountdown = (
    remainingMs,
    totalDurationMs = DEFAULT_CHAT_DURATION_MS,
  ) => {
    if (countdownEl) {
      countdownEl.textContent = formatRemainingTime(remainingMs);
    }
    const ending =
      typeof remainingMs === "number" &&
      Number.isFinite(remainingMs) &&
      remainingMs > 0 &&
      remainingMs <= ENDING_SOON_MS;
    if (chatCardEl?.dataset) {
      chatCardEl.dataset.ending = String(ending);
    }
    if (countdownBarEl?.style) {
      const ratio =
        typeof remainingMs === "number" &&
        Number.isFinite(remainingMs) &&
        typeof totalDurationMs === "number" &&
        Number.isFinite(totalDurationMs) &&
        totalDurationMs > 0
          ? Math.max(0, Math.min(1, remainingMs / totalDurationMs))
          : 0;
      countdownBarEl.style.width = `${(ratio * 100).toFixed(2)}%`;
    }
  };

  const scrollMessagesToBottom = () => {
    if (!messageListEl) {
      return;
    }
    if (typeof messageListEl.scrollHeight === "number") {
      messageListEl.scrollTop = messageListEl.scrollHeight;
    }
  };

  const setViewportLayout = ({ appHeightPx, keyboardOpen }) => {
    if (root.style && typeof root.style.setProperty === "function") {
      if (
        typeof appHeightPx === "number" &&
        Number.isFinite(appHeightPx) &&
        appHeightPx > 0
      ) {
        root.style.setProperty("--app-height", `${appHeightPx}px`);
      } else if (typeof root.style.removeProperty === "function") {
        root.style.removeProperty("--app-height");
      }
    }
    if (root.dataset) {
      root.dataset.keyboardOpen = String(Boolean(keyboardOpen));
    }
  };

  const appendMessage = (sender, text) => {
    if (
      !messageListEl ||
      !createElement ||
      (sender !== "self" && sender !== "partner")
    ) {
      return;
    }
    const item = createElement("div");
    item.className = `message message-${sender}`;
    item.textContent = text;
    messageListEl.appendChild(item);
    scrollMessagesToBottom();
  };

  const clearMessages = () => {
    if (!messageListEl) {
      return;
    }
    if (typeof messageListEl.replaceChildren === "function") {
      messageListEl.replaceChildren();
    } else {
      messageListEl.textContent = "";
    }
  };

  const setSystemNotice = (message) => {
    if (!systemNoticeEl) {
      return;
    }
    if (typeof message === "string" && message.length > 0) {
      systemNoticeEl.textContent = message;
      systemNoticeEl.hidden = false;
    } else {
      systemNoticeEl.textContent = "";
      systemNoticeEl.hidden = true;
    }
  };

  const setTopic = (topic) => {
    if (!chatTopicEl || !chatTopicTextEl) {
      return;
    }
    const normalized = typeof topic === "string" ? topic.trim() : "";
    if (normalized.length > 0) {
      chatTopicTextEl.textContent = normalized;
      chatTopicEl.hidden = false;
    } else {
      chatTopicTextEl.textContent = "";
      chatTopicEl.hidden = true;
    }
  };

  const setCharCount = (textLength) => {
    if (!charCountEl) {
      return;
    }
    const hint = formatCharCountHint(textLength);
    if (hint.length > 0) {
      charCountEl.textContent = hint;
      charCountEl.hidden = false;
      if (charCountEl.dataset) {
        charCountEl.dataset.limit = String(textLength >= MAX_MESSAGE_LENGTH);
      }
    } else {
      charCountEl.textContent = "";
      charCountEl.hidden = true;
      if (charCountEl.dataset) {
        charCountEl.dataset.limit = "false";
      }
    }
  };

  const setEnterDisabled = (disabled) => {
    if (!enterButton) {
      return;
    }
    enterButton.disabled = Boolean(disabled);
  };

  const handleReloadClick = () => {
    reload();
  };

  const handleReenterClick = () => {
    setConnectionError("");
    const nextScreen = setScreen(
      resolveInitialScreen({
        nowMs: now(),
        location: locationLike,
        blockedByOtherTab: Boolean(isBlocked()),
      }),
    );
    deps.onReenter?.(nextScreen);
  };

  reloadButton?.addEventListener("click", handleReloadClick);
  reenterButton?.addEventListener("click", handleReenterClick);

  setScreen(
    resolveInitialScreen({
      nowMs: now(),
      location: locationLike,
      blockedByOtherTab: Boolean(isBlocked()),
    }),
  );

  return {
    getScreen: () => currentScreen,
    setScreen,
    setEndedReason,
    setConnectionError,
    setCountdown,
    setTopic,
    setViewportLayout,
    scrollMessagesToBottom,
    appendMessage,
    clearMessages,
    setSystemNotice,
    setCharCount,
    setEnterDisabled,
    getSiteKey,
    isDevBypass: () => devBypass,
    destroy: () => {
      reloadButton?.removeEventListener("click", handleReloadClick);
      reenterButton?.removeEventListener("click", handleReenterClick);
    },
  };
}

function loadBrowserTurnstile(documentTarget, windowTarget) {
  if (
    windowTarget?.turnstile &&
    typeof windowTarget.turnstile.render === "function"
  ) {
    return Promise.resolve(windowTarget.turnstile);
  }
  if (!documentTarget || typeof documentTarget.createElement !== "function") {
    return Promise.reject(new Error("Turnstile is unavailable"));
  }
  const existingPromise = turnstileLoadCache.get(documentTarget);
  if (existingPromise) {
    return existingPromise;
  }

  const promise = new Promise((resolve, reject) => {
    const existingScript = documentTarget.querySelector?.(
      `script[src="${TURNSTILE_SCRIPT_URL}"]`,
    );
    const script = existingScript ?? documentTarget.createElement("script");

    const cleanup = () => {
      script.removeEventListener("load", onLoad);
      script.removeEventListener("error", onError);
    };

    const onLoad = () => {
      cleanup();
      if (
        windowTarget?.turnstile &&
        typeof windowTarget.turnstile.render === "function"
      ) {
        resolve(windowTarget.turnstile);
      } else {
        turnstileLoadCache.delete(documentTarget);
        reject(new Error("Turnstile failed to initialize"));
      }
    };

    const onError = () => {
      cleanup();
      turnstileLoadCache.delete(documentTarget);
      if (!existingScript && typeof script.remove === "function") {
        script.remove();
      }
      reject(new Error("Failed to load Turnstile script"));
    };

    script.addEventListener("load", onLoad);
    script.addEventListener("error", onError);

    if (!existingScript) {
      script.src = TURNSTILE_SCRIPT_URL;
      script.async = true;
      script.defer = true;
      const parent =
        documentTarget.head ??
        documentTarget.documentElement ??
        documentTarget.body;
      if (!parent || typeof parent.appendChild !== "function") {
        cleanup();
        turnstileLoadCache.delete(documentTarget);
        reject(new Error("Unable to mount Turnstile script"));
        return;
      }
      parent.appendChild(script);
    }
  });

  turnstileLoadCache.set(documentTarget, promise);
  return promise;
}

export function createChatClient(options) {
  const {
    root,
    shell,
    location = typeof window !== "undefined"
      ? window.location
      : { protocol: "http:", host: "", hostname: "", search: "" },
    now = () => Date.now(),
    createWebSocket = (url) => new WebSocket(url),
    loadTurnstile,
    setIntervalFn = (fn, ms) => globalThis.setInterval(fn, ms),
    clearIntervalFn = (id) => globalThis.clearInterval(id),
    setTimeoutFn = (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeoutFn = (id) => globalThis.clearTimeout(id),
    windowTarget = typeof window !== "undefined" ? window : null,
    documentTarget = typeof document !== "undefined" ? document : null,
  } = options;

  const resolveTurnstile =
    loadTurnstile ?? (() => loadBrowserTurnstile(documentTarget, windowTarget));

  const turnstileContainer = root.querySelector("#turnstile-container");
  const enterButton = root.querySelector("#enter-button");
  const queuedLeaveButton = root.querySelector("#queued-leave-button");
  const chatLeaveButton = root.querySelector("#chat-leave-button");
  const chatForm = root.querySelector("#chat-form");
  const messageInput = root.querySelector("#message-input");

  let phase = shell.getScreen();
  let socket = null;
  let detachSocket = null;
  let pingTimerId = null;
  let countdownTimerId = null;
  let rateLimitNoticeTimerId = null;
  let beforeUnloadAttached = false;
  let leaveRequested = false;
  let isComposing = false;
  let isInputFocused = false;
  let sentTimestamps = [];
  let viewportBaselineHeight = null;
  let viewportBaselineWidth = null;
  let keyboardOpen = false;
  let turnstileApi = null;
  let turnstileWidgetId = null;
  let turnstileState = "unmounted";
  let pendingExecute = false;
  let turnstileMountSeq = 0;
  let destroyed = false;

  const handleBeforeUnload = (event) => {
    event.preventDefault();
    event.returnValue = "";
  };

  const ensureBeforeUnload = () => {
    if (beforeUnloadAttached || !windowTarget) {
      return;
    }
    windowTarget.addEventListener("beforeunload", handleBeforeUnload);
    beforeUnloadAttached = true;
  };

  const clearPingTimer = () => {
    if (pingTimerId !== null) {
      clearIntervalFn(pingTimerId);
      pingTimerId = null;
    }
  };

  const clearCountdownTimer = () => {
    if (countdownTimerId !== null) {
      clearIntervalFn(countdownTimerId);
      countdownTimerId = null;
    }
  };

  const clearRateLimitNoticeTimer = () => {
    if (rateLimitNoticeTimerId !== null) {
      clearTimeoutFn(rateLimitNoticeTimerId);
      rateLimitNoticeTimerId = null;
    }
  };

  const scheduleRateLimitNoticeClear = (delayMs) => {
    clearRateLimitNoticeTimer();
    if (delayMs <= 0) {
      return;
    }
    rateLimitNoticeTimerId = setTimeoutFn(() => {
      rateLimitNoticeTimerId = null;
      if (!destroyed && phase === "CHATTING") {
        shell.setSystemNotice("");
      }
    }, delayMs);
  };

  const ensurePingTimer = () => {
    if (pingTimerId !== null) {
      return;
    }
    pingTimerId = setIntervalFn(() => {
      if (
        (phase !== "QUEUED" && phase !== "CHATTING") ||
        !socket ||
        socket.readyState !== 1
      ) {
        return;
      }
      try {
        socket.send(JSON.stringify({ type: "ping" }));
      } catch {}
    }, PING_INTERVAL_MS);
  };

  const resetViewportLayout = () => {
    keyboardOpen = false;
    viewportBaselineHeight = null;
    viewportBaselineWidth = null;
    shell.setViewportLayout?.({ appHeightPx: null, keyboardOpen: false });
  };

  const syncViewportLayout = () => {
    if (destroyed || !windowTarget) {
      return;
    }
    if (phase !== "CHATTING") {
      resetViewportLayout();
      return;
    }

    const visualViewport = windowTarget.visualViewport;
    const layout = computeViewportLayout({
      innerHeight: windowTarget.innerHeight,
      visualViewportHeight: visualViewport?.height,
      visualViewportWidth: visualViewport?.width ?? windowTarget.innerWidth,
      visualViewportOffsetTop: visualViewport?.offsetTop ?? 0,
      visualViewportScale: visualViewport?.scale ?? 1,
      baselineHeight: viewportBaselineHeight,
      baselineWidth: viewportBaselineWidth,
      isInputFocused,
    });

    viewportBaselineHeight = layout.baselineHeight;
    viewportBaselineWidth = layout.baselineWidth;
    const becameOpen = layout.keyboardOpen && !keyboardOpen;
    keyboardOpen = layout.keyboardOpen;

    shell.setViewportLayout?.({
      appHeightPx: layout.appHeightPx,
      keyboardOpen: layout.keyboardOpen,
    });

    if (
      layout.shouldResetScroll &&
      typeof windowTarget.scrollTo === "function"
    ) {
      windowTarget.scrollTo(0, 0);
    }

    if (becameOpen) {
      shell.scrollMessagesToBottom?.();
    }
  };

  const cleanupSession = () => {
    clearPingTimer();
    clearCountdownTimer();
    clearRateLimitNoticeTimer();
    resetViewportLayout();
    if (beforeUnloadAttached) {
      windowTarget?.removeEventListener("beforeunload", handleBeforeUnload);
      beforeUnloadAttached = false;
    }
    if (documentTarget) {
      documentTarget.title = DEFAULT_DOCUMENT_TITLE;
    }
    leaveRequested = false;
    sentTimestamps = [];
    if (socket) {
      const currentSocket = socket;
      socket = null;
      detachSocket?.();
      detachSocket = null;
      if (currentSocket.readyState === 0 || currentSocket.readyState === 1) {
        try {
          currentSocket.close();
        } catch {}
      }
    }
  };

  const hasMountedTurnstile = () =>
    Boolean(
      turnstileApi &&
        turnstileWidgetId !== null &&
        turnstileWidgetId !== undefined,
    );

  const isEnterDisabledByConfig = () =>
    !shell.isDevBypass() && shell.getSiteKey().length === 0;

  const removeTurnstileWidget = () => {
    turnstileMountSeq += 1;
    pendingExecute = false;
    if (hasMountedTurnstile() && typeof turnstileApi.remove === "function") {
      try {
        turnstileApi.remove(turnstileWidgetId);
      } catch {}
    }
    turnstileWidgetId = null;
    turnstileState = "unmounted";
  };

  const resetTurnstileWidget = () => {
    if (!hasMountedTurnstile() || turnstileState !== "used") {
      return;
    }
    if (typeof turnstileApi.reset !== "function") {
      removeTurnstileWidget();
      return;
    }
    try {
      turnstileApi.reset(turnstileWidgetId);
      turnstileState = "ready";
    } catch {
      removeTurnstileWidget();
    }
  };

  const failVerifying = () => {
    pendingExecute = false;
    turnstileState = hasMountedTurnstile() ? "used" : "unmounted";
    if (phase === "VERIFYING") {
      phase = "IDLE";
      resetTurnstileWidget();
      shell.setEnterDisabled(false);
      shell.setConnectionError(CONNECTION_ERROR_MESSAGE);
    }
  };

  const failConnecting = () => {
    if (phase !== "CONNECTING") {
      return;
    }
    cleanupSession();
    phase = "IDLE";
    pendingExecute = false;
    if (hasMountedTurnstile()) {
      turnstileState = "used";
      resetTurnstileWidget();
    }
    shell.setScreen("IDLE");
    shell.setEnterDisabled(false);
    shell.setConnectionError(CONNECTION_ERROR_MESSAGE);
  };

  const endSession = (reason) => {
    if (phase === "ENDED" || phase === "MULTI_TAB" || destroyed) {
      return;
    }
    cleanupSession();
    phase = "ENDED";
    if (messageInput) {
      messageInput.value = "";
    }
    shell.setCharCount?.(0);
    shell.setTopic?.("");
    isComposing = false;
    shell.setEndedReason(reason);
    shell.setScreen("ENDED");
  };

  const enterQueued = () => {
    if (phase !== "CONNECTING") {
      return;
    }
    phase = "QUEUED";
    shell.setScreen("QUEUED");
    ensurePingTimer();
    ensureBeforeUnload();
  };

  const enterChatting = (durationMs, topic) => {
    if (phase !== "CONNECTING" && phase !== "QUEUED") {
      return;
    }
    phase = "CHATTING";
    sentTimestamps = [];
    clearRateLimitNoticeTimer();
    shell.clearMessages();
    shell.setSystemNotice("");
    shell.setCharCount?.(0);
    shell.setTopic?.(topic ?? "");
    shell.setScreen("CHATTING");
    if (documentTarget) {
      documentTarget.title = MATCHED_DOCUMENT_TITLE;
    }

    const deadlineMs = now() + durationMs;
    shell.setCountdown(durationMs, durationMs);
    clearCountdownTimer();
    if (durationMs > 0) {
      countdownTimerId = setIntervalFn(() => {
        const remainingMs = deadlineMs - now();
        shell.setCountdown(remainingMs, durationMs);
        if (remainingMs <= 0) {
          clearCountdownTimer();
        }
      }, COUNTDOWN_TICK_MS);
    }

    ensurePingTimer();
    ensureBeforeUnload();
    syncViewportLayout();
    if (typeof messageInput?.focus === "function") {
      messageInput.focus();
    }
  };

  const handleServerMessage = (event) => {
    if (destroyed) {
      return;
    }
    const message = parseServerMessage(event?.data);
    if (!message) {
      return;
    }
    switch (message.type) {
      case "pong":
        return;
      case "queued":
        enterQueued();
        return;
      case "matched":
        enterChatting(message.durationMs, message.topic);
        return;
      case "message":
        if (phase === "CHATTING") {
          shell.appendMessage("partner", message.text);
        }
        return;
      case "error":
        if (phase === "CHATTING") {
          clearRateLimitNoticeTimer();
          const notice = formatErrorCode(message.code);
          if (notice) {
            shell.setSystemNotice(notice);
          }
        }
        return;
      case "disconnected":
        if (
          phase === "CONNECTING" ||
          phase === "QUEUED" ||
          phase === "CHATTING"
        ) {
          endSession(message.reason);
        }
        return;
    }
  };

  const connect = (token) => {
    const allowedPhase = shell.isDevBypass() ? "IDLE" : "VERIFYING";
    if (destroyed || phase !== allowedPhase) {
      return;
    }
    const wsUrl = buildWebSocketUrl(location, token);
    if (!wsUrl) {
      pendingExecute = false;
      phase = "IDLE";
      if (hasMountedTurnstile()) {
        turnstileState = "used";
        resetTurnstileWidget();
      }
      shell.setEnterDisabled(false);
      shell.setConnectionError(CONNECTION_ERROR_MESSAGE);
      return;
    }

    phase = "CONNECTING";
    pendingExecute = false;
    leaveRequested = false;
    shell.setEnterDisabled(true);
    shell.setConnectionError("");

    let nextSocket;
    try {
      nextSocket = createWebSocket(wsUrl);
    } catch {
      failConnecting();
      return;
    }

    const onMessage = (event) => {
      if (socket !== nextSocket) {
        return;
      }
      handleServerMessage(event);
    };

    const onError = () => {
      if (socket !== nextSocket) {
        return;
      }
      if (phase === "CONNECTING") {
        failConnecting();
      }
    };

    const onClose = () => {
      if (socket !== nextSocket) {
        return;
      }
      if (phase === "CONNECTING") {
        failConnecting();
        return;
      }
      if (phase === "QUEUED" || phase === "CHATTING") {
        endSession(leaveRequested ? "SELF_LEFT" : undefined);
      }
    };

    socket = nextSocket;
    detachSocket = () => {
      nextSocket.removeEventListener("message", onMessage);
      nextSocket.removeEventListener("error", onError);
      nextSocket.removeEventListener("close", onClose);
    };

    nextSocket.addEventListener("message", onMessage);
    nextSocket.addEventListener("error", onError);
    nextSocket.addEventListener("close", onClose);
  };

  const executeTurnstileWidget = () => {
    if (!hasMountedTurnstile() || turnstileState !== "ready") {
      failVerifying();
      return;
    }
    turnstileState = "used";
    try {
      turnstileApi.execute(turnstileWidgetId);
    } catch {
      failVerifying();
    }
  };

  const ensureTurnstile = () => {
    if (
      destroyed ||
      (phase !== "IDLE" && phase !== "VERIFYING") ||
      shell.isDevBypass()
    ) {
      return;
    }
    if (!turnstileContainer) {
      if (phase === "VERIFYING") {
        failVerifying();
      }
      return;
    }
    const sitekey = shell.getSiteKey();
    if (sitekey.length === 0) {
      if (phase === "VERIFYING") {
        failVerifying();
      }
      return;
    }
    if (
      turnstileState === "loading" ||
      turnstileState === "ready" ||
      turnstileState === "used"
    ) {
      return;
    }

    turnstileState = "loading";
    const seq = ++turnstileMountSeq;
    let loadPromise;
    try {
      loadPromise = Promise.resolve(resolveTurnstile());
    } catch (error) {
      loadPromise = Promise.reject(error);
    }

    loadPromise
      .then((api) => {
        if (
          destroyed ||
          seq !== turnstileMountSeq ||
          (phase !== "IDLE" && phase !== "VERIFYING") ||
          shell.isDevBypass()
        ) {
          return;
        }
        if (!api || typeof api.render !== "function") {
          turnstileState = "unmounted";
          pendingExecute = false;
          if (phase === "VERIFYING") {
            failVerifying();
          } else {
            shell.setConnectionError(CONNECTION_ERROR_MESSAGE);
          }
          return;
        }
        const handleTurnstileFailure = () => {
          if (destroyed || seq !== turnstileMountSeq || phase !== "VERIFYING") {
            return;
          }
          failVerifying();
        };
        turnstileApi = api;
        const widgetId = api.render(turnstileContainer, {
          sitekey,
          theme: "dark",
          execution: "execute",
          callback: (token) => {
            if (
              destroyed ||
              seq !== turnstileMountSeq ||
              phase !== "VERIFYING"
            ) {
              return;
            }
            connect(token);
          },
          "error-callback": handleTurnstileFailure,
          "expired-callback": handleTurnstileFailure,
          "timeout-callback": handleTurnstileFailure,
        });
        if (widgetId === null || widgetId === undefined) {
          throw new Error("Turnstile render failed");
        }
        turnstileWidgetId = widgetId;
        turnstileState = "ready";

        if (pendingExecute && phase === "VERIFYING") {
          pendingExecute = false;
          executeTurnstileWidget();
        } else {
          pendingExecute = false;
        }
      })
      .catch(() => {
        if (
          destroyed ||
          seq !== turnstileMountSeq ||
          (phase !== "IDLE" && phase !== "VERIFYING")
        ) {
          return;
        }
        turnstileWidgetId = null;
        turnstileState = "unmounted";
        pendingExecute = false;
        if (phase === "VERIFYING") {
          failVerifying();
        } else {
          shell.setConnectionError(CONNECTION_ERROR_MESSAGE);
        }
      });
  };

  const sendCurrentInput = () => {
    if (phase !== "CHATTING" || !socket || socket.readyState !== 1) {
      return;
    }
    if (!messageInput) {
      return;
    }
    const validation = validateOutgoingMessage(messageInput.value);
    if (validation.kind === "ignore") {
      return;
    }
    if (validation.kind === "error") {
      clearRateLimitNoticeTimer();
      const notice = formatErrorCode(validation.code);
      if (notice) {
        shell.setSystemNotice(notice);
      }
      return;
    }

    const nowMs = now();
    const rateLimit = checkClientRateLimit(sentTimestamps, nowMs);
    sentTimestamps = rateLimit.timestamps;
    if (rateLimit.kind === "error") {
      const notice = formatErrorCode(rateLimit.code);
      if (notice) {
        shell.setSystemNotice(notice);
        scheduleRateLimitNoticeClear(
          getRateLimitRetryDelayMs(sentTimestamps, nowMs),
        );
      }
      return;
    }

    clearRateLimitNoticeTimer();
    shell.appendMessage("self", validation.text);
    messageInput.value = "";
    shell.setCharCount?.(0);
    shell.setSystemNotice("");
    try {
      socket.send(JSON.stringify({ type: "message", text: validation.text }));
    } catch {
      endSession();
    }
  };

  const handleEnterClick = () => {
    if (destroyed || phase !== "IDLE") {
      return;
    }
    if (shell.isDevBypass()) {
      connect("");
      return;
    }
    if (shell.getSiteKey().length === 0) {
      return;
    }

    if (turnstileState === "used") {
      resetTurnstileWidget();
    }

    phase = "VERIFYING";
    shell.setEnterDisabled(true);
    shell.setConnectionError("");

    if (turnstileState === "ready") {
      executeTurnstileWidget();
      return;
    }
    pendingExecute = true;
    ensureTurnstile();
  };

  const handleLeaveClick = () => {
    if ((phase !== "QUEUED" && phase !== "CHATTING") || leaveRequested) {
      return;
    }
    leaveRequested = true;
    if (socket?.readyState !== 1) {
      endSession("SELF_LEFT");
      return;
    }
    try {
      socket.send(JSON.stringify({ type: "leave" }));
    } catch {
      endSession("SELF_LEFT");
    }
  };

  const handleInputFocus = () => {
    isInputFocused = true;
    syncViewportLayout();
  };

  const handleInputBlur = () => {
    isInputFocused = false;
    syncViewportLayout();
  };

  const handleInputChange = () => {
    if (!messageInput) {
      return;
    }
    shell.setCharCount?.(messageInput.value.length);
  };

  const handleCompositionStart = () => {
    isComposing = true;
  };

  const handleCompositionEnd = () => {
    isComposing = false;
  };

  const handleInputKeydown = (event) => {
    if (event?.key !== "Enter") {
      return;
    }
    if (shouldSendOnKeydown(event, isComposing)) {
      event.preventDefault();
      sendCurrentInput();
    }
  };

  const handleFormSubmit = (event) => {
    event.preventDefault();
    if (!isComposing) {
      sendCurrentInput();
    }
  };

  const handleReenter = (nextScreen) => {
    if (destroyed) {
      return;
    }
    cleanupSession();
    shell.clearMessages();
    shell.setSystemNotice("");
    shell.setConnectionError("");
    shell.setCountdown(DEFAULT_CHAT_DURATION_MS, DEFAULT_CHAT_DURATION_MS);
    shell.setEnterDisabled(isEnterDisabledByConfig());
    if (messageInput) {
      messageInput.value = "";
    }
    shell.setCharCount?.(0);
    shell.setTopic?.("");
    isComposing = false;
    pendingExecute = false;
    phase = nextScreen;
    if (nextScreen === "IDLE") {
      if (turnstileState === "used") {
        resetTurnstileWidget();
      } else if (turnstileState === "unmounted") {
        ensureTurnstile();
      }
    } else {
      removeTurnstileWidget();
    }
  };

  const blockByOtherTab = () => {
    if (destroyed) {
      return;
    }
    pendingExecute = false;
    cleanupSession();
    removeTurnstileWidget();
    phase = "MULTI_TAB";
    shell.setScreen("MULTI_TAB");
  };

  const destroy = () => {
    if (destroyed) {
      return;
    }
    destroyed = true;
    pendingExecute = false;
    cleanupSession();
    removeTurnstileWidget();
    enterButton?.removeEventListener("click", handleEnterClick);
    queuedLeaveButton?.removeEventListener("click", handleLeaveClick);
    chatLeaveButton?.removeEventListener("click", handleLeaveClick);
    chatForm?.removeEventListener("submit", handleFormSubmit);
    messageInput?.removeEventListener("input", handleInputChange);
    messageInput?.removeEventListener("focus", handleInputFocus);
    messageInput?.removeEventListener("blur", handleInputBlur);
    messageInput?.removeEventListener("keydown", handleInputKeydown);
    messageInput?.removeEventListener(
      "compositionstart",
      handleCompositionStart,
    );
    messageInput?.removeEventListener("compositionend", handleCompositionEnd);
    windowTarget?.removeEventListener?.("resize", syncViewportLayout);
    windowTarget?.visualViewport?.removeEventListener?.(
      "resize",
      syncViewportLayout,
    );
    windowTarget?.visualViewport?.removeEventListener?.(
      "scroll",
      syncViewportLayout,
    );
  };

  enterButton?.addEventListener("click", handleEnterClick);
  queuedLeaveButton?.addEventListener("click", handleLeaveClick);
  chatLeaveButton?.addEventListener("click", handleLeaveClick);
  chatForm?.addEventListener("submit", handleFormSubmit);
  messageInput?.addEventListener("input", handleInputChange);
  messageInput?.addEventListener("focus", handleInputFocus);
  messageInput?.addEventListener("blur", handleInputBlur);
  messageInput?.addEventListener("keydown", handleInputKeydown);
  messageInput?.addEventListener("compositionstart", handleCompositionStart);
  messageInput?.addEventListener("compositionend", handleCompositionEnd);
  windowTarget?.addEventListener?.("resize", syncViewportLayout);
  windowTarget?.visualViewport?.addEventListener?.(
    "resize",
    syncViewportLayout,
  );
  windowTarget?.visualViewport?.addEventListener?.(
    "scroll",
    syncViewportLayout,
  );

  if (phase === "IDLE") {
    ensureTurnstile();
  }

  return {
    getPhase: () => phase,
    handleReenter,
    blockByOtherTab,
    destroy,
  };
}

function createTabId() {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function initBrowserApp() {
  if (typeof document === "undefined") {
    return null;
  }
  const root = document.getElementById("app");
  if (!root) {
    return null;
  }

  let tabGuard = null;
  let chatClient = null;
  const shell = createAppShell(root, {
    now: () => Date.now(),
    location: window.location,
    reload: () => window.location.reload(),
    isBlocked: () => tabGuard?.isBlocked() ?? false,
    onReenter: (nextScreen) => {
      chatClient?.handleReenter(nextScreen);
    },
  });

  if (shell.getScreen() === "IDLE" && typeof BroadcastChannel === "function") {
    tabGuard = createTabGuard({
      channel: new BroadcastChannel(TAB_GUARD_CHANNEL_NAME),
      tabId: createTabId(),
      openedAt: Date.now(),
      onBlocked: () => {
        if (chatClient) {
          chatClient.blockByOtherTab();
        } else {
          shell.setScreen("MULTI_TAB");
        }
      },
    });
  }

  chatClient = createChatClient({
    root,
    shell,
    location: window.location,
    now: () => Date.now(),
    windowTarget: window,
    documentTarget: document,
  });

  const handlePageHide = () => {
    tabGuard?.close();
    chatClient.destroy();
  };
  const handlePageShow = (event) => {
    if (event?.persisted) {
      window.location.reload();
    }
  };
  window.addEventListener("pagehide", handlePageHide, { once: true });
  window.addEventListener("pageshow", handlePageShow);

  return {
    shell,
    chatClient,
    destroy: () => {
      window.removeEventListener("pagehide", handlePageHide);
      window.removeEventListener("pageshow", handlePageShow);
      tabGuard?.close();
      chatClient.destroy();
      shell.destroy();
    },
  };
}

if (typeof document !== "undefined" && document.getElementById("app")) {
  initBrowserApp();
}
