import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { computedBlur, computedScale, mix, prefersReducedMotion, type Spring, springKeyframes } from "./spring-motion";

export type DynamicIslandViewState = "compact" | "expanded";
export type DynamicIslandHoverBehavior = "none" | "grow" | "expand";
export type DynamicIslandDisplayMode = "notch" | "island";
export type DynamicIslandStateChangeReason = "pointer" | "keyboard" | "hover" | "hover-exit" | "escape";

export interface DynamicIslandNotchSize {
  width: number;
  height: number;
}

export interface DynamicIslandHoverContentMotion {
  leadingScale: number;
  trailingScale: number;
  outwardTranslateX: number;
  translateY: number;
}

export interface DynamicIslandSharedElementMotion {
  x: number;
  y: number;
  scale: number;
}

export interface DynamicIslandSharedMotion {
  leading?: DynamicIslandSharedElementMotion | undefined;
  trailing?: DynamicIslandSharedElementMotion | undefined;
}

export interface DynamicIslandProps {
  label: string;
  expandLabel?: string | undefined;
  collapseLabel?: string | undefined;
  compactLeading?: ReactNode;
  compactTrailing?: ReactNode;
  compactWidth?: number | undefined;
  compactHeight?: number | undefined;
  expandedContent: ReactNode;
  state: DynamicIslandViewState;
  onStateChange: (state: DynamicIslandViewState, reason: DynamicIslandStateChangeReason) => void;
  hoverBehavior?: DynamicIslandHoverBehavior;
  preventHoverCollapse?: boolean | undefined;
  extendedHoverArea?: boolean | undefined;
  suppressInitialHover?: boolean | undefined;
  hoverContentMotion?: DynamicIslandHoverContentMotion;
  onHoverChange?: ((hovering: boolean) => void) | undefined;
  hoverResetKey?: number | undefined;
  pointerToggle?: boolean | undefined;
  onCompactClick?: (() => void) | undefined;
  sharedMotion?: DynamicIslandSharedMotion;
  compactContentFollowsResize?: boolean;
  displayMode?: DynamicIslandDisplayMode | undefined;
  /** An island in the menu bar: flat against the top of the screen, with the notch's shoulders. */
  inBar?: boolean | undefined;
  /** An island on a side of the screen: a narrow tab against that edge, which opens inwards. */
  edge?: "left" | "right" | undefined;
  notchSize?: DynamicIslandNotchSize | undefined;
  usingComputer?: boolean | undefined;
  ariaLive?: "off" | "polite" | "assertive" | undefined;
  className?: string;
}

const HOVER_EXPAND_DELAY = 300;
const HOVER_EXIT_DELAY = 100;
const HOVER_WIDTH_GROWTH = 32;
const DEFAULT_COMPACT_HEIGHT = 32;
const HOVER_HEIGHT_GROWTH = 8;
const CONTENT_EXIT_LEAD = 90;
const PANEL_EXIT_DURATION = CONTENT_EXIT_LEAD + 450;
const OPEN_SPRING: Spring = { response: 0.42, dampingFraction: 1 };
const CLOSE_SPRING: Spring = { response: 0.45, dampingFraction: 1 };
const HOVER_SPRING: Spring = { response: 0.5 / 1.2, dampingFraction: 0.7 };
const CONTENT_SPRING: Spring = { response: 0.34, dampingFraction: 0.88 };
const CONTENT_EXIT_DURATION = 280;
const CONTENT_EXIT_FADE_OFFSET = 0.45;
const CONTENT_BLUR = 4;
const COMPACT_RESIZE_SETTLE = 0.6;
const COMPACT_RESIZE_FULL_MOTION_DISTANCE = 120;
const COMPACT_RESIZE_LARGE_MOTION = 0.5;
const COMPACT_SETTLED_DURATION = 700;
const CONTENT_ENTER_DELAY = 90;
const CONTENT_BLUR_OPEN_DURATION = 460;
const CONTENT_BLUR_CLOSE_DURATION = 450;
const COMPACT_RETURN_DURATION = 450;
const REDUCED_CONTENT_FADE_DURATION = 150;
const DEFAULT_HOVER_CONTENT_MOTION: DynamicIslandHoverContentMotion = {
  leadingScale: 1.08,
  trailingScale: 1.08,
  outwardTranslateX: 10,
  translateY: 6,
};

export const DYNAMIC_ISLAND_COMPACT_EAR_TRACK_WIDTH = 38;

interface IslandSilhouetteGeometry {
  topRadius: number;
  bottomRadius: number;
  capsuleRadius?: number | undefined;
}

interface SharedElementTransform {
  x: number;
  y: number;
  scale: number;
}

/**
 * The lab's Dynamic Island shell in React: spring-interpolated ResizeObserver morphing across notch/island silhouettes,
 * leading/trailing hover motion, shared spatial flight between compact wings and expanded content, and blur-and-scale
 * panel transitions.
 */
export function DynamicIsland({
  label,
  expandLabel,
  collapseLabel,
  compactLeading,
  compactTrailing,
  compactWidth,
  compactHeight,
  expandedContent,
  state,
  onStateChange,
  hoverBehavior = "none",
  preventHoverCollapse,
  extendedHoverArea,
  suppressInitialHover,
  hoverContentMotion = DEFAULT_HOVER_CONTENT_MOTION,
  onHoverChange,
  hoverResetKey,
  pointerToggle = true,
  onCompactClick,
  sharedMotion,
  compactContentFollowsResize = true,
  displayMode = "notch",
  inBar = false,
  edge,
  notchSize,
  usingComputer,
  ariaLive,
  className,
}: DynamicIslandProps) {
  const panelId = `dynamic-island-${useId()}`;
  const shellRef = useRef<HTMLDivElement>(null);
  const sizeTargetRef = useRef<HTMLDivElement>(null);
  const silhouetteRootRef = useRef<HTMLSpanElement>(null);
  const silhouetteBodyRef = useRef<HTMLSpanElement>(null);
  const leadingShoulderRef = useRef<SVGSVGElement>(null);
  const trailingShoulderRef = useRef<SVGSVGElement>(null);
  const leadingContentRef = useRef<HTMLSpanElement>(null);
  const trailingContentRef = useRef<HTMLSpanElement>(null);
  const hoverLeadingContentRef = useRef<HTMLSpanElement>(null);
  const hoverTrailingContentRef = useRef<HTMLSpanElement>(null);
  const panelContentRef = useRef<HTMLDivElement>(null);
  const toggleButtonRef = useRef<HTMLButtonElement>(null);
  const notchSafeZoneRef = useRef<HTMLSpanElement>(null);

  const hoverExpandTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hoverExitTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const panelExitTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const layoutCloseTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pointerInsideRef = useRef(false);
  const initialHoverReadyRef = useRef(!suppressInitialHover);
  const hoverOpenedStateRef = useRef<Exclude<DynamicIslandViewState, "compact"> | null>(null);
  const suppressHoverExpandRef = useRef(false);
  const prevStateForHoverRef = useRef<DynamicIslandViewState>(state);

  const [isHovering, setIsHoveringState] = useState(false);
  const [layoutState, setLayoutState] = useState<DynamicIslandViewState>(state);
  const [renderedPanelState, setRenderedPanelState] = useState<Exclude<DynamicIslandViewState, "compact"> | null>(
    state === "compact" ? null : state,
  );

  const onHoverChangeRef = useRef(onHoverChange);
  onHoverChangeRef.current = onHoverChange;
  const onStateChangeRef = useRef(onStateChange);
  onStateChangeRef.current = onStateChange;
  const stateRef = useRef(state);
  stateRef.current = state;
  const isHoveringRef = useRef(isHovering);
  isHoveringRef.current = isHovering;
  const preventHoverCollapseRef = useRef(Boolean(preventHoverCollapse));
  preventHoverCollapseRef.current = Boolean(preventHoverCollapse);

  const setIsHovering = useCallback((hovering: boolean) => {
    isHoveringRef.current = hovering;
    setIsHoveringState(hovering);
    onHoverChangeRef.current?.(hovering);
  }, []);

  const requestStateChange = useCallback((next: DynamicIslandViewState, reason: DynamicIslandStateChangeReason) => {
    if (next === stateRef.current) return;
    onStateChangeRef.current(next, reason);
  }, []);

  const clearHoverTimers = useCallback(() => {
    if (hoverExpandTimerRef.current !== undefined) clearTimeout(hoverExpandTimerRef.current);
    if (hoverExitTimerRef.current !== undefined) clearTimeout(hoverExitTimerRef.current);
    hoverExpandTimerRef.current = undefined;
    hoverExitTimerRef.current = undefined;
  }, []);

  const toggle = useCallback(
    (reason: "pointer" | "keyboard") => {
      clearHoverTimers();
      hoverOpenedStateRef.current = null;
      if (stateRef.current === "compact") suppressHoverExpandRef.current = false;
      requestStateChange(stateRef.current === "expanded" ? "compact" : "expanded", reason);
    },
    [clearHoverTimers, requestStateChange],
  );

  const beginHover = useCallback(() => {
    if (!initialHoverReadyRef.current) return;
    if (pointerInsideRef.current) return;
    pointerInsideRef.current = true;
    setIsHovering(true);
    if (hoverExitTimerRef.current !== undefined) clearTimeout(hoverExitTimerRef.current);
    hoverExitTimerRef.current = undefined;
    if (hoverBehavior !== "expand" || stateRef.current === "expanded" || suppressHoverExpandRef.current) return;
    if (hoverExpandTimerRef.current !== undefined) clearTimeout(hoverExpandTimerRef.current);
    hoverExpandTimerRef.current = setTimeout(() => {
      hoverExpandTimerRef.current = undefined;
      if (!isHoveringRef.current || stateRef.current === "expanded" || suppressHoverExpandRef.current) return;
      hoverOpenedStateRef.current = "expanded";
      requestStateChange("expanded", "hover");
    }, HOVER_EXPAND_DELAY);
  }, [hoverBehavior, requestStateChange, setIsHovering]);

  const endHover = useCallback(() => {
    if (!initialHoverReadyRef.current) {
      initialHoverReadyRef.current = true;
      return;
    }
    suppressHoverExpandRef.current = false;
    if (!pointerInsideRef.current) return;
    pointerInsideRef.current = false;
    if (hoverExpandTimerRef.current !== undefined) clearTimeout(hoverExpandTimerRef.current);
    hoverExpandTimerRef.current = undefined;
    const openedState = hoverOpenedStateRef.current;

    if (hoverExitTimerRef.current !== undefined) clearTimeout(hoverExitTimerRef.current);
    hoverExitTimerRef.current = setTimeout(() => {
      hoverExitTimerRef.current = undefined;
      if (pointerInsideRef.current) return;
      setIsHovering(false);
      if (
        !openedState ||
        hoverOpenedStateRef.current !== openedState ||
        hoverBehavior !== "expand" ||
        preventHoverCollapseRef.current ||
        stateRef.current !== openedState
      ) {
        return;
      }
      hoverOpenedStateRef.current = null;
      requestStateChange("compact", "hover-exit");
    }, HOVER_EXIT_DELAY);
  }, [hoverBehavior, requestStateChange, setIsHovering]);

  const handlePointerEnter = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.pointerType && event.pointerType !== "mouse") return;
      beginHover();
    },
    [beginHover],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.pointerType && event.pointerType !== "mouse") return;
      if (initialHoverReadyRef.current) return;
      initialHoverReadyRef.current = true;
      beginHover();
    },
    [beginHover],
  );

  const handlePointerLeave = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.pointerType && event.pointerType !== "mouse") return;
      endHover();
    },
    [endHover],
  );

  // Prevent immediate hover re-expansion after manual/action collapse while the pointer remains over the notch.
  useLayoutEffect(() => {
    if (prevStateForHoverRef.current === "expanded" && state === "compact" && pointerInsideRef.current) {
      if (hoverExpandTimerRef.current !== undefined) {
        clearTimeout(hoverExpandTimerRef.current);
        hoverExpandTimerRef.current = undefined;
      }
      suppressHoverExpandRef.current = true;
    }
    prevStateForHoverRef.current = state;
  }, [state]);

  // Stage closing so panel content can exit for 90ms before the island shell shrinks back.
  useLayoutEffect(() => {
    if (hoverOpenedStateRef.current && state !== hoverOpenedStateRef.current) {
      hoverOpenedStateRef.current = null;
    }
    if (layoutCloseTimerRef.current !== undefined) clearTimeout(layoutCloseTimerRef.current);
    layoutCloseTimerRef.current = undefined;
    if (state !== "compact") {
      setLayoutState(state);
      return;
    }
    if (layoutState === "expanded" && renderedPanelState === "expanded") {
      layoutCloseTimerRef.current = setTimeout(() => {
        layoutCloseTimerRef.current = undefined;
        if (stateRef.current === "compact") setLayoutState("compact");
      }, CONTENT_EXIT_LEAD);
      return;
    }
    setLayoutState("compact");
  }, [state, layoutState, renderedPanelState]);

  useLayoutEffect(() => {
    if (panelExitTimerRef.current !== undefined) clearTimeout(panelExitTimerRef.current);
    panelExitTimerRef.current = undefined;
    if (state !== "compact") {
      setRenderedPanelState(state);
      return;
    }
    if (!renderedPanelState) return;
    panelExitTimerRef.current = setTimeout(() => {
      panelExitTimerRef.current = undefined;
      setRenderedPanelState(null);
    }, PANEL_EXIT_DURATION);
  }, [state, renderedPanelState]);

  // Smooth spring size & silhouette morphing.
  const heightScale = compactHeightScale({ compactHeight, notchSize });
  const targetSilhouette = islandSilhouetteTarget(state, displayMode, inBar, edge !== undefined, heightScale);
  const sharedLeadingEnabled = Boolean(sharedMotion?.leading);
  const targetSharedLeading = sharedLeadingTarget(
    state,
    sharedMotion?.leading?.x ?? 27,
    sharedMotion?.leading?.y ?? 54,
    sharedMotion?.leading?.scale ?? 2.4,
  );
  const sharedTrailingEnabled = Boolean(sharedMotion?.trailing);
  const targetSharedTrailing = sharedLeadingTarget(
    state,
    sharedMotion?.trailing?.x ?? 0,
    sharedMotion?.trailing?.y ?? 0,
    sharedMotion?.trailing?.scale ?? 1,
  );

  const targetSilhouetteRef = useRef(targetSilhouette);
  targetSilhouetteRef.current = targetSilhouette;
  const sharedLeadingEnabledRef = useRef(sharedLeadingEnabled);
  sharedLeadingEnabledRef.current = sharedLeadingEnabled;
  const targetSharedLeadingRef = useRef(targetSharedLeading);
  targetSharedLeadingRef.current = targetSharedLeading;
  const sharedTrailingEnabledRef = useRef(sharedTrailingEnabled);
  sharedTrailingEnabledRef.current = sharedTrailingEnabled;
  const targetSharedTrailingRef = useRef(targetSharedTrailing);
  targetSharedTrailingRef.current = targetSharedTrailing;
  const compactContentEnabledRef = useRef(compactContentFollowsResize);
  compactContentEnabledRef.current = compactContentFollowsResize;

  const resizeAnimationsRef = useRef<Animation[]>([]);
  const previousSizeRef = useRef<{ width: number; height: number } | undefined>(undefined);
  const previousSilhouetteRef = useRef<IslandSilhouetteGeometry | undefined>(undefined);
  const previousSharedLeadingRef = useRef<SharedElementTransform | undefined>(undefined);
  const previousSharedTrailingRef = useRef<SharedElementTransform | undefined>(undefined);
  const previousCompactContentSizesRef = useRef(new Map<HTMLElement, { width: number; height: number } | undefined>());
  const compactContentAnimatingRef = useRef(false);
  const compactResizeSettleTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const compactSettledTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const clearCompactSettled = useCallback(() => {
    if (compactSettledTimerRef.current !== undefined) clearTimeout(compactSettledTimerRef.current);
    compactSettledTimerRef.current = undefined;
    shellRef.current?.removeAttribute("data-compact-settled");
  }, []);

  const settleCompactResize = useCallback(() => {
    if (compactResizeSettleTimerRef.current !== undefined) clearTimeout(compactResizeSettleTimerRef.current);
    compactResizeSettleTimerRef.current = undefined;
    const container = shellRef.current;
    const landedLargeMove = container?.dataset.compactMotion === "large";
    container?.removeAttribute("data-compact-resize");
    container?.style.removeProperty("--dynamic-island-compact-motion");
    container?.removeAttribute("data-compact-motion");
    if (!container || !landedLargeMove) return;
    clearCompactSettled();
    container.dataset.compactSettled = "true";
    compactSettledTimerRef.current = setTimeout(clearCompactSettled, COMPACT_SETTLED_DURATION);
  }, [clearCompactSettled]);

  const finishResizeAnimation = useCallback(
    (current?: Animation[]) => {
      if (current && resizeAnimationsRef.current !== current) return;
      resizeAnimationsRef.current = [];
      compactContentAnimatingRef.current = false;
      shellRef.current?.removeAttribute("data-resizing");
      settleCompactResize();
    },
    [settleCompactResize],
  );

  const runResizeStep = useCallback(() => {
    const container = shellRef.current;
    const content = sizeTargetRef.current;
    if (!container || !content) return;
    const nextSize = layoutSize(content);
    const previous = previousSizeRef.current;
    const silhouette = {
      root: silhouetteRootRef.current ?? undefined,
      body: silhouetteBodyRef.current ?? undefined,
      leadingShoulder: leadingShoulderRef.current ?? undefined,
      trailingShoulder: trailingShoulderRef.current ?? undefined,
    };
    const nextGeometry = targetSilhouetteRef.current;
    const previousGeometry = previousSilhouetteRef.current;
    const sharedLeading = sharedLeadingEnabledRef.current ? (leadingContentRef.current ?? undefined) : undefined;
    const sharedTrailing = sharedTrailingEnabledRef.current ? (trailingContentRef.current ?? undefined) : undefined;
    const nextLeadingTransform = targetSharedLeadingRef.current;
    const nextTrailingTransform = targetSharedTrailingRef.current;
    const previousLeadingTransform = previousSharedLeadingRef.current;
    const previousTrailingTransform = previousSharedTrailingRef.current;

    previousSizeRef.current = nextSize;
    previousSilhouetteRef.current = nextGeometry;
    previousSharedLeadingRef.current = nextLeadingTransform;
    previousSharedTrailingRef.current = nextTrailingTransform;

    const compactContent = [toggleButtonRef.current, notchSafeZoneRef.current].filter(
      (element): element is HTMLElement => element !== null,
    );

    if (!previous) {
      for (const element of compactContent)
        previousCompactContentSizesRef.current.set(element, readElementSize(element));
      writeContainerSize(container, nextSize);
      writeSilhouetteGeometry(silhouette, nextGeometry);
      if (sharedLeading) writeSharedTransform(sharedLeading, nextLeadingTransform);
      if (sharedTrailing) writeSharedTransform(sharedTrailing, nextTrailingTransform);
      return;
    }

    if (
      sizesMatch(previous, nextSize) &&
      silhouetteGeometryMatches(previousGeometry, nextGeometry) &&
      (!sharedLeading ||
        !previousLeadingTransform ||
        transformsMatch(previousLeadingTransform, nextLeadingTransform)) &&
      (!sharedTrailing ||
        !previousTrailingTransform ||
        transformsMatch(previousTrailingTransform, nextTrailingTransform))
    ) {
      return;
    }

    const activeCount = resizeAnimationsRef.current.length;
    let start = previous;
    if (activeCount > 0) {
      const computed = getComputedStyle(container);
      const animatedWidth = Number.parseFloat(computed.width);
      const animatedHeight = Number.parseFloat(computed.height);
      if (Number.isFinite(animatedWidth) && Number.isFinite(animatedHeight)) {
        start = { width: animatedWidth, height: animatedHeight };
      }
    }
    const startGeometry =
      activeCount > 0
        ? readCurrentSilhouette(silhouette.root, silhouette.body, previousGeometry ?? nextGeometry)
        : (previousGeometry ?? nextGeometry);
    const startLeadingTransform =
      activeCount > 0
        ? readCurrentTransform(sharedLeading, previousLeadingTransform ?? nextLeadingTransform)
        : (previousLeadingTransform ?? nextLeadingTransform);
    const startTrailingTransform =
      activeCount > 0
        ? readCurrentTransform(sharedTrailing, previousTrailingTransform ?? nextTrailingTransform)
        : (previousTrailingTransform ?? nextTrailingTransform);

    const compactAnimating = compactContentAnimatingRef.current;
    const compactContentStarts = new Map(
      compactContent.map((element) => [
        element,
        compactAnimating ? readElementSize(element) : previousCompactContentSizesRef.current.get(element),
      ]),
    );
    // When compact content itself is not being animated, read target sizes in the same read phase before cancel().
    let compactContentTargets = compactAnimating
      ? null
      : new Map(compactContent.map((element) => [element, readElementSize(element)]));

    for (const active of resizeAnimationsRef.current) active.cancel();
    compactContentAnimatingRef.current = false;
    compactContentTargets ??= new Map(compactContent.map((element) => [element, readElementSize(element)]));
    for (const [element, size] of compactContentTargets) previousCompactContentSizesRef.current.set(element, size);
    writeContainerSize(container, nextSize);
    writeSilhouetteGeometry(silhouette, nextGeometry);
    if (sharedLeading) writeSharedTransform(sharedLeading, nextLeadingTransform);
    if (sharedTrailing) writeSharedTransform(sharedTrailing, nextTrailingTransform);

    if (prefersReducedMotion() || typeof container.animate !== "function") {
      finishResizeAnimation();
      return;
    }
    container.setAttribute("data-resizing", "true");
    const opening =
      nextSize.width > start.width ||
      nextSize.height > start.height ||
      (nextGeometry.capsuleRadius ?? 0) > (startGeometry.capsuleRadius ?? 0);
    const spring = resizeSpring(container, start, nextSize, opening);
    const animationOptions: KeyframeAnimationOptions = {
      duration: spring.response * 1_000,
      easing: "linear",
    };
    const current = [container.animate(resizeKeyframes(start, nextSize, spring), animationOptions)];
    if (
      silhouette.body &&
      typeof silhouette.body.animate === "function" &&
      silhouette.leadingShoulder &&
      typeof silhouette.leadingShoulder.animate === "function" &&
      silhouette.trailingShoulder &&
      typeof silhouette.trailingShoulder.animate === "function"
    ) {
      current.push(
        silhouette.body.animate(silhouetteBodyKeyframes(startGeometry, nextGeometry, spring), animationOptions),
        silhouette.leadingShoulder.animate(shoulderKeyframes(startGeometry, nextGeometry, spring), animationOptions),
        silhouette.trailingShoulder.animate(shoulderKeyframes(startGeometry, nextGeometry, spring), animationOptions),
      );
    }
    if (
      silhouette.root &&
      typeof silhouette.root.animate === "function" &&
      startGeometry.capsuleRadius !== undefined &&
      nextGeometry.capsuleRadius !== undefined
    ) {
      current.push(
        silhouette.root.animate(capsuleRadiusKeyframes(startGeometry, nextGeometry, spring), animationOptions),
      );
    }
    if (sharedLeading && typeof sharedLeading.animate === "function") {
      current.push(
        sharedLeading.animate(
          sharedElementKeyframes(startLeadingTransform, nextLeadingTransform, spring),
          animationOptions,
        ),
      );
    }
    if (sharedTrailing && typeof sharedTrailing.animate === "function") {
      current.push(
        sharedTrailing.animate(
          sharedElementKeyframes(startTrailingTransform, nextTrailingTransform, spring),
          animationOptions,
        ),
      );
    }
    for (const element of compactContentEnabledRef.current ? compactContent : []) {
      const elementStart = compactContentStarts.get(element);
      const elementTarget = compactContentTargets.get(element);
      if (
        !elementStart ||
        !elementTarget ||
        sizesMatch(elementStart, elementTarget) ||
        typeof element.animate !== "function"
      ) {
        continue;
      }
      current.push(element.animate(resizeKeyframes(elementStart, elementTarget, spring), animationOptions));
      compactContentAnimatingRef.current = true;
    }
    if (compactContentAnimatingRef.current) {
      const row = compactContent[0] && compactContentTargets.get(compactContent[0]);
      const rowStart = compactContent[0] && compactContentStarts.get(compactContent[0]);
      clearCompactSettled();
      container.dataset.compactResize = row && rowStart && row.width < rowStart.width ? "shrink" : "grow";
      const travel = row && rowStart ? Math.abs(row.width - rowStart.width) : COMPACT_RESIZE_FULL_MOTION_DISTANCE;
      const motion = Math.min(1, travel / COMPACT_RESIZE_FULL_MOTION_DISTANCE);
      container.style.setProperty("--dynamic-island-compact-motion", motion.toFixed(3));
      if (motion >= COMPACT_RESIZE_LARGE_MOTION) container.dataset.compactMotion = "large";
      if (compactResizeSettleTimerRef.current !== undefined) clearTimeout(compactResizeSettleTimerRef.current);
      compactResizeSettleTimerRef.current = setTimeout(
        settleCompactResize,
        spring.response * 1_000 * COMPACT_RESIZE_SETTLE,
      );
    } else {
      settleCompactResize();
    }
    resizeAnimationsRef.current = current;
    void Promise.all(
      current.map((active) => (active.finished ? active.finished.catch(() => undefined) : Promise.resolve(undefined))),
    ).then(() => {
      if (resizeAnimationsRef.current !== current) return;
      for (const active of current) active.cancel();
      finishResizeAnimation(current);
    });
  }, [clearCompactSettled, finishResizeAnimation, settleCompactResize]);

  useLayoutEffect(() => {
    if (!sharedLeadingEnabled) leadingContentRef.current?.style.removeProperty("transform");
    if (!sharedTrailingEnabled) trailingContentRef.current?.style.removeProperty("transform");
  }, [sharedLeadingEnabled, sharedTrailingEnabled]);

  useEffect(() => {
    const content = sizeTargetRef.current;
    if (!content) return;
    if (typeof ResizeObserver === "undefined") {
      runResizeStep();
      return;
    }
    const observer = new ResizeObserver(() => runResizeStep());
    observer.observe(content);
    return () => observer.disconnect();
  }, [runResizeStep]);

  // Compact hover content motion (leading swells 1.22x / trailing 1.08x outward +4px down).
  const hoverLeadingAnimRef = useRef<Animation | undefined>(undefined);
  const hoverTrailingAnimRef = useRef<Animation | undefined>(undefined);
  const hoverMotionActive = isHovering && state !== "expanded" && hoverBehavior !== "none";
  useLayoutEffect(() => {
    const leading = hoverLeadingContentRef.current;
    const trailing = hoverTrailingContentRef.current;
    if (!leading || !trailing) return;
    const leadingTarget = hoverMotionActive
      ? {
          x: -hoverContentMotion.outwardTranslateX,
          y: hoverContentMotion.translateY,
          scale: hoverContentMotion.leadingScale,
        }
      : { x: 0, y: 0, scale: 1 };
    const trailingTarget = hoverMotionActive
      ? {
          x: hoverContentMotion.outwardTranslateX,
          y: hoverContentMotion.translateY,
          scale: hoverContentMotion.trailingScale,
        }
      : { x: 0, y: 0, scale: 1 };
    const spring = state === "expanded" ? OPEN_SPRING : HOVER_SPRING;
    const leadingStart = readCurrentTransform(leading, { x: 0, y: 0, scale: 1 });
    const trailingStart = readCurrentTransform(trailing, { x: 0, y: 0, scale: 1 });
    hoverLeadingAnimRef.current?.cancel();
    hoverTrailingAnimRef.current?.cancel();
    hoverLeadingAnimRef.current = animateHoverContent(leading, leadingStart, leadingTarget, spring);
    hoverTrailingAnimRef.current = animateHoverContent(trailing, trailingStart, trailingTarget, spring);
  }, [
    hoverMotionActive,
    hoverContentMotion.leadingScale,
    hoverContentMotion.trailingScale,
    hoverContentMotion.outwardTranslateX,
    hoverContentMotion.translateY,
    state,
  ]);

  // Panel spring entrance / exit + bidirectional compact<->expanded blur choreography.
  const contentAnimationsRef = useRef<Animation[]>([]);
  const knownContentRef = useRef<HTMLDivElement | null>(null);
  const previousPhaseRef = useRef("");
  useLayoutEffect(() => {
    const entering = state !== "compact";
    const phase = `${state}:${renderedPanelState ?? "none"}`;
    if (phase === previousPhaseRef.current) return;
    previousPhaseRef.current = phase;
    const content = panelContentRef.current;
    if (!content) return;

    const isNewContent = knownContentRef.current !== content;
    const animate = typeof content.animate === "function" ? content.animate.bind(content) : undefined;
    if (!animate) {
      knownContentRef.current = content;
      for (const active of contentAnimationsRef.current) active.cancel();
      contentAnimationsRef.current = [];
      return;
    }

    const reducedMotion = prefersReducedMotion();
    const style = isNewContent && entering ? null : getComputedStyle(content);
    const startOpacity = style ? Number.parseFloat(style.opacity) : 0;
    const startScale = style ? computedScale(style.transform) : 0.965;
    const expandedTargets = islandMotionTargets(content);
    const compactTargets = islandMotionTargets(shellRef.current?.querySelector(".dynamic-island-toggle") ?? undefined);
    const currentBlurs = reducedMotion
      ? undefined
      : captureIslandBlurs(entering ? compactTargets : [...expandedTargets, ...compactTargets]);
    knownContentRef.current = content;
    for (const active of contentAnimationsRef.current) active.cancel();
    contentAnimationsRef.current = [];

    const current: Animation[] = [];
    if (reducedMotion) {
      for (const target of [...expandedTargets, ...compactTargets]) target.style.removeProperty("filter");
      current.push(
        animate(
          [
            { opacity: startOpacity, transform: "none" },
            { opacity: entering ? 1 : 0, transform: "none" },
          ],
          {
            duration: REDUCED_CONTENT_FADE_DURATION,
            delay: entering && isNewContent ? CONTENT_ENTER_DELAY : 0,
            easing: "linear",
            fill: "both",
          },
        ),
      );
    } else {
      current.push(
        entering
          ? animate(springContentEntranceKeyframes(startOpacity, startScale), {
              duration: CONTENT_SPRING.response * 1_000,
              delay: isNewContent ? CONTENT_ENTER_DELAY : 0,
              easing: "linear",
              fill: "both",
            })
          : animate(
              [
                { opacity: startOpacity, transform: `translateY(0px) scale(${startScale})`, offset: 0 },
                { opacity: 0, transform: "translateY(-6px) scale(0.94)", offset: CONTENT_EXIT_FADE_OFFSET },
                { opacity: 0, transform: "translateY(-12px) scale(0.86)", offset: 1 },
              ],
              {
                duration: CONTENT_EXIT_DURATION,
                easing: "ease-in-out",
                fill: "both",
              },
            ),
      );
      if (entering) {
        current.push(
          ...animateIslandBlur(expandedTargets, 0, {
            duration: CONTENT_BLUR_OPEN_DURATION,
            delay: isNewContent ? CONTENT_ENTER_DELAY : 0,
            initialBlur: CONTENT_BLUR,
          }),
          ...animateIslandBlur(compactTargets, CONTENT_BLUR, {
            duration: CONTENT_BLUR_OPEN_DURATION,
            initialBlurs: currentBlurs,
          }),
        );
      } else {
        current.push(
          ...animateIslandBlur(expandedTargets, CONTENT_BLUR, {
            duration: CONTENT_BLUR_CLOSE_DURATION,
            initialBlurs: currentBlurs,
          }),
          ...animateIslandBlur(compactTargets, 0, {
            duration: COMPACT_RETURN_DURATION,
            delay: CONTENT_EXIT_LEAD,
            initialBlurs: currentBlurs,
          }),
        );
      }
    }
    contentAnimationsRef.current = current;
    void Promise.all(
      current.map((active) => (active.finished ? active.finished.catch(() => undefined) : Promise.resolve(undefined))),
    ).then(() => {
      if (contentAnimationsRef.current !== current) return;
      for (const target of expandedTargets) {
        if (entering) target.style.removeProperty("filter");
        else target.style.filter = `blur(${CONTENT_BLUR}px)`;
      }
      for (const target of compactTargets) {
        if (entering && !reducedMotion) target.style.filter = `blur(${CONTENT_BLUR}px)`;
        else target.style.removeProperty("filter");
      }
      contentAnimationsRef.current = [];
      for (const active of current) active.cancel();
    });
  }, [state, renderedPanelState]);

  const resetHover = useCallback(() => {
    clearHoverTimers();
    pointerInsideRef.current = false;
    hoverOpenedStateRef.current = null;
    suppressHoverExpandRef.current = false;
    setIsHovering(false);
  }, [clearHoverTimers, setIsHovering]);

  const prevHoverResetKeyRef = useRef(hoverResetKey);
  useEffect(() => {
    if (prevHoverResetKeyRef.current === hoverResetKey) return;
    prevHoverResetKeyRef.current = hoverResetKey;
    resetHover();
  }, [hoverResetKey, resetHover]);

  useEffect(() => {
    window.addEventListener("blur", resetHover);
    return () => {
      window.removeEventListener("blur", resetHover);
      clearHoverTimers();
      if (panelExitTimerRef.current !== undefined) clearTimeout(panelExitTimerRef.current);
      if (layoutCloseTimerRef.current !== undefined) clearTimeout(layoutCloseTimerRef.current);
      if (compactResizeSettleTimerRef.current !== undefined) clearTimeout(compactResizeSettleTimerRef.current);
      if (compactSettledTimerRef.current !== undefined) clearTimeout(compactSettledTimerRef.current);
      for (const active of resizeAnimationsRef.current) active.cancel();
      for (const active of contentAnimationsRef.current) active.cancel();
      hoverLeadingAnimRef.current?.cancel();
      hoverTrailingAnimRef.current?.cancel();
    };
  }, [clearHoverTimers, resetHover]);

  const isExpanded = state === "expanded";
  const resolvedCompactWidth =
    compactWidth ??
    (displayMode !== "island" && notchSize !== undefined
      ? notchSize.width + DYNAMIC_ISLAND_COMPACT_EAR_TRACK_WIDTH * 2
      : undefined);
  const resolvedCompactHeight = compactHeight ?? notchSize?.height;
  const style = {
    ...(resolvedCompactWidth === undefined ? {} : { "--dynamic-island-compact-width": `${resolvedCompactWidth}px` }),
    ...(notchSize === undefined ? {} : { "--dynamic-island-notch-width": `${notchSize.width}px` }),
    ...(resolvedCompactHeight === undefined ? {} : { "--dynamic-island-notch-height": `${resolvedCompactHeight}px` }),
  } as CSSProperties;

  const sectionClasses = [
    "dynamic-island",
    className,
    displayMode === "island" ? "dynamic-island-external" : undefined,
    displayMode === "island" && inBar ? "dynamic-island-in-bar" : undefined,
    displayMode === "island" && edge ? `dynamic-island-edge dynamic-island-edge-${edge}` : undefined,
  ]
    .filter(Boolean)
    .join(" ");

  const panelPhase = state === "compact" ? (layoutState === "compact" ? "leaving" : "exiting") : "entering";

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || state === "compact") return;
    event.preventDefault();
    event.stopPropagation();
    clearHoverTimers();
    hoverOpenedStateRef.current = null;
    requestStateChange("compact", "escape");
  };

  return (
    <section
      className={sectionClasses}
      style={style}
      data-slot="dynamic-island"
      data-state={state}
      data-layout-state={layoutState}
      data-hovered={isHovering ? "true" : undefined}
      data-shared-leading={sharedMotion?.leading ? "true" : undefined}
      data-pointer-toggle={pointerToggle === false ? "false" : undefined}
      data-compact-clickable={onCompactClick ? "true" : undefined}
      data-use={usingComputer ? "computer" : undefined}
      aria-label={label}
      aria-live={ariaLive}
      onPointerEnter={handlePointerEnter}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      onMouseEnter={beginHover}
      onMouseLeave={endHover}
      onKeyDown={handleKeyDown}
    >
      {extendedHoverArea && <span className="dynamic-island-hover-zone" aria-hidden="true" />}
      <div ref={shellRef} className="dynamic-island-shell" data-state={state}>
        <span ref={silhouetteRootRef} className="dynamic-island-silhouette" aria-hidden="true">
          <span ref={silhouetteBodyRef} className="dynamic-island-silhouette-body" />
          <svg
            ref={leadingShoulderRef}
            className="dynamic-island-shoulder dynamic-island-shoulder-leading"
            viewBox="0 0 1 1"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <path d="M 0 0 Q 1 0 1 1 L 1 0 Z" />
          </svg>
          <svg
            ref={trailingShoulderRef}
            className="dynamic-island-shoulder dynamic-island-shoulder-trailing"
            viewBox="0 0 1 1"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <path d="M 1 0 Q 0 0 0 1 L 0 0 Z" />
          </svg>
        </span>
        <div ref={sizeTargetRef} className="dynamic-island-size-target">
          <button
            ref={toggleButtonRef}
            className="dynamic-island-toggle"
            type="button"
            aria-controls={panelId}
            aria-expanded={isExpanded ? "true" : "false"}
            aria-label={isExpanded ? (collapseLabel ?? label) : (expandLabel ?? label)}
            onClick={(event) => {
              if (stateRef.current === "compact" && onCompactClick) {
                resetHover();
                onCompactClick();
                return;
              }
              if (event.detail > 0 && pointerToggle === false) return;
              toggle(event.detail === 0 ? "keyboard" : "pointer");
            }}
          >
            <span className="dynamic-island-ear dynamic-island-ear-leading" aria-hidden="true">
              <span ref={leadingContentRef} className="dynamic-island-ear-content">
                <span
                  ref={hoverLeadingContentRef}
                  className="dynamic-island-hover-content dynamic-island-hover-leading"
                >
                  {compactLeading}
                </span>
              </span>
            </span>
            <span ref={notchSafeZoneRef} className="dynamic-island-notch-safe-zone" aria-hidden="true" />
            <span className="dynamic-island-ear dynamic-island-ear-trailing" aria-hidden="true">
              <span ref={trailingContentRef} className="dynamic-island-ear-content dynamic-island-trailing-content">
                <span className="dynamic-island-trailing-compact">
                  <span
                    ref={hoverTrailingContentRef}
                    className="dynamic-island-hover-content dynamic-island-hover-trailing"
                  >
                    {compactTrailing}
                  </span>
                </span>
              </span>
            </span>
          </button>

          {renderedPanelState !== null && (
            <div
              id={panelId}
              className="dynamic-island-panel"
              data-slot="dynamic-island-panel"
              data-phase={panelPhase}
              aria-hidden={state === "compact" ? "true" : undefined}
              inert={state === "compact" ? true : undefined}
            >
              <div ref={panelContentRef} className="dynamic-island-content">
                {expandedContent}
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function compactHeightScale(props: {
  compactHeight?: number | undefined;
  notchSize?: DynamicIslandNotchSize | undefined;
}) {
  const base = props.notchSize?.height ?? DEFAULT_COMPACT_HEIGHT;
  return (props.compactHeight ?? base) / base;
}

function islandSilhouetteTarget(
  state: DynamicIslandViewState,
  displayMode: DynamicIslandDisplayMode,
  inBar: boolean,
  onEdge: boolean,
  compactScale: number,
): IslandSilhouetteGeometry {
  if (displayMode === "island" && inBar) {
    return state === "expanded" ? { topRadius: 19, bottomRadius: 24 } : { topRadius: 6, bottomRadius: 10 };
  }
  if (displayMode === "island") {
    if (state === "expanded") return { topRadius: 0, bottomRadius: 0, capsuleRadius: 24 };
    if (onEdge) return { topRadius: 0, bottomRadius: 0, capsuleRadius: 14 };
    return { topRadius: 0, bottomRadius: 0, capsuleRadius: 16 * compactScale };
  }
  if (state === "expanded") return { topRadius: 19, bottomRadius: 24 };
  const cornerScale = compactScale < 1 ? compactScale * compactScale : compactScale;
  return { topRadius: 6, bottomRadius: 14 * cornerScale };
}

function sharedLeadingTarget(
  state: DynamicIslandViewState,
  expandedX: number,
  expandedY: number,
  expandedScale: number,
): SharedElementTransform {
  if (state === "expanded") return { x: expandedX, y: expandedY, scale: expandedScale };
  return { x: 0, y: 0, scale: 1 };
}

function animateHoverContent(
  element: HTMLElement,
  start: SharedElementTransform,
  target: SharedElementTransform,
  spring: Spring,
): Animation | undefined {
  writeSharedTransform(element, target);
  if (prefersReducedMotion() || typeof element.animate !== "function" || transformsMatch(start, target))
    return undefined;
  const animation = element.animate(sharedElementKeyframes(start, target, spring), {
    duration: spring.response * 1_000,
    easing: "linear",
  });
  if (animation.finished) void animation.finished.catch(() => undefined);
  return animation;
}

function transformsMatch(left: SharedElementTransform, right: SharedElementTransform): boolean {
  return (
    Math.abs(left.x - right.x) < 0.01 && Math.abs(left.y - right.y) < 0.01 && Math.abs(left.scale - right.scale) < 0.001
  );
}

function layoutSize(element: HTMLElement): { width: number; height: number } {
  const rect = element.getBoundingClientRect();
  const ratio = element.offsetWidth > 0 && rect.width > 0 ? rect.width / element.offsetWidth : 1;
  return { width: rect.width / ratio, height: rect.height / ratio };
}

function readElementSize(element: HTMLElement): { width: number; height: number } | undefined {
  const computed = getComputedStyle(element);
  const width = Number.parseFloat(computed.width);
  const height = Number.parseFloat(computed.height);
  return Number.isFinite(width) && Number.isFinite(height) ? { width, height } : undefined;
}

function writeContainerSize(container: HTMLElement, size: { width: number; height: number }): void {
  container.style.width = `${size.width}px`;
  container.style.height = `${size.height}px`;
}

function writeSilhouetteGeometry(
  silhouette: {
    root: HTMLSpanElement | undefined;
    body: HTMLSpanElement | undefined;
    leadingShoulder: SVGSVGElement | undefined;
    trailingShoulder: SVGSVGElement | undefined;
  },
  geometry: IslandSilhouetteGeometry,
): void {
  if (silhouette.root && geometry.capsuleRadius !== undefined) {
    silhouette.root.style.borderRadius = `${geometry.capsuleRadius}px`;
  }
  if (silhouette.body) {
    silhouette.body.style.insetInlineStart = `${geometry.topRadius}px`;
    silhouette.body.style.insetInlineEnd = `${geometry.topRadius}px`;
    silhouette.body.style.borderBottomLeftRadius = `${geometry.bottomRadius}px`;
    silhouette.body.style.borderBottomRightRadius = `${geometry.bottomRadius}px`;
  }
  for (const shoulder of [silhouette.leadingShoulder, silhouette.trailingShoulder]) {
    if (!shoulder) continue;
    shoulder.style.width = `${geometry.topRadius}px`;
    shoulder.style.height = `${geometry.topRadius}px`;
  }
}

function writeSharedTransform(element: HTMLElement, transform: SharedElementTransform): void {
  element.style.transform = `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})`;
}

function readCurrentTransform(
  element: HTMLElement | undefined,
  fallback: SharedElementTransform,
): SharedElementTransform {
  if (!element) return fallback;
  const transform = getComputedStyle(element).transform;
  if (!transform || transform === "none") return { x: 0, y: 0, scale: 1 };
  return parseTransformFunctions(transform) ?? fallback;
}

function parseTransformFunctions(transform: string): SharedElementTransform | undefined {
  const matrix3d = transform.match(/^matrix3d\(([^)]+)\)$/);
  if (matrix3d) {
    const values = matrix3d[1]?.split(",").map(Number);
    if (values?.length === 16 && values.every(Number.isFinite)) {
      return { x: values[12] ?? 0, y: values[13] ?? 0, scale: values[0] ?? 1 };
    }
  }
  const matrix = transform.match(/^matrix\(([^)]+)\)$/);
  if (matrix) {
    const values = matrix[1]?.split(",").map(Number);
    if (values?.length === 6 && values.every(Number.isFinite)) {
      return { x: values[4] ?? 0, y: values[5] ?? 0, scale: values[0] ?? 1 };
    }
  }
  const translate = transform.match(/translate3d\(\s*(-?[\d.]+)px,\s*(-?[\d.]+)px,\s*-?[\d.]+(?:px)?\s*\)/);
  const scale = transform.match(/scale\(\s*(-?[\d.]+)\s*\)/);
  if (!translate && !scale) return undefined;
  return {
    x: Number(translate?.[1] ?? 0),
    y: Number(translate?.[2] ?? 0),
    scale: Number(scale?.[1] ?? 1),
  };
}

function readCurrentSilhouette(
  root: HTMLElement | undefined,
  body: HTMLElement | undefined,
  fallback: IslandSilhouetteGeometry,
): IslandSilhouetteGeometry {
  const capsuleRadius = root ? Number.parseFloat(getComputedStyle(root).borderTopLeftRadius) : Number.NaN;
  if (!body) {
    return {
      ...fallback,
      capsuleRadius: Number.isFinite(capsuleRadius) ? capsuleRadius : fallback.capsuleRadius,
    };
  }
  const style = getComputedStyle(body);
  const topRadius = Number.parseFloat(style.insetInlineStart || style.left);
  const bottomRadius = Number.parseFloat(style.borderBottomLeftRadius);
  return {
    topRadius: Number.isFinite(topRadius) ? topRadius : fallback.topRadius,
    bottomRadius: Number.isFinite(bottomRadius) ? bottomRadius : fallback.bottomRadius,
    capsuleRadius: Number.isFinite(capsuleRadius) ? capsuleRadius : fallback.capsuleRadius,
  };
}

function sizesMatch(left: { width: number; height: number }, right: { width: number; height: number }): boolean {
  return Math.abs(left.width - right.width) < 0.5 && Math.abs(left.height - right.height) < 0.5;
}

function silhouetteGeometryMatches(
  left: IslandSilhouetteGeometry | undefined,
  right: IslandSilhouetteGeometry,
): boolean {
  if (!left) return false;
  return (
    Math.abs(left.topRadius - right.topRadius) < 0.5 &&
    Math.abs(left.bottomRadius - right.bottomRadius) < 0.5 &&
    Math.abs((left.capsuleRadius ?? 0) - (right.capsuleRadius ?? 0)) < 0.5
  );
}

function resizeKeyframes(
  start: { width: number; height: number },
  end: { width: number; height: number },
  spring: Spring,
): Keyframe[] {
  return springKeyframes(
    spring,
    (progress) => ({
      width: `${mix(start.width, end.width, progress)}px`,
      height: `${mix(start.height, end.height, progress)}px`,
    }),
    24,
  );
}

function silhouetteBodyKeyframes(
  start: IslandSilhouetteGeometry,
  end: IslandSilhouetteGeometry,
  spring: Spring,
): Keyframe[] {
  return springKeyframes(spring, (progress) => ({
    insetInlineStart: `${mix(start.topRadius, end.topRadius, progress)}px`,
    insetInlineEnd: `${mix(start.topRadius, end.topRadius, progress)}px`,
    borderBottomLeftRadius: `${mix(start.bottomRadius, end.bottomRadius, progress)}px`,
    borderBottomRightRadius: `${mix(start.bottomRadius, end.bottomRadius, progress)}px`,
  }));
}

function shoulderKeyframes(start: IslandSilhouetteGeometry, end: IslandSilhouetteGeometry, spring: Spring): Keyframe[] {
  return springKeyframes(spring, (progress) => {
    const radius = mix(start.topRadius, end.topRadius, progress);
    return {
      width: `${radius}px`,
      height: `${radius}px`,
    };
  });
}

function capsuleRadiusKeyframes(
  start: IslandSilhouetteGeometry,
  end: IslandSilhouetteGeometry,
  spring: Spring,
): Keyframe[] {
  const startRadius = start.capsuleRadius ?? end.capsuleRadius ?? 0;
  const endRadius = end.capsuleRadius ?? startRadius;
  return springKeyframes(spring, (progress) => ({
    borderRadius: `${mix(startRadius, endRadius, progress)}px`,
  }));
}

function sharedElementKeyframes(
  start: SharedElementTransform,
  end: SharedElementTransform,
  spring: Spring,
): Keyframe[] {
  return springKeyframes(spring, (progress) => ({
    transform: `translate3d(${mix(start.x, end.x, progress)}px, ${mix(start.y, end.y, progress)}px, 0) scale(${mix(start.scale, end.scale, progress)})`,
  }));
}

function resizeSpring(
  container: HTMLElement,
  start: { width: number; height: number },
  end: { width: number; height: number },
  opening: boolean,
): Spring {
  const isHoverResize =
    container.dataset.state === "compact" &&
    Math.abs(end.height - start.height) <= HOVER_HEIGHT_GROWTH + 0.5 &&
    Math.abs(end.width - start.width) <= HOVER_WIDTH_GROWTH + 0.5;
  if (isHoverResize) return HOVER_SPRING;
  return opening ? OPEN_SPRING : CLOSE_SPRING;
}

function springContentEntranceKeyframes(startOpacity: number, startScale: number): Keyframe[] {
  return springKeyframes(
    CONTENT_SPRING,
    (progress) => ({
      opacity: Math.min(1, mix(startOpacity, 1, progress)),
      transform: `scale(${mix(startScale, 1, progress)})`,
    }),
    20,
  );
}

interface IslandBlurAnimationOptions {
  duration: number;
  delay?: number;
  initialBlur?: number;
  initialBlurs?: ReadonlyMap<HTMLElement, number>;
}

function islandMotionTargets(root: ParentNode | null | undefined): HTMLElement[] {
  if (!root) return [];
  return Array.from(root.querySelectorAll<HTMLElement>("[data-island-motion-content]"));
}

function animateIslandBlur(targets: HTMLElement[], endBlur: number, options: IslandBlurAnimationOptions): Animation[] {
  const smoothBlur = "ease-in-out";
  // Read phase: resolve all starting blurs before creating any animations to avoid interleaved style recalcs.
  const planned: { target: HTMLElement; startBlur: number }[] = [];
  for (const target of targets) {
    if (typeof target.animate !== "function") continue;
    const startBlur =
      options.initialBlur ?? options.initialBlurs?.get(target) ?? computedBlur(getComputedStyle(target).filter);
    planned.push({ target, startBlur });
  }
  const animations: Animation[] = [];
  for (const { target, startBlur } of planned) {
    const keyframes: Keyframe[] = [
      { filter: `blur(${startBlur}px)`, offset: 0, easing: smoothBlur },
      { filter: `blur(${endBlur}px)`, offset: 1 },
    ];
    animations.push(
      target.animate(keyframes, {
        duration: options.duration,
        delay: options.delay ?? 0,
        easing: "linear",
        fill: "both",
      }),
    );
  }
  return animations;
}

function captureIslandBlurs(targets: HTMLElement[]): Map<HTMLElement, number> {
  return new Map(targets.map((target) => [target, computedBlur(getComputedStyle(target).filter)]));
}
