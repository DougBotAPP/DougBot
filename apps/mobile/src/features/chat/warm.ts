/**
 * The parts every conversation draws, each run for the first time while nothing else is going on. A module runs when it
 * is first used (`inlineRequires` in metro.config.js), so the first conversation opened after the app starts used to run
 * them all between the tap and its screen.
 */
const PARTS: readonly (() => Promise<unknown>)[] = [
  () => import("./ChatScreen"),
  () => import("@legendapp/list/keyboard"),
  () => import("react-native-keyboard-controller"),
  () => import("@/ui/Composer"),
  () => import("./MessageRow"),
  () => import("./MessageMenu"),
  () => import("./ChatBackdrop"),
  () => import("./ChatSkeleton"),
  () => import("./ChatTitle"),
  () => import("./ClippedMessage"),
  () => import("./ConversationSwitcher"),
  () => import("./DatePill"),
  () => import("./EdgePicker"),
  () => import("./EndPull"),
  () => import("./EventLine"),
  () => import("./LiveRows"),
  () => import("./MediaPickerSheet"),
  () => import("./MentionPicker"),
  () => import("./AttachmentStrip"),
  () => import("./NoAiBanner"),
  () => import("./PinsSheet"),
  () => import("./QuoteLine"),
  () => import("./ReachLines"),
  () => import("./Returns"),
  () => import("./SessionsSheet"),
  () => import("./SwipeReply"),
  () => import("./WorkLine"),
  () => import("./ReplyCard"),
  () => import("./sheets"),
  () => import("../agents/AgentInfoSheet"),
  () => import("../agents/setup/SetupCard"),
  () => import("../browser/BrowserCard"),
  () => import("../call/CallButton"),
  () => import("../missions/cards"),
  () => import("../queue/parts"),
  () => import("../search/ConversationSearch"),
  () => import("../voice/useDictation"),
];

/** The list is on screen and still for this long before the first part runs. */
const WARM_AFTER_MS = 1500;

interface WarmAppState {
  currentState?: string | null;
  addEventListener?: (type: "change", listener: (state: string) => void) => { remove?: () => void } | undefined;
}

interface WarmInteractionManager {
  runAfterInteractions?: (task: () => void) => { cancel?: () => void } | undefined;
}

export interface WarmRuntime {
  appState?: WarmAppState | null;
  interactionManager?: WarmInteractionManager | null;
  afterMs?: number;
  setTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (id: ReturnType<typeof setTimeout>) => void;
  requestIdle?: (fn: () => void) => number;
  cancelIdle?: (id: number) => void;
}

function defaultRuntime(): WarmRuntime {
  let appState: WarmAppState | null = null;
  let interactionManager: WarmInteractionManager | null = null;
  try {
    // Loaded lazily so Metro resolves `react-native` while pure unit tests can drive `createConversationWarmer`.
    const rn = require("react-native") as Record<string, unknown>;
    if (rn && typeof rn.AppState === "object" && rn.AppState !== null) {
      appState = rn.AppState as WarmAppState;
    }
    // React Native 0.88 removed InteractionManager (its dev getter throws); use it only when present.
    try {
      const im = rn?.InteractionManager as WarmInteractionManager | undefined;
      if (im && typeof im.runAfterInteractions === "function") interactionManager = im;
    } catch {
      interactionManager = null;
    }
  } catch {
    // Non-RN environment: fall back to active foreground without InteractionManager.
  }
  return { appState, interactionManager };
}

/**
 * Serialized idle warmer: awaits each dynamic import via `.finally()` before scheduling the next idle step, waits
 * for interactions when available, and pauses while `AppState.currentState !== "active"` with clean listener teardown.
 */
export function createConversationWarmer(
  parts: readonly (() => Promise<unknown>)[],
  runtime: WarmRuntime = {},
): () => () => void {
  const state: { next: number; pending: Promise<unknown> | null } = { next: 0, pending: null };
  const afterMs = runtime.afterMs ?? WARM_AFTER_MS;
  const setTimer = runtime.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = runtime.clearTimeout ?? ((id) => clearTimeout(id));
  const scheduleIdleFn =
    runtime.requestIdle ??
    (typeof requestIdleCallback === "function"
      ? (fn: () => void) => requestIdleCallback(fn)
      : (fn: () => void) => setTimeout(fn, 0) as unknown as number);
  const cancelIdleFn =
    runtime.cancelIdle ??
    (typeof cancelIdleCallback === "function"
      ? (id: number) => cancelIdleCallback(id)
      : (id: number) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>));
  const appState = runtime.appState ?? null;
  const interactionManager = runtime.interactionManager ?? null;

  return function warm(): () => void {
    if (state.next >= parts.length) return () => {};
    let stopped = false;
    let ready = false;
    let active = appState ? appState.currentState === "active" : true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let interaction: { cancel?: () => void } | null = null;
    let idle: number | null = null;
    let waitingPending = false;
    let appSub: { remove?: () => void } | null = null;

    const cancelPending = () => {
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
      if (interaction !== null) {
        interaction.cancel?.();
        interaction = null;
      }
      if (idle !== null) {
        cancelIdleFn(idle);
        idle = null;
      }
    };

    const teardown = () => {
      if (stopped) return;
      stopped = true;
      cancelPending();
      appSub?.remove?.();
      appSub = null;
    };

    const scheduleIdle = () => {
      if (stopped || !active || idle !== null || state.next >= parts.length) return;
      idle = scheduleIdleFn(step);
    };

    const gateInteractions = () => {
      if (stopped || !active) return;
      if (interactionManager?.runAfterInteractions) {
        let done = false;
        const handle = interactionManager.runAfterInteractions(() => {
          done = true;
          interaction = null;
          if (stopped || !active) return;
          ready = true;
          scheduleIdle();
        });
        if (!done && handle) interaction = handle;
      } else {
        ready = true;
        scheduleIdle();
      }
    };

    const start = () => {
      if (stopped || !active || timer !== null || interaction !== null || idle !== null) return;
      timer = setTimer(() => {
        timer = null;
        if (stopped || !active) return;
        gateInteractions();
      }, afterMs);
    };

    const step = () => {
      idle = null;
      if (stopped || !active) return;
      if (state.pending) {
        if (!waitingPending) {
          waitingPending = true;
          state.pending.finally(() => {
            waitingPending = false;
            if (!stopped && active && idle === null && state.next < parts.length) scheduleIdle();
          });
        }
        return;
      }
      const part = parts[state.next];
      if (!part) {
        teardown();
        return;
      }
      state.next += 1;
      // A part that fails to run fails again, with its error on screen, where it is used.
      let promise: Promise<unknown>;
      try {
        promise = Promise.resolve(part());
      } catch {
        promise = Promise.resolve();
      }
      const run = promise
        .catch(() => {})
        .finally(() => {
          if (state.pending === run) state.pending = null;
          if (stopped) return;
          if (state.next >= parts.length) {
            teardown();
            return;
          }
          if (active && idle === null) scheduleIdle();
        });
      state.pending = run;
    };

    appSub =
      appState?.addEventListener?.("change", (nextState) => {
        const nextActive = nextState === "active";
        if (nextActive === active) return;
        active = nextActive;
        if (!active) {
          cancelPending();
          return;
        }
        if (stopped || state.next >= parts.length) return;
        if (ready) scheduleIdle();
        else start();
      }) ?? null;

    if (active) start();

    return teardown;
  };
}

let defaultWarmer: (() => () => void) | null = null;

/** Runs the parts one at a time on idle moments, once in the app's life; the function returned stops it where it is. */
export function warmConversation(): () => void {
  if (!defaultWarmer) defaultWarmer = createConversationWarmer(PARTS, defaultRuntime());
  return defaultWarmer();
}
