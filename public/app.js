const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const JST_OFFSET_MS = 9 * MS_PER_HOUR;
const OPEN_MS_OF_DAY = 23 * MS_PER_HOUR;
const LAST_ORDER_MS_OF_DAY = 23 * MS_PER_HOUR + 55 * MS_PER_MINUTE;

const DEFAULT_DISCONNECT_MESSAGE = "チャットが終了しました。";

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

export const CONNECTION_ERROR_MESSAGE =
  "混雑中または本日の受付を終了しました。";

export const TAB_GUARD_CHANNEL_NAME = "yoru5-tab-guard";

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

  const sections = Array.from(root.querySelectorAll("[data-screen]"));
  const turnstileContainer = root.querySelector("#turnstile-container");
  const devEnterButton = root.querySelector("#dev-enter-button");
  const connectionErrorEl = root.querySelector("#connection-error");
  const countdownEl = root.querySelector("#countdown");
  const endedReasonEl = root.querySelector("#ended-reason");
  const reloadButton = root.querySelector("#reload-button");
  const reenterButton = root.querySelector("#reenter-button");

  const devBypass = isDevBypassEnabled(locationLike);
  if (turnstileContainer) {
    turnstileContainer.hidden = devBypass;
  }
  if (devEnterButton) {
    devEnterButton.hidden = !devBypass;
  }

  let currentScreen = "CLOSED";

  const setScreen = (nextScreen) => {
    if (!SCREEN_SET.has(nextScreen)) {
      throw new Error(`Unknown screen: ${String(nextScreen)}`);
    }
    for (const section of sections) {
      section.hidden = section.dataset.screen !== nextScreen;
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

  const setCountdown = (remainingMs) => {
    if (!countdownEl) {
      return;
    }
    countdownEl.textContent = formatRemainingTime(remainingMs);
  };

  const handleReloadClick = () => {
    reload();
  };

  const handleReenterClick = () => {
    setConnectionError("");
    setScreen(
      resolveInitialScreen({
        nowMs: now(),
        location: locationLike,
        blockedByOtherTab: Boolean(isBlocked()),
      }),
    );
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
    getSiteKey: () => (turnstileContainer?.dataset?.sitekey ?? "").trim(),
    isDevBypass: () => devBypass,
    destroy: () => {
      reloadButton?.removeEventListener("click", handleReloadClick);
      reenterButton?.removeEventListener("click", handleReenterClick);
    },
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
  const shell = createAppShell(root, {
    now: () => Date.now(),
    location: window.location,
    reload: () => window.location.reload(),
    isBlocked: () => tabGuard?.isBlocked() ?? false,
  });

  if (shell.getScreen() === "IDLE" && typeof BroadcastChannel === "function") {
    tabGuard = createTabGuard({
      channel: new BroadcastChannel(TAB_GUARD_CHANNEL_NAME),
      tabId: createTabId(),
      openedAt: Date.now(),
      onBlocked: () => {
        shell.setScreen("MULTI_TAB");
      },
    });
  }

  const handlePageHide = () => {
    tabGuard?.close();
  };
  window.addEventListener("pagehide", handlePageHide, { once: true });

  return {
    shell,
    destroy: () => {
      window.removeEventListener("pagehide", handlePageHide);
      tabGuard?.close();
      shell.destroy();
    },
  };
}

if (typeof document !== "undefined" && document.getElementById("app")) {
  initBrowserApp();
}
