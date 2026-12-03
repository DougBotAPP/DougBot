/**
 * The notch window (`Notch.tsx`): mounts the ported lab Dynamic Island engine (`src/notch/DynamicIsland.tsx`)
 * over the MacBook's camera housing via Electron's non-activating `type: "panel"` window.
 *
 * Behavior matches the lab island:
 * - While idle, folds invisibly inside the physical notch (`idleInsideNotch`), unfolding on hover to show the
 *   DougBot mark and an animated 3D greeting emoji, and opening the main window on click.
 * - While agents work, take over a browser/computer, finish a long run, or send a notification (`island.ts`),
 *   shows compact wings beside the notch with spring-interpolated `ResizeObserver` morphing and coordinated
 *   mode swaps — never stealing focus or expanding on its own without user hover/click.
 * - Clicking the Reply input enables keyboard focus only while typing and returns focus when leaving.
 */
import "../notch/dynamic-island.css";
import type { ControlAgent } from "@dougbot/adapters/runner-control";
import { Button, DougLogoImage, Icon } from "@dougbot/ui";
import {
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { useHost, useSnapshot, useStore } from "../app";
import { saidText } from "../control/activity";
import { siteLink } from "../control/browser";
import { finishedOf, type NotchHelp, type NotchState, type NotchWork, notchStateOf } from "../control/notch";
import { homeServer } from "../control/server";
import { type Home, pairedHomes } from "../control/store";
import { agentOf, usePending } from "../hooks";
import type { IslandMessage, NotchInfo } from "../host/types";
import {
  DYNAMIC_ISLAND_COMPACT_EAR_TRACK_WIDTH,
  DynamicIsland,
  DynamicIslandIdentity,
  type DynamicIslandSharedMotion,
  type DynamicIslandStateChangeReason,
  type DynamicIslandViewState,
} from "../notch/DynamicIsland";
import { type IdleGreetingMotionName, playIdleGreetingMotion } from "../notch/idle-greeting-motion";
import {
  animateModeLayers,
  type CapturedModeLayerState,
  captureModeLayerStates,
  clearPrimedModeLayerPositions,
  type IslandModeSwapSlot,
  type ModeSwapPoint,
  type ModeSwapSize,
  modeSourceAnchors,
  modeSwapElementSize,
  primeCompactModeLayerPositions,
  restoreModeTransitionFocus,
  waitForAnimations,
} from "../notch/mode-motion";
import { prefersReducedMotion } from "../notch/spring-motion";
import { AgentFace, BrandFace, Spinner } from "../ui/bits";
import { useToast } from "../ui/Toast";
import { clock, elapsedClock, since } from "../ui/time";

/**
 * The lab island's closed status geometry: a 20 px face and the agent's name on the left,
 * a colored badge on the right, 12 px from each edge; as wide as its sides need, from 360 to 412 px
 * around a 192 px notch, shifted by as much as this Mac's notch differs (`compactStatusGeometry` in the lab).
 */
const COMPACT = {
  avatar: 20,
  gap: 6,
  overlap: 6,
  edge: 12,
  badgeChrome: 32,
  nameMax: 72,
  notch: 192,
  min: 360,
  max: 412,
};

/** Finished-run peek stays visible for 5 seconds when becoming idle. */
const DONE_MS = 5_000;
/** Expanded notification panels auto-collapse back to compact badge after 12s if idle and unhovered. */
const MESSAGE_MS = 12_000;
/** Confirmation note duration after replying or approving inline. */
const SENT_MS = 1_200;
/** Idle greeting emojis rotate every 8 seconds while hovered. */
const IDLE_GREETING_INTERVAL = 8_000;

const IDLE_GREETING_EMOJIS = ["👋", "😊", "🙌", "✨"] as const;
type IdleGreetingEmoji = (typeof IDLE_GREETING_EMOJIS)[number];
const IDLE_GREETING_NAMES: Record<IdleGreetingEmoji, IdleGreetingMotionName> = {
  "👋": "wave",
  "😊": "smile",
  "🙌": "cheer",
  "✨": "sparkles",
};
const IDLE_GREETING_BACKS: Record<IdleGreetingEmoji, string | undefined> = {
  "👋": "🫶",
  "😊": "😄",
  "🙌": "👏",
  "✨": undefined,
};
const SPARKLE_STAR_CLASSES = [
  "dynamic-island-surface-idle-greeting-sparkle dynamic-island-surface-idle-greeting-sparkle-large",
  "dynamic-island-surface-idle-greeting-sparkle dynamic-island-surface-idle-greeting-sparkle-upper",
  "dynamic-island-surface-idle-greeting-sparkle dynamic-island-surface-idle-greeting-sparkle-lower",
] as const;

const DOUGBOT_COMPACT_HOVER_MOTION = {
  leadingScale: 1.22,
  trailingScale: 1.08,
  outwardTranslateX: 10,
  translateY: 4,
} as const;

const WORKING_SHARED_LEADING = { x: 29, y: 52, scale: 32 / 20 } as const;
const QUESTION_SHARED_LEADING = { x: -54.5, y: 49.5, scale: 35 / 20 } as const;
const STATUS_SHARED_TRAILING = { x: 33.75, y: 49.5, scale: 1.08 } as const;

type BadgeKind = "working" | "message" | "question" | "approval" | "failed" | "takeover";
type PresentationMode = BadgeKind | "paused" | "done" | "idle";

interface AgentIdentity {
  id: string;
  name: string;
  look?: ControlAgent["look"];
}

interface DoneWork {
  work: NotchWork;
  ms: number;
}

interface CompactStatus {
  faces: AgentIdentity[];
  name: string | null;
  badge: BadgeKind | "paused" | "done";
  label: string;
}

interface Presentation {
  mode: PresentationMode;
  status: CompactStatus | null;
  message: IslandMessage | null;
  done: DoneWork | null;
  state: NotchState;
  usingComputer: boolean;
}

export function Notch() {
  const { t } = useTranslation();
  const host = useHost();
  const snap = useSnapshot();
  const homes = pairedHomes(snap);
  const [now, setNow] = useState(() => Date.now());
  const state = notchStateOf(homes, now);
  const [info, setInfo] = useState<NotchInfo | null>(null);
  const [viewState, setViewState] = useState<DynamicIslandViewState>("compact");
  const [hovered, setHovered] = useState(false);
  const [done, setDone] = useState<DoneWork | null>(null);
  const [message, setMessage] = useState<IslandMessage | null>(null);
  const [held, setHeld] = useState(false);

  const pointerInsideRef = useRef(false);
  const focusInsideRef = useRef(false);
  const keyboardInsideRef = useRef(false);
  const queuedMessageRef = useRef<IslandMessage | null | undefined>(undefined);
  const viewStateRef = useRef<DynamicIslandViewState>(viewState);
  viewStateRef.current = viewState;
  const heldRef = useRef(held);
  heldRef.current = held;
  const activeMessageRef = useRef<IslandMessage | null>(message);
  activeMessageRef.current = message;
  const peekTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Refresh notch geometry on mount, macOS screen parameter changes, and visibility changes instead of polling.
  useEffect(() => {
    let live = true;
    const ask = () =>
      host
        .notchInfo()
        .then((next) => {
          if (live) setInfo((cur) => (sameNotch(cur, next) ? cur : next));
        })
        .catch(() => {});
    ask();
    const unlistenScreen = host.onNotchScreen?.(ask);
    const onVisible = () => {
      if (document.visibilityState === "visible") ask();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      live = false;
      unlistenScreen?.();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [host]);

  const haptic = useCallback(() => {
    void host.notchHaptic().catch(() => {});
  }, [host]);

  const syncInteractive = useCallback(
    (expandedOverride?: boolean) => {
      const expandedNow = expandedOverride ?? viewStateRef.current === "expanded";
      const interactive = pointerInsideRef.current || keyboardInsideRef.current;
      return host.notchInteractive(interactive, interactive && keyboardInsideRef.current, expandedNow).catch(() => {});
    },
    [host],
  );

  // Keep native BrowserWindow expanded height in sync with layout state even when pointer leaves an open panel.
  useEffect(() => {
    void syncInteractive(viewState === "expanded");
  }, [syncInteractive, viewState]);

  const applyQueuedMessage = useCallback(() => {
    const queued = queuedMessageRef.current;
    if (queued === undefined) return;
    queuedMessageRef.current = undefined;
    setMessage(queued);
  }, []);

  // Incoming notification message: only queue while the person is typing or inspecting an open critical request/held reply.
  useEffect(
    () =>
      host.onIslandMessage((incoming) => {
        const locking =
          viewStateRef.current === "expanded" &&
          (heldRef.current || keyboardInsideRef.current || isCriticalMessage(activeMessageRef.current));
        if (locking) {
          queuedMessageRef.current = incoming;
          return;
        }
        queuedMessageRef.current = undefined;
        setMessage(incoming);
      }),
    [host],
  );

  // If a message was read elsewhere (main chat, mobile, inbox), drop it immediately.
  const activeMessageId = message?.id;
  useEffect(() => {
    if (!activeMessageId) return;
    return host.onIslandRead((readId) => {
      if (queuedMessageRef.current && queuedMessageRef.current.id === readId) {
        queuedMessageRef.current = undefined;
      }
      if (readId !== activeMessageId) return;
      setMessage(null);
      setHeld(false);
      focusInsideRef.current = false;
      keyboardInsideRef.current = false;
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      setViewState("compact");
      void syncInteractive(false);
      applyQueuedMessage();
    });
  }, [activeMessageId, applyQueuedMessage, host, syncInteractive]);

  const dropMessage = useCallback(() => {
    setMessage(null);
    setHeld(false);
    focusInsideRef.current = false;
    keyboardInsideRef.current = false;
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    setViewState("compact");
    void syncInteractive(false);
    applyQueuedMessage();
  }, [applyQueuedMessage, syncInteractive]);

  // Auto-collapse any expanded panel after 12s when pointer is away and user isn't typing/holding.
  useEffect(() => {
    if (viewState !== "expanded" || held || hovered) return;
    const timer = setTimeout(() => {
      if (keyboardInsideRef.current && isTextField(document.activeElement)) return;
      focusInsideRef.current = false;
      keyboardInsideRef.current = false;
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      setViewState("compact");
      void syncInteractive(false);
      applyQueuedMessage();
    }, MESSAGE_MS);
    return () => clearTimeout(timer);
  }, [applyQueuedMessage, held, hovered, syncInteractive, viewState]);

  // Track finished runs to display the 5s "Done" peek when all work completes.
  const workKeys = state.work.map((w) => w.key).join("|");
  const lastWorkRef = useRef<NotchWork[] | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: evaluate completions when active work set changes
  useEffect(() => {
    const before = lastWorkRef.current;
    lastWorkRef.current = state.work;
    if (before === null) return;
    const ended = finishedOf(before, state.work, Date.now());
    if (ended && state.kind === "idle") {
      setDone(ended);
      if (peekTimerRef.current) clearTimeout(peekTimerRef.current);
      peekTimerRef.current = setTimeout(() => setDone(null), DONE_MS);
    } else if (state.work.length > 0) {
      if (peekTimerRef.current) clearTimeout(peekTimerRef.current);
      peekTimerRef.current = null;
      setDone(null);
    }
  }, [workKeys]);

  useEffect(
    () => () => {
      if (peekTimerRef.current) clearTimeout(peekTimerRef.current);
    },
    [],
  );

  // Derive target presentation strictly by lab priority order.
  const targetPresentation = buildPresentation(homes, state, message, done, t);

  // Collapse stale expanded panel if idle arrives without an active message or done state.
  useEffect(() => {
    if (viewState === "expanded" && targetPresentation.mode === "idle") {
      focusInsideRef.current = false;
      keyboardInsideRef.current = false;
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      setViewState("compact");
      void syncInteractive(false);
    }
  }, [syncInteractive, targetPresentation.mode, viewState]);

  // Tick 1s timer only while a live mode with timestamps/elapsed clocks is shown (zero work in idle).
  useEffect(() => {
    if (targetPresentation.mode === "idle") return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [targetPresentation.mode]);

  // Reset interaction and collapse when window loses focus (e.g. click outside after typing).
  useEffect(() => {
    const close = () => {
      pointerInsideRef.current = false;
      focusInsideRef.current = false;
      keyboardInsideRef.current = false;
      setHeld(false);
      setHovered(false);
      setViewState("compact");
      void host.notchInteractive(false, false, false).catch(() => {});
      applyQueuedMessage();
    };
    window.addEventListener("blur", close);
    return () => window.removeEventListener("blur", close);
  }, [applyQueuedMessage, host]);

  // Synchronized mode-swap animation controller (`apps/desktop/src/notch/mode-motion.ts`).
  const transitionRootRef = useRef<HTMLDivElement>(null);
  const [compactLayoutPresentation, setCompactLayoutPresentation] = useState<Presentation>(targetPresentation);
  const compactLayoutPresentationRef = useRef(compactLayoutPresentation);
  compactLayoutPresentationRef.current = compactLayoutPresentation;
  const [outgoingPresentation, setOutgoingPresentation] = useState<Presentation | undefined>(undefined);
  const [modeTransitioning, setModeTransitioning] = useState(false);
  const modeTransitioningRef = useRef(false);
  modeTransitioningRef.current = modeTransitioning;
  const lastModeRef = useRef<PresentationMode>(targetPresentation.mode);
  const lastSnapshotRef = useRef<Presentation>(targetPresentation);
  const modeVersionRef = useRef(0);
  const modeFrameRef = useRef<number | undefined>(undefined);
  const modeAnimationsRef = useRef<Animation[]>([]);

  const cancelModeTransition = useCallback(() => {
    if (modeFrameRef.current !== undefined) cancelAnimationFrame(modeFrameRef.current);
    modeFrameRef.current = undefined;
    for (const animation of modeAnimationsRef.current) animation.cancel();
    modeAnimationsRef.current = [];
    clearPrimedModeLayerPositions(transitionRootRef.current ?? undefined);
    modeTransitioningRef.current = false;
  }, []);

  useEffect(() => cancelModeTransition, [cancelModeTransition]);

  const startTransition = useCallback(
    (
      version: number,
      capturedLayers: Map<string, CapturedModeLayerState>,
      sourceAnchors: Map<IslandModeSwapSlot, ModeSwapPoint>,
      sourceSize: ModeSwapSize | undefined,
      primedOffsets: ReadonlyMap<HTMLElement, ModeSwapPoint>,
    ) => {
      if (version !== modeVersionRef.current) return;
      const transitionRoot = transitionRootRef.current ?? undefined;
      const animations = animateModeLayers(
        transitionRoot,
        capturedLayers,
        sourceAnchors,
        sourceSize,
        primedOffsets,
        prefersReducedMotion(),
      );
      clearPrimedModeLayerPositions(transitionRoot);
      modeAnimationsRef.current = animations;
      void waitForAnimations(animations).then(() => {
        if (version !== modeVersionRef.current) return;
        const completedAnimations = modeAnimationsRef.current;
        modeAnimationsRef.current = [];
        if (transitionRootRef.current) {
          for (const el of transitionRootRef.current.querySelectorAll<HTMLElement>(
            ".dynamic-island-mode-layer, [data-island-motion-content]",
          )) {
            el.style.removeProperty("opacity");
            el.style.removeProperty("filter");
            el.style.removeProperty("transform");
          }
        }
        modeTransitioningRef.current = false;
        setOutgoingPresentation(undefined);
        setModeTransitioning(false);
        queueMicrotask(() => {
          for (const animation of completedAnimations) animation.cancel();
        });
      });
    },
    [],
  );

  // Sync compact layout width when idle/untransitioning within the same mode.
  useEffect(() => {
    if (
      viewState === "compact" &&
      !modeTransitioning &&
      !sameCompactLayout(compactLayoutPresentation, targetPresentation)
    ) {
      setCompactLayoutPresentation(targetPresentation);
    }
  }, [compactLayoutPresentation, modeTransitioning, targetPresentation, viewState]);

  useLayoutEffect(() => {
    const previousMode = lastModeRef.current;
    const nextMode = targetPresentation.mode;
    if (nextMode === previousMode) {
      lastSnapshotRef.current = targetPresentation;
      if (
        !modeTransitioningRef.current &&
        viewStateRef.current === "compact" &&
        !sameCompactLayout(compactLayoutPresentationRef.current, targetPresentation)
      ) {
        setCompactLayoutPresentation(targetPresentation);
      }
      return;
    }

    const root = transitionRootRef.current ?? undefined;
    const capturedLayers: Map<string, CapturedModeLayerState> = captureModeLayerStates(root);
    const sourceAnchors: Map<IslandModeSwapSlot, ModeSwapPoint> = modeSourceAnchors(capturedLayers, previousMode);
    const sourceSize: ModeSwapSize | undefined = modeSwapElementSize(
      root?.querySelector<HTMLElement>(".dynamic-island-shell"),
    );
    restoreModeTransitionFocus(root);
    cancelModeTransition();

    const version = ++modeVersionRef.current;
    const previousSnapshot = lastSnapshotRef.current;
    lastModeRef.current = nextMode;
    lastSnapshotRef.current = targetPresentation;
    modeTransitioningRef.current = true;
    setOutgoingPresentation(previousSnapshot);
    setModeTransitioning(true);

    modeFrameRef.current = requestAnimationFrame(() => {
      modeFrameRef.current = undefined;
      if (version !== modeVersionRef.current) return;
      flushSync(() => {
        setCompactLayoutPresentation(targetPresentation);
      });
      if (version !== modeVersionRef.current) return;
      if (viewStateRef.current === "compact") {
        const primedOffsets = primeCompactModeLayerPositions(
          transitionRootRef.current ?? undefined,
          sourceAnchors,
          sourceSize,
        );
        modeFrameRef.current = requestAnimationFrame(() => {
          modeFrameRef.current = undefined;
          startTransition(version, capturedLayers, sourceAnchors, sourceSize, primedOffsets);
        });
        return;
      }
      startTransition(version, capturedLayers, sourceAnchors, sourceSize, new Map());
    });
  }, [cancelModeTransition, startTransition, targetPresentation]);

  // Pointer/focus/keyboard handlers for the non-activating NSPanel bounds.
  const handleMouseOver = (event: ReactMouseEvent<HTMLFieldSetElement>) => {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
    if (!pointerInsideRef.current) haptic();
    pointerInsideRef.current = true;
    void syncInteractive();
  };

  const handleMouseOut = (event: ReactMouseEvent<HTMLFieldSetElement>) => {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
    pointerInsideRef.current = false;
    if (viewStateRef.current === "compact" && !focusInsideRef.current) applyQueuedMessage();
    void syncInteractive();
  };

  const handleFocus = (event: React.FocusEvent<HTMLFieldSetElement>) => {
    if (!isTextField(event.target)) return;
    focusInsideRef.current = true;
    keyboardInsideRef.current = true;
    void syncInteractive();
  };

  const handleBlur = (event: React.FocusEvent<HTMLFieldSetElement>) => {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) {
      if (!isTextField(event.relatedTarget)) {
        focusInsideRef.current = false;
        keyboardInsideRef.current = false;
        void syncInteractive();
      }
      return;
    }
    focusInsideRef.current = false;
    keyboardInsideRef.current = false;
    if (viewStateRef.current === "compact" && !pointerInsideRef.current) applyQueuedMessage();
    void syncInteractive();
  };

  const handlePointerDown = async (event: ReactPointerEvent<HTMLFieldSetElement>) => {
    const field = event.target;
    if (!isTextField(field)) return;
    if (!keyboardInsideRef.current) {
      keyboardInsideRef.current = true;
      await syncInteractive();
    }
    if (keyboardInsideRef.current && document.activeElement !== field) {
      field.focus();
    }
  };

  const handleStateChange = useCallback(
    (next: DynamicIslandViewState, reason: DynamicIslandStateChangeReason) => {
      if (targetPresentation.mode === "idle") {
        if (next === "expanded") {
          haptic();
          void host.notchOpenApp().catch(() => {});
        }
        return;
      }
      if (reason === "hover-exit" && keyboardInsideRef.current && isTextField(document.activeElement)) return;
      if (reason === "pointer" || reason === "keyboard" || reason === "escape") haptic();
      setViewState(next);
      if (next === "compact") {
        focusInsideRef.current = false;
        keyboardInsideRef.current = false;
        const shouldBlur = reason !== "keyboard" && document.activeElement instanceof HTMLElement;
        if (reason === "escape") {
          queueMicrotask(() => {
            if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
            void syncInteractive(false);
          });
        } else {
          if (shouldBlur) (document.activeElement as HTMLElement).blur();
          void syncInteractive(false);
        }
        if (!pointerInsideRef.current) {
          applyQueuedMessage();
        }
      } else {
        void syncInteractive(true);
      }
    },
    [applyQueuedMessage, haptic, host, syncInteractive, targetPresentation.mode],
  );

  const openAppWindow = useCallback(() => {
    haptic();
    pointerInsideRef.current = false;
    focusInsideRef.current = false;
    keyboardInsideRef.current = false;
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    setViewState("compact");
    void host.notchInteractive(false, false, false).catch(() => {});
    void host.showWindow("popover").catch(() => {});
  }, [haptic, host]);

  const collapseFromAction = useCallback(() => {
    focusInsideRef.current = false;
    keyboardInsideRef.current = false;
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    setViewState("compact");
    if (!pointerInsideRef.current) {
      void host.notchInteractive(false, false, false).catch(() => {});
      applyQueuedMessage();
    } else {
      void syncInteractive(false);
    }
  }, [applyQueuedMessage, host, syncInteractive]);

  const nw = info?.width ?? 0;
  const nh = info?.height ?? 0;
  const idleFoldedIntoNotch = Boolean(
    info && compactLayoutPresentation.mode === "idle" && !hovered && viewState === "compact",
  );
  const compactWidth =
    info === null
      ? undefined
      : idleFoldedIntoNotch
        ? nw
        : compactLayoutPresentation.status
          ? statusWidth(nw, compactLayoutPresentation.status)
          : nw + DYNAMIC_ISLAND_COMPACT_EAR_TRACK_WIDTH * 2;

  const sharedMotion = computeSharedMotion(targetPresentation, compactWidth, nh);
  const hasStatusBadge = targetPresentation.status !== null;
  const isWidePanel =
    targetPresentation.mode === "takeover" ||
    targetPresentation.mode === "approval" ||
    targetPresentation.mode === "question" ||
    targetPresentation.mode === "failed" ||
    targetPresentation.mode === "message" ||
    targetPresentation.mode === "done";

  const modeClassName =
    targetPresentation.mode === "message"
      ? "dynamic-island-message-first"
      : targetPresentation.mode === "done" || targetPresentation.mode === "paused"
        ? "dynamic-island-working"
        : `dynamic-island-${targetPresentation.mode}`;

  const islandClasses = [
    "dougbot-dynamic-island",
    modeClassName,
    hasStatusBadge ? "dynamic-island-status" : undefined,
    idleFoldedIntoNotch ? "dynamic-island-idle-in-notch" : undefined,
    isWidePanel ? "dynamic-island-panel-wide" : undefined,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <main className="dynamic-island-surface" data-theme="dark" aria-label={t("desktop.notch.label")}>
      {info && (
        <fieldset
          className="dynamic-island-surface-anchor"
          aria-label={t("desktop.notch.label")}
          onMouseOver={handleMouseOver}
          onMouseOut={handleMouseOut}
          onFocus={handleFocus}
          onBlur={handleBlur}
          onPointerDown={(e) => void handlePointerDown(e)}
        >
          <div
            ref={transitionRootRef}
            className="dougbot-dynamic-island-transition-root"
            data-mode-transitioning={modeTransitioning ? "true" : undefined}
          >
            <DynamicIsland
              label={t("desktop.notch.label")}
              expandLabel={t("desktop.notch.open")}
              collapseLabel={t("desktop.common.close")}
              ariaLive={
                targetPresentation.mode === "approval" || targetPresentation.mode === "takeover" ? "polite" : undefined
              }
              state={viewState}
              displayMode="notch"
              notchSize={info}
              usingComputer={targetPresentation.usingComputer}
              extendedHoverArea
              onStateChange={handleStateChange}
              compactWidth={compactWidth}
              compactHeight={nh}
              compactContentFollowsResize={!modeTransitioning}
              sharedMotion={sharedMotion}
              hoverBehavior="grow"
              hoverContentMotion={DOUGBOT_COMPACT_HOVER_MOTION}
              onHoverChange={setHovered}
              className={islandClasses}
              compactLeading={
                <IslandModeSwap
                  slot="compact-leading"
                  mode={targetPresentation.mode}
                  outgoingMode={outgoingPresentation?.mode}
                  outgoingNode={
                    outgoingPresentation ? <CompactLeading presentation={outgoingPresentation} homes={homes} /> : null
                  }
                >
                  <CompactLeading presentation={targetPresentation} homes={homes} />
                </IslandModeSwap>
              }
              compactTrailing={
                <IslandModeSwap
                  slot="compact-trailing"
                  mode={targetPresentation.mode}
                  outgoingMode={outgoingPresentation?.mode}
                  outgoingNode={
                    outgoingPresentation ? (
                      <CompactTrailing presentation={outgoingPresentation} hovered={hovered} />
                    ) : null
                  }
                >
                  <CompactTrailing presentation={targetPresentation} hovered={hovered} />
                </IslandModeSwap>
              }
              expandedContent={
                <IslandModeSwap
                  slot="expanded"
                  block
                  mode={targetPresentation.mode}
                  outgoingMode={outgoingPresentation?.mode}
                  outgoingNode={
                    outgoingPresentation ? (
                      <ExpandedContent
                        presentation={outgoingPresentation}
                        homes={homes}
                        now={now}
                        onHold={setHeld}
                        onAct={haptic}
                        onDoneMessage={dropMessage}
                        onCollapse={collapseFromAction}
                        onOpenApp={openAppWindow}
                      />
                    ) : null
                  }
                >
                  <ExpandedContent
                    presentation={targetPresentation}
                    homes={homes}
                    now={now}
                    onHold={setHeld}
                    onAct={haptic}
                    onDoneMessage={dropMessage}
                    onCollapse={collapseFromAction}
                    onOpenApp={openAppWindow}
                  />
                </IslandModeSwap>
              }
            />
          </div>
        </fieldset>
      )}
    </main>
  );
}

function IslandModeSwap({
  slot,
  mode,
  outgoingMode,
  outgoingNode,
  block,
  children,
}: {
  slot: IslandModeSwapSlot;
  mode: PresentationMode;
  outgoingMode?: PresentationMode | undefined;
  outgoingNode?: ReactNode;
  block?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={["dynamic-island-mode-swap", block ? "dynamic-island-mode-swap-block" : undefined]
        .filter(Boolean)
        .join(" ")}
      data-island-mode-slot={slot}
    >
      {outgoingMode && outgoingNode && (
        <div
          className="dynamic-island-mode-layer dynamic-island-mode-layer-outgoing"
          data-island-mode-layer="outgoing"
          data-island-mode={outgoingMode}
          aria-hidden="true"
        >
          {outgoingNode}
        </div>
      )}
      <div className="dynamic-island-mode-layer" data-island-mode-layer="incoming" data-island-mode={mode}>
        {children}
      </div>
    </div>
  );
}

function CompactLeading({ presentation, homes }: { presentation: Presentation; homes: Home[] }) {
  if (presentation.mode === "idle") {
    return (
      <span className="dynamic-island-surface-leading-anchor" data-island-spatial-anchor="center">
        <DougLogoImage size={20} className="dynamic-island-surface-logo" />
      </span>
    );
  }

  const status = presentation.status;
  if (!status) return null;

  if (presentation.mode === "working" || presentation.mode === "paused") {
    const isWorking = presentation.mode === "working";
    const fallbackHome = homes[0];
    return (
      <span
        className="dynamic-island-surface-leading-anchor dynamic-island-surface-compact-identity"
        data-island-spatial-anchor="center"
      >
        <span className="dynamic-island-surface-avatar-stack">
          {status.faces.map((face) => (
            <span
              key={face.id || face.name || fallbackHome?.homeId || "a"}
              className="dynamic-island-surface-avatar-stack-item"
            >
              <AgentFace agent={face} size="xs" state={isWorking ? "writing" : "waiting"} />
            </span>
          ))}
        </span>
        {status.name && (
          <span className="dynamic-island-surface-compact-name" data-island-motion-content="">
            {status.name}
          </span>
        )}
      </span>
    );
  }

  const primaryFace = status.faces[0];
  if (!primaryFace) return null;
  const faceState = presentation.mode === "takeover" ? "waiting" : undefined;
  const faceExpression = presentation.mode === "message" || presentation.mode === "done" ? "happy" : undefined;

  return (
    <span
      className="dynamic-island-surface-leading-anchor dynamic-island-surface-compact-identity"
      data-island-spatial-anchor="center"
    >
      <AgentFace agent={primaryFace} size="xs" state={faceState} expression={faceExpression} />
      {status.name && (
        <span className="dynamic-island-surface-compact-name" data-island-motion-content="">
          {status.name}
        </span>
      )}
    </span>
  );
}

function CompactTrailing({ presentation, hovered }: { presentation: Presentation; hovered: boolean }) {
  if (presentation.mode === "idle") {
    return (
      <span className="dynamic-island-surface-content-swap dynamic-island-surface-compact-swap">
        <IdleGreetingEmoji moving={hovered} />
      </span>
    );
  }

  const status = presentation.status;
  if (!status) return null;

  return (
    <span className="dynamic-island-surface-content-swap dynamic-island-surface-compact-swap">
      <CompactStatusBadge badge={status.badge} label={status.label} />
    </span>
  );
}

function CompactStatusBadge({ badge, label }: { badge: CompactStatus["badge"]; label: string }) {
  const badgeClass =
    badge === "working"
      ? "dynamic-island-surface-working-badge"
      : badge === "message"
        ? "dynamic-island-surface-message-badge"
        : badge === "question"
          ? "dynamic-island-surface-question-badge"
          : badge === "approval" || badge === "paused"
            ? "dynamic-island-surface-approval-badge"
            : badge === "takeover"
              ? "dynamic-island-surface-takeover-badge"
              : badge === "done"
                ? "dynamic-island-surface-working-badge"
                : "dynamic-island-surface-failed-badge";

  return (
    <span
      className={`dynamic-island-surface-status-badge ${badgeClass}`}
      data-island-spatial-anchor="end"
      data-island-motion-content=""
      aria-hidden="true"
    >
      {badge === "working" ? (
        <span className="dynamic-island-surface-status-badge-icon">
          <Spinner size={12} />
        </span>
      ) : badge === "message" ? (
        <Icon name="message" size={14} className="dynamic-island-surface-status-badge-icon" />
      ) : badge === "question" ? (
        <Icon name="question" size={14} className="dynamic-island-surface-status-badge-icon" />
      ) : badge === "approval" || badge === "done" ? (
        <Icon name="check" size={14} className="dynamic-island-surface-status-badge-icon" />
      ) : badge === "takeover" ? (
        <Icon name="computerMac" size={14} className="dynamic-island-surface-status-badge-icon" />
      ) : badge === "paused" ? (
        <Icon name="pause" size={14} className="dynamic-island-surface-status-badge-icon" />
      ) : (
        <Icon name="alert" size={14} className="dynamic-island-surface-status-badge-icon" />
      )}
      <span className="dynamic-island-surface-status-badge-label">{label}</span>
    </span>
  );
}

function IdleGreetingEmoji({ moving }: { moving: boolean }) {
  const [index, setIndex] = useState(0);
  const [activeSlot, setActiveSlot] = useState<0 | 1>(0);
  const [firstEmoji, setFirstEmoji] = useState<IdleGreetingEmoji>(IDLE_GREETING_EMOJIS[0]);
  const [secondEmoji, setSecondEmoji] = useState<IdleGreetingEmoji>(IDLE_GREETING_EMOJIS[0]);
  const layersRef = useRef<[HTMLSpanElement | null, HTMLSpanElement | null]>([null, null]);
  const motionsRef = useRef<[Animation[], Animation[]]>([[], []]);
  const frameRef = useRef<number | undefined>(undefined);
  const indexRef = useRef(index);
  const activeSlotRef = useRef(activeSlot);
  const firstEmojiRef = useRef(firstEmoji);
  const secondEmojiRef = useRef(secondEmoji);
  indexRef.current = index;
  activeSlotRef.current = activeSlot;
  firstEmojiRef.current = firstEmoji;
  secondEmojiRef.current = secondEmoji;

  const playSlotMotion = useCallback((slot: 0 | 1, emoji: IdleGreetingEmoji, shouldMove: boolean) => {
    for (const anim of motionsRef.current[slot]) anim.cancel();
    motionsRef.current[slot] = [];
    const layer = layersRef.current[slot];
    if (!layer || !shouldMove || prefersReducedMotion()) return;
    motionsRef.current[slot] = playIdleGreetingMotion(IDLE_GREETING_NAMES[emoji], layer);
  }, []);

  useEffect(() => {
    if (!moving || frameRef.current !== undefined) return;
    const slot = activeSlotRef.current;
    if (motionsRef.current[slot].some((anim) => anim.playState === "running")) return;
    playSlotMotion(slot, slot === 0 ? firstEmojiRef.current : secondEmojiRef.current, true);
  }, [moving, playSlotMotion]);

  useEffect(() => {
    if (!moving) return;
    const timer = setInterval(() => {
      const nextIndex = (indexRef.current + 1) % IDLE_GREETING_EMOJIS.length;
      const nextEmoji = IDLE_GREETING_EMOJIS[nextIndex] ?? IDLE_GREETING_EMOJIS[0];
      const nextSlot: 0 | 1 = activeSlotRef.current === 0 ? 1 : 0;
      if (nextSlot === 0) setFirstEmoji(nextEmoji);
      else setSecondEmoji(nextEmoji);
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = undefined;
        setIndex(nextIndex);
        setActiveSlot(nextSlot);
        playSlotMotion(nextSlot, nextEmoji, true);
      });
    }, IDLE_GREETING_INTERVAL);
    return () => clearInterval(timer);
  }, [moving, playSlotMotion]);

  useEffect(
    () => () => {
      if (frameRef.current !== undefined) cancelAnimationFrame(frameRef.current);
      for (const anim of [...motionsRef.current[0], ...motionsRef.current[1]]) anim.cancel();
    },
    [],
  );

  return (
    <span
      className="dynamic-island-surface-idle-greeting"
      data-active-slot={activeSlot}
      data-island-motion-content=""
      data-island-spatial-anchor="end"
      aria-hidden="true"
    >
      <span
        ref={(el) => {
          layersRef.current[0] = el;
        }}
        className="dynamic-island-surface-idle-greeting-layer"
        data-greeting={IDLE_GREETING_NAMES[firstEmoji]}
        data-active={activeSlot === 0 ? "true" : undefined}
      >
        <IdleGreetingCard emoji={firstEmoji} />
      </span>
      <span
        ref={(el) => {
          layersRef.current[1] = el;
        }}
        className="dynamic-island-surface-idle-greeting-layer"
        data-greeting={IDLE_GREETING_NAMES[secondEmoji]}
        data-active={activeSlot === 1 ? "true" : undefined}
      >
        <IdleGreetingCard emoji={secondEmoji} />
      </span>
    </span>
  );
}

function IdleGreetingCard({ emoji }: { emoji: IdleGreetingEmoji }) {
  const back = IDLE_GREETING_BACKS[emoji];
  return (
    <span className="dynamic-island-surface-idle-greeting-card">
      <span className="dynamic-island-surface-idle-greeting-face">
        {emoji === "✨"
          ? SPARKLE_STAR_CLASSES.map((starClass) => (
              <span key={starClass} className={starClass}>
                {emoji}
              </span>
            ))
          : emoji}
      </span>
      {back && (
        <span className="dynamic-island-surface-idle-greeting-face dynamic-island-surface-idle-greeting-face-back">
          {back}
        </span>
      )}
    </span>
  );
}

function ExpandedContent({
  presentation,
  homes,
  now,
  onHold,
  onAct,
  onDoneMessage,
  onCollapse,
  onOpenApp,
}: {
  presentation: Presentation;
  homes: Home[];
  now: number;
  onHold: (held: boolean) => void;
  onAct: () => void;
  onDoneMessage: () => void;
  onCollapse: () => void;
  onOpenApp: () => void;
}) {
  if (presentation.mode === "idle") return null;

  if (presentation.mode === "takeover") {
    return (
      <TakeoverPanel
        homes={homes}
        helpList={presentation.state.help}
        workList={presentation.state.work}
        onAct={onAct}
        onCollapse={onCollapse}
      />
    );
  }

  if (presentation.message) {
    return (
      <MessagePanel
        key={presentation.message.id}
        home={homes.find((h) => h.status?.org?.id === presentation.message?.orgId)}
        message={presentation.message}
        now={now}
        onHold={onHold}
        onAct={onAct}
        onDone={onDoneMessage}
      />
    );
  }

  if (presentation.mode === "done" && presentation.done) {
    return (
      <DonePanel
        home={homes.find((h) => h.homeId === presentation.done?.work.homeId)}
        done={presentation.done}
        onOpenApp={onOpenApp}
      />
    );
  }

  return (
    <WorkingPanel
      homes={homes}
      state={presentation.state}
      compactFaces={presentation.status?.faces ?? []}
      now={now}
      onAct={onAct}
      onOpenApp={onOpenApp}
    />
  );
}

function TakeoverPanel({
  homes,
  helpList,
  workList,
  onAct,
  onCollapse,
}: {
  homes: Home[];
  helpList: NotchHelp[];
  workList: NotchWork[];
  onAct: () => void;
  onCollapse: () => void;
}) {
  const { t } = useTranslation();
  const host = useHost();
  const store = useStore();
  const primary = helpList[0];
  if (!primary) return null;

  const homeOf = (id: string) => homes.find((h) => h.homeId === id);
  const primaryHome = homeOf(primary.homeId);
  const agent = agentOf(primaryHome, { id: primary.agentId, name: t("desktop.notch.someAgent") });
  const titleParts = splitAgentTitle(t("desktop.notch.needs", { agent: "\u0000" }));
  const detail = [primary.host, primary.request].filter(Boolean).join(" · ");
  const macDesktopWork = workList.find((w) => w.macDesktop);

  const openHelp = (item: NotchHelp) => {
    onAct();
    const h = homeOf(item.homeId);
    const server = h ? homeServer(h) : null;
    if (server) void host.openExternal(siteLink(server, item.link, server)).catch(() => {});
    onCollapse();
  };

  return (
    <article className="dynamic-island-surface-attention-panel">
      <DynamicIslandIdentity
        name={titleParts.before ? `${titleParts.before} ${agent.name}` : agent.name}
        status={titleParts.after}
        description={detail || undefined}
      />
      {helpList.slice(1).map((item) => {
        const extraAgent = agentOf(homeOf(item.homeId), { id: item.agentId, name: t("desktop.notch.someAgent") });
        const extraDetail = [item.host, item.request].filter(Boolean).join(" · ");
        return (
          <div key={item.key} className="dynamic-island-surface-list">
            <div className="dynamic-island-surface-row-group">
              <button type="button" className="dynamic-island-surface-row" onClick={() => openHelp(item)}>
                <span className="dynamic-island-surface-working-avatar-slot">
                  <AgentFace agent={extraAgent} size="sm" state="waiting" />
                </span>
                <span className="dynamic-island-surface-row-copy" data-island-motion-content="">
                  <strong>{t("desktop.notch.needs", { agent: extraAgent.name })}</strong>
                  {extraDetail && <small>{extraDetail}</small>}
                </span>
              </button>
            </div>
          </div>
        );
      })}
      <div className="dynamic-island-surface-actions" data-island-motion-content="">
        {macDesktopWork && (
          <Button
            size="sm"
            variant="danger"
            icon="stop"
            onClick={() => {
              onAct();
              void store.request(macDesktopWork.homeId, { type: "desktop.stop" }).catch(() => {});
            }}
          >
            {t("desktop.notch.stop")}
          </Button>
        )}
        <Button size="sm" variant="primary" icon="pointer" onClick={() => openHelp(primary)}>
          {t("desktop.notch.open")}
        </Button>
      </div>
    </article>
  );
}

function WorkingPanel({
  homes,
  state,
  compactFaces,
  now,
  onAct,
  onOpenApp,
}: {
  homes: Home[];
  state: NotchState;
  compactFaces: AgentIdentity[];
  now: number;
  onAct: () => void;
  onOpenApp: () => void;
}) {
  const { t, i18n } = useTranslation();
  const store = useStore();
  const toast = useToast();
  const [pending, run] = usePending<"resume">();
  const homeOf = (id: string) => homes.find((h) => h.homeId === id);

  // Track which row indices receive a flying compact avatar so slots never render duplicate faces or holes.
  const flyingSlots = new Set<number>();
  if (state.kind !== "paused") {
    if (compactFaces.length === 1) {
      if (state.work.length > 0) flyingSlots.add(0);
    } else {
      const claimedAgents = new Set<string>();
      state.work.forEach((w, idx) => {
        if (flyingSlots.size >= compactFaces.length || !w.agent) return;
        if (claimedAgents.has(w.agent.id)) return;
        claimedAgents.add(w.agent.id);
        flyingSlots.add(idx);
      });
    }
  }

  const resume = () => {
    onAct();
    void run("resume", () =>
      store.requestAll({ type: "resume" }).catch(() => toast(t("desktop.common.error"), "alert")),
    );
  };

  return (
    <div className="dynamic-island-surface-panel">
      {state.kind === "paused" && (
        <div className="dynamic-island-surface-list">
          <div className="dynamic-island-surface-row-group">
            <button
              type="button"
              className="dynamic-island-surface-row"
              onClick={resume}
              disabled={pending === "resume"}
            >
              <span className="dynamic-island-surface-working-avatar-slot">
                <Icon name="pause" size={20} />
              </span>
              <span className="dynamic-island-surface-row-copy" data-island-motion-content="">
                <strong>{t("desktop.notch.pausedTitle")}</strong>
                <small>{t("desktop.notch.pausedBody")}</small>
              </span>
              <span className="dynamic-island-surface-row-clock">{t("desktop.notch.resume")}</span>
            </button>
          </div>
        </div>
      )}
      <div className="dynamic-island-surface-list">
        {state.work.map((w, index) => {
          const home = homeOf(w.homeId);
          const agent = w.agent ? agentOf(home, w.agent) : null;
          const what = saidText(t, w, (iso) => clock(iso, i18n.language, new Date()));
          const started = w.startedAt ? Date.parse(w.startedAt) : Number.NaN;
          const who = agent?.name || t("desktop.notch.someAgent");
          const title =
            w.use === "computer"
              ? t("desktop.notch.usingComputer", { agent: who })
              : w.browser
                ? t("desktop.notch.inBrowser", { agent: who })
                : w.use === "browser"
                  ? t("desktop.notch.usingBrowser", { agent: who })
                  : agent
                    ? agent.name
                    : what;
          const detail = [
            w.use === "computer" ? t("desktop.notch.computerHint") : null,
            w.where,
            w.command,
            agent && what !== title ? what : null,
          ]
            .filter(Boolean)
            .join(" · ");
          const fliesHere = flyingSlots.has(index);
          return (
            <div key={w.key} className="dynamic-island-surface-row-group">
              <button
                type="button"
                className="dynamic-island-surface-row dynamic-island-surface-animated-row"
                onClick={onOpenApp}
              >
                <span className="dynamic-island-surface-working-avatar-slot" aria-hidden="true">
                  {!fliesHere &&
                    (agent ? (
                      <AgentFace agent={agent} size="sm" state={state.kind === "paused" ? "waiting" : "writing"} />
                    ) : (
                      <BrandFace size="sm" />
                    ))}
                </span>
                <span className="dynamic-island-surface-row-copy" data-island-motion-content="">
                  <strong>{title}</strong>
                  {detail && <small>{detail}</small>}
                </span>
                {!w.macDesktop && Number.isFinite(started) && (
                  <time className="dynamic-island-surface-row-clock">{elapsedClock(now - started)}</time>
                )}
              </button>
              {w.macDesktop && (
                <Button
                  size="sm"
                  variant="ghost"
                  icon="stop"
                  iconOnly
                  className="dynamic-island-surface-row-stop"
                  aria-label={t("desktop.notch.stop")}
                  onClick={() => {
                    onAct();
                    void store.request(w.homeId, { type: "desktop.stop" }).catch(() => {});
                  }}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function DonePanel({ home, done, onOpenApp }: { home: Home | undefined; done: DoneWork; onOpenApp: () => void }) {
  const { t, i18n } = useTranslation();
  const agent = agentOf(home, done.work.agent ?? { id: "", name: t("desktop.notch.someAgent") });
  const what = saidText(t, done.work, (iso) => clock(iso, i18n.language, new Date()));
  const titleParts = splitAgentTitle(t("desktop.notch.done", { agent: "\u0000" }));
  return (
    <article className="dynamic-island-surface-panel">
      <DynamicIslandIdentity
        name={titleParts.before ? `${titleParts.before} ${agent.name}` : agent.name}
        status={titleParts.after}
        description={[what, elapsedClock(done.ms)].filter(Boolean).join(" · ") || undefined}
      />
      <div className="dynamic-island-surface-actions" data-island-motion-content="">
        <Button size="sm" variant="primary" icon="arrowRight" onClick={onOpenApp}>
          {t("desktop.notch.openApp")}
        </Button>
      </div>
    </article>
  );
}

function MessagePanel({
  home,
  message,
  now,
  onHold,
  onAct,
  onDone,
}: {
  home: Home | undefined;
  message: IslandMessage;
  now: number;
  onHold: (held: boolean) => void;
  onAct: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const host = useHost();
  const [text, setText] = useState("");
  const [inputFocused, setInputFocused] = useState(false);
  const [sending, setSending] = useState<"idle" | "sending" | "sent" | "failed">("idle");
  const [deciding, setDeciding] = useState<
    "idle" | "approving" | "refusing" | "approved" | "refused" | "skipped" | "failed"
  >("idle");

  const someone = { id: "", name: t("desktop.notch.someAgent") };
  const known = message.agent?.name ? message.agent : null;
  const agent = known ? { ...agentOf(home, known), ...(known.look ? { look: known.look } : {}) } : someone;
  const titleKey = {
    message: "desktop.notch.replied",
    question: "desktop.notch.asked",
    approval: "desktop.notch.approval",
    failed: "desktop.notch.failed",
  }[message.mode];
  const titleParts = splitAgentTitle(t(titleKey, { agent: "\u0000" }));
  const when = message.at ? since(message.at, t, now) : "";
  const canReply = message.mode === "message" && !!message.channelId;
  const decidable = message.mode === "approval" && message.approval?.routine === true;
  const busy = deciding === "approving" || deciding === "refusing";

  useEffect(
    () => onHold(inputFocused || text.trim().length > 0 || sending === "sending" || busy),
    [inputFocused, text, sending, busy, onHold],
  );

  const decide = (approve: boolean) => {
    const id = message.approval?.id;
    if (!id || busy) return;
    onAct();
    setDeciding(approve ? "approving" : "refusing");
    host
      .islandDecide(message, id, approve)
      .then((result) => {
        if (result === "skipped") {
          setDeciding("skipped");
          return;
        }
        setDeciding(approve ? "approved" : "refused");
        setTimeout(onDone, SENT_MS);
      })
      .catch(() => setDeciding("failed"));
  };

  const send = (e: FormEvent) => {
    e.preventDefault();
    const words = text.trim();
    if (!words || sending === "sending") return;
    onAct();
    setSending("sending");
    host
      .islandReply(message, words)
      .then(() => {
        setText("");
        setSending("sent");
        setTimeout(onDone, SENT_MS);
      })
      .catch(() => setSending("failed"));
  };

  const open = () => {
    onAct();
    void host.islandOpen(message).catch(() => {});
    onDone();
  };

  const said = message.approval?.title || message.text;
  const panelClass =
    message.mode === "message" ? "dynamic-island-message-first-panel" : "dynamic-island-surface-attention-panel";

  return (
    <article className={panelClass}>
      <DynamicIslandIdentity
        name={titleParts.before ? `${titleParts.before} ${agent.name}` : agent.name}
        status={titleParts.after}
        description={said || undefined}
        trailing={when ? <time dateTime={message.at}>{when}</time> : undefined}
      />

      {canReply && (
        <form className="dynamic-island-reply" onSubmit={send} data-island-motion-content="">
          <input
            className="dynamic-island-reply-input"
            value={text}
            maxLength={4000}
            placeholder={t("desktop.notch.replyTo", { agent: agent.name })}
            aria-label={t("desktop.notch.replyTo", { agent: agent.name })}
            disabled={sending === "sending" || sending === "sent"}
            onFocus={() => setInputFocused(true)}
            onBlur={() => setInputFocused(false)}
            onChange={(e) => {
              setText(e.target.value);
              if (sending === "failed") setSending("idle");
            }}
          />
          <Button
            type="submit"
            size="sm"
            variant="primary"
            className="dynamic-island-reply-send"
            icon={sending === "sent" ? "check" : "arrowUp"}
            iconOnly
            aria-label={t("desktop.notch.send")}
            loading={sending === "sending"}
            disabled={!text.trim() || sending === "sent"}
          />
        </form>
      )}
      {sending === "failed" && <p className="dynamic-island-surface-action-error">{t("desktop.notch.sendFailed")}</p>}
      {sending === "sent" && (
        <p className="dynamic-island-surface-note dynamic-island-surface-note--ok">{t("desktop.notch.sent")}</p>
      )}

      {message.mode === "message" ? (
        <footer className="dynamic-island-message-first-footer" data-island-motion-content="">
          <span className="dynamic-island-message-first-unread">
            {message.unread > 0 ? t("desktop.notch.unread", { count: message.unread }) : null}
          </span>
          <span className="dynamic-island-message-first-actions">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                onAct();
                onDone();
              }}
            >
              {t("desktop.notch.dismiss")}
            </Button>
            <Button size="sm" icon="message" onClick={open}>
              {t("desktop.notch.openChat")}
            </Button>
          </span>
        </footer>
      ) : (
        <div className="dynamic-island-surface-actions" data-island-motion-content="">
          {deciding === "failed" ? (
            <p className="dynamic-island-surface-action-error">{t("desktop.notch.decideFailed")}</p>
          ) : deciding === "approved" || deciding === "refused" ? (
            <p className="dynamic-island-surface-actions-meta dynamic-island-surface-note dynamic-island-surface-note--ok">
              {t(deciding === "approved" ? "desktop.notch.approved" : "desktop.notch.refused")}
            </p>
          ) : deciding === "skipped" ? (
            <p className="dynamic-island-surface-actions-meta dynamic-island-surface-note">
              {t("desktop.notch.seeInChat")}
            </p>
          ) : (
            message.unread > 1 && (
              <small className="dynamic-island-surface-actions-meta">
                {t("desktop.notch.unread", { count: message.unread })}
              </small>
            )
          )}
          {decidable && deciding !== "approved" && deciding !== "refused" && deciding !== "skipped" ? (
            <>
              <Button size="sm" variant="ghost" onClick={open}>
                {t("desktop.notch.openChat")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                loading={deciding === "refusing"}
                onClick={() => decide(false)}
              >
                {t("desktop.notch.refuse")}
              </Button>
              <Button
                size="sm"
                variant="primary"
                icon="check"
                disabled={busy}
                loading={deciding === "approving"}
                onClick={() => decide(true)}
              >
                {t("desktop.notch.approve")}
              </Button>
            </>
          ) : (
            <>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  onAct();
                  onDone();
                }}
              >
                {t("desktop.notch.dismiss")}
              </Button>
              <Button
                size="sm"
                variant={message.mode === "failed" ? undefined : "primary"}
                icon="message"
                onClick={open}
              >
                {t("desktop.notch.openChat")}
              </Button>
            </>
          )}
        </div>
      )}
    </article>
  );
}

function buildPresentation(
  homes: Home[],
  state: NotchState,
  message: IslandMessage | null,
  done: DoneWork | null,
  t: (key: string, opts?: Record<string, unknown>) => string,
): Presentation {
  const usingComputer = state.work.some((w) => w.use === "computer");

  if (state.kind === "needs" && state.help.length > 0) {
    const first = state.help[0];
    const home = first ? homes.find((h) => h.homeId === first.homeId) : undefined;
    const agent = first
      ? agentOf(home, { id: first.agentId, name: t("desktop.notch.someAgent") })
      : { id: "", name: t("desktop.notch.someAgent") };
    return {
      mode: "takeover",
      status: {
        faces: [agent],
        name: agent.name,
        badge: "takeover",
        label: t("desktop.notch.badge.takeover"),
      },
      message: null,
      done: null,
      state,
      usingComputer,
    };
  }

  if (message) {
    const home = homes.find((h) => h.status?.org?.id === message.orgId);
    const known = message.agent?.name ? message.agent : null;
    const agent = known
      ? { ...agentOf(home, known), ...(known.look ? { look: known.look } : {}) }
      : { id: "", name: t("desktop.notch.someAgent") };
    const badge = message.mode;
    return {
      mode: badge,
      status: {
        faces: [agent],
        name: agent.name,
        badge,
        label: t(`desktop.notch.badge.${badge}`),
      },
      message,
      done: null,
      state,
      usingComputer,
    };
  }

  if (state.work.length > 0) {
    const seen = new Map<string, AgentIdentity>();
    for (const w of state.work) {
      if (w.agent && !seen.has(w.agent.id)) {
        seen.set(
          w.agent.id,
          agentOf(
            homes.find((h) => h.homeId === w.homeId),
            w.agent,
          ),
        );
      }
    }
    const faces = [...seen.values()].slice(0, 3);
    const isPaused = state.kind === "paused";
    return {
      mode: isPaused ? "paused" : "working",
      status: {
        faces,
        name: faces.length === 1 ? (faces[0]?.name ?? null) : null,
        badge: isPaused ? "paused" : "working",
        label: isPaused ? t("desktop.status.paused") : t("desktop.notch.badge.working"),
      },
      message: null,
      done: null,
      state,
      usingComputer,
    };
  }

  if (done) {
    const home = homes.find((h) => h.homeId === done.work.homeId);
    const agent = agentOf(home, done.work.agent ?? { id: "", name: t("desktop.notch.someAgent") });
    return {
      mode: "done",
      status: {
        faces: [agent],
        name: agent.name,
        badge: "done",
        label: elapsedClock(done.ms),
      },
      message: null,
      done,
      state,
      usingComputer: false,
    };
  }

  return {
    mode: "idle",
    status: null,
    message: null,
    done: null,
    state,
    usingComputer: false,
  };
}

function computeSharedMotion(
  presentation: Presentation,
  compactWidth: number | undefined,
  notchHeight: number,
): DynamicIslandSharedMotion | undefined {
  if (presentation.mode === "idle" || presentation.mode === "paused" || compactWidth === undefined) return undefined;
  const maxForNotch = COMPACT.max;
  const dyOffset = Math.max(0, (notchHeight - 32) / 2);

  if (presentation.mode === "working") {
    return {
      leading: {
        x: WORKING_SHARED_LEADING.x - (maxForNotch - compactWidth) / 2,
        y: WORKING_SHARED_LEADING.y + dyOffset,
        scale: WORKING_SHARED_LEADING.scale,
      },
      trailing: {
        x: STATUS_SHARED_TRAILING.x + (maxForNotch - compactWidth) / 2,
        y: STATUS_SHARED_TRAILING.y + dyOffset,
        scale: STATUS_SHARED_TRAILING.scale,
      },
    };
  }

  return {
    leading: {
      x: QUESTION_SHARED_LEADING.x - (maxForNotch - compactWidth) / 2,
      y: QUESTION_SHARED_LEADING.y + dyOffset,
      scale: QUESTION_SHARED_LEADING.scale,
    },
    trailing: {
      x: STATUS_SHARED_TRAILING.x + (maxForNotch - compactWidth) / 2,
      y: STATUS_SHARED_TRAILING.y + dyOffset,
      scale: STATUS_SHARED_TRAILING.scale,
    },
  };
}

function isCriticalMessage(message: IslandMessage | null): boolean {
  return message !== null && (message.mode === "approval" || message.mode === "question" || message.mode === "failed");
}

function sameCompactLayout(a: Presentation, b: Presentation): boolean {
  if (a.mode !== b.mode) return false;
  if (a.status === b.status) return true;
  if (!a.status || !b.status) return false;
  return (
    a.status.badge === b.status.badge &&
    a.status.name === b.status.name &&
    a.status.label === b.status.label &&
    a.status.faces.length === b.status.faces.length
  );
}

function splitAgentTitle(template: string): { before: string; after: string } {
  const [before = "", after = ""] = template.split("\u0000");
  return { before: before.trim(), after: after.trim() };
}

function sameNotch(a: NotchInfo | null, b: NotchInfo | null): boolean {
  return a === b || (!!a && !!b && a.width === b.width && a.height === b.height);
}

function isTextField(target: EventTarget | null): target is HTMLInputElement | HTMLTextAreaElement {
  return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
}

let measurer: CanvasRenderingContext2D | null | undefined;
/** A line's width in the island's 13 px semibold, matching the lab's badge and name measurement. */
function textWidth(text: string): number {
  if (measurer === undefined) {
    measurer = typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d");
    if (measurer) measurer.font = `600 13px ${getComputedStyle(document.body).fontFamily || "system-ui"}`;
  }
  return measurer ? measurer.measureText(text).width : text.length * 7.5;
}

/** The closed island's width for a status (`compactStatusGeometry` in the lab) around this Mac's notch. */
export function statusWidth(
  notch: number,
  status: Pick<CompactStatus, "faces" | "name" | "label">,
  measure: (text: string) => number = textWidth,
): number {
  const lead = status.name
    ? COMPACT.avatar + COMPACT.gap + Math.min(COMPACT.nameMax, Math.ceil(measure(status.name)))
    : COMPACT.avatar + Math.max(0, status.faces.length - 1) * (COMPACT.avatar - COMPACT.overlap);
  const badge = Math.ceil(measure(status.label) + COMPACT.badgeChrome);
  const content = notch + 2 * Math.max(COMPACT.edge + lead, COMPACT.edge + badge);
  const shift = notch - COMPACT.notch;
  return Math.min(Math.max(content, COMPACT.min + shift), COMPACT.max + shift);
}
