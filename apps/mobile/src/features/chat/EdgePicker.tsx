import { Canvas, Path, Skia } from "@shopify/react-native-skia";
import { useFocusEffect } from "expo-router";
import { type ComponentRef, type ReactNode, startTransition, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type AccessibilityActionEvent, Platform, StyleSheet, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  Easing,
  type SharedValue,
  useAnimatedReaction,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { useTheme } from "@/ui";
import { haptics } from "@/ui/haptics";
import { systemText } from "@/ui/Text";
import { weights } from "@/ui/type-scale";
import { AgentFace } from "../shared/Face";
import {
  ANDROID_EDGE_MAX,
  CLOSE_AFTER_MS,
  CLOSE_BUMP,
  CLOSE_BUMP_MS,
  EDGE_TOUCH_W,
  edgePath,
  middleIndex,
  OPEN_H,
  OPEN_W,
  PICK_AFTER_MS,
  PUSH_CLOSE,
  pillHome,
  pulledSize,
  pullOpens,
  pushedSize,
  pushStarts,
  revealOf,
  SLIDE_OPEN,
  SPRING_CLOSE_H,
  SPRING_CLOSE_W,
  SPRING_H,
  SPRING_POS,
  SPRING_W,
  STEP,
  screenSwipeFails,
  screenSwipeOpens,
  settleAt,
  TAP_HOLD_MS,
  TOUCH_BUMP,
  wheelDistance,
  wheelItem,
} from "./edge-picker";
import { keepRightEdge } from "./edge-swipe";

export interface EdgePickerAgent {
  id: string;
  name: string;
}

/** The canvas the pill is drawn on: the edge's width the pill and its fillets can take. */
const CANVAS_W = 100;
/** Room kept between the pill and the bar above it, or the composer below. */
const GAP = 10;
/** When the wheel's faces are drawn after the conversation opened (ms), nobody having touched it before. */
const FACES_AFTER_MS = 1200;
/** What the gesture is doing. */
const NONE = 0;
const PULL = 1;
const TURN = 2;
const PUSH = 3;
/** The frame's black, the same in both themes (it is the phone's own); a hairline lifts it off a black screen. */
const FRAME = "#000000";
const HAIRLINE = "rgba(255,255,255,0.13)";
const NAME_ON = "#FFFFFF";
const NAME_OFF = "#8B9096";
// The handle at the edge, where a tap or a pull opens the pill: at least 3:1 on the conversation's ground in both
// themes, so it reads as something to touch (a faint one went unseen on Android).
const GRABBER_H = 44;
const GRABBER_LIGHT = "rgba(0,0,0,0.45)";
const GRABBER_DARK = "rgba(255,255,255,0.45)";

/**
 * The agent picker at the right edge (docs/adr/doug-0163-edge-agent-picker.md): pull from the edge and the frame
 * reaches in as a black pill holding the agents; turn the wheel up and down with the same finger, push it back right
 * (or wait) to close. The agent in the middle when it closes opens (`onPick`). A tap on an agent turns to it; a tap
 * anywhere else closes. On Android a strip of the edge is kept from the system's back gesture while it shows.
 *
 * It wraps the conversation (`children`): a swipe to the left anywhere over the messages opens it too, and the same
 * finger turns the wheel (`screenSwipeOpens`). Off (`on` false: a thread, a channel) it is the conversation alone, in
 * the same views, so turning it on or off never remounts the screen.
 */
export function EdgePicker({
  on = true,
  children,
  agents: latest,
  currentId,
  onPick,
  onNear,
  top,
  composer,
  keyboard,
}: {
  on?: boolean;
  children: ReactNode;
  agents: readonly EdgePickerAgent[];
  currentId: string;
  /** The picked agent, and which way the wheel turned to it (1 down the list, -1 up). */
  onPick: (agentId: string, way: 1 | -1) => void;
  /** The agent the wheel now shows in its middle, so its conversation loads before the pick. */
  onNear?: (agentId: string) => void;
  /** Where the conversation's bar ends, from the screen's top. */
  top: number;
  /** The composer's height at the bottom. */
  composer: number;
  /** The keyboard's height, negative while it is up (`useReanimatedKeyboardAnimation`). */
  keyboard: SharedValue<number>;
}) {
  const { t } = useTranslation();
  const theme = useTheme();
  const reduced = theme.reducedMotion;
  const [open, setOpen] = useState(false);
  // The order follows who the person talks to (`wheelAgents`), but never under the finger: an open wheel keeps its own.
  const kept = useRef(latest);
  if (!open) kept.current = latest;
  const agents = kept.current;
  const n = agents.length;
  const start = Math.max(
    0,
    agents.findIndex((a) => a.id === currentId),
  );

  const w = useSharedValue(0);
  const h = useSharedValue(0);
  const pos = useSharedValue(start);
  const center = useSharedValue(0);
  const isOpen = useSharedValue(0);
  const frameTop = useSharedValue(0);
  const frameH = useSharedValue(0);
  const topSV = useSharedValue(top);
  const composerSV = useSharedValue(composer);
  const phase = useSharedValue(NONE);
  const startX = useSharedValue(0);
  const startY = useSharedValue(0);
  const lastY = useSharedValue(0);
  const startPos = useSharedValue(0);
  const minX = useSharedValue(0);
  const pushFrom = useSharedValue(0);
  const active = useSharedValue(0);
  // A tap that opened the pill: the wheel's own tap leaves it alone.
  const tapOpened = useSharedValue(0);
  // A slide along the edge that opened the pill: the wheel turns from the first update.
  const slid = useSharedValue(0);
  // The screen's swipe: where it started, and whether it is the one turning the wheel now.
  const sx = useSharedValue(0);
  const sy = useSharedValue(0);
  const led = useSharedValue(0);
  useEffect(() => {
    topSV.value = top;
    composerSV.value = composer;
  }, [top, composer, topSV, composerSV]);

  const [height, setHeight] = useState(0);
  const [rested, setRested] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => startTransition(() => setRested(true)), FACES_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);
  const frame = useRef<ComponentRef<typeof View>>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shown = useRef(start);
  const pickRef = useRef(onPick);
  pickRef.current = onPick;
  const nearRef = useRef(onNear);
  nearRef.current = onNear;
  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  // A new order while the wheel is away: it stands on the open conversation's agent again.
  const order = agents.map((a) => a.id).join();
  useEffect(() => {
    if (isOpen.value || !order) return;
    pos.value = start;
    shown.current = start;
  }, [order, start, isOpen, pos]);

  useEffect(
    () => () => {
      for (const timer of [closeTimer, pickTimer]) if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  // Android's back gesture leaves this much of the right edge to the pull (it honors 200dp at most per edge).
  useFocusEffect(
    useCallback(() => {
      if (!on || Platform.OS !== "android" || height === 0) return;
      const bottom = height - composer;
      const span = Math.min(ANDROID_EDGE_MAX, Math.max(0, bottom - top));
      keepRightEdge((top + bottom - span) / 2, span, EDGE_TOUCH_W + 6);
      return () => keepRightEdge(0, 0, 0);
    }, [on, height, top, composer]),
  );

  const spring = useCallback(
    (to: number, config: typeof SPRING_W, velocity?: number) => {
      "worklet";
      return reduced ? to : withSpring(to, velocity === undefined ? config : { ...config, velocity });
    },
    [reduced],
  );

  const holdOpen = useCallback(() => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
  }, []);

  const close = useCallback(() => {
    holdOpen();
    isOpen.value = 0;
    setOpen(false);
    // The whole close runs on the UI thread: the conversation swapping in keeps the JS thread busy, and a timer
    // there left the bump standing at the edge until it was done.
    if (reduced) {
      w.value = 0;
      h.value = 0;
    } else {
      const bump = { duration: CLOSE_BUMP_MS, easing: Easing.out(Easing.cubic) };
      w.value = withSequence(withTiming(CLOSE_BUMP.w, bump), withSpring(0, SPRING_CLOSE_W));
      h.value = withSequence(withTiming(CLOSE_BUMP.h, bump), withSpring(0, SPRING_CLOSE_H));
    }
    const count = agentsRef.current.length;
    const i = middleIndex(pos.value, count);
    if (i === shown.current) return;
    const way = wheelDistance(i, shown.current, count) >= 0 ? 1 : -1;
    shown.current = i;
    const agent = agentsRef.current[i];
    if (!agent) return;
    haptics.light();
    // The pill shrinks to the bump first: the conversation swapping in place remounts this screen.
    if (pickTimer.current) clearTimeout(pickTimer.current);
    pickTimer.current = setTimeout(() => pickRef.current(agent.id, way), PICK_AFTER_MS);
  }, [holdOpen, isOpen, w, h, pos, reduced]);

  const closeAfter = useCallback(
    (ms: number) => {
      holdOpen();
      closeTimer.current = setTimeout(close, ms);
    },
    [holdOpen, close],
  );
  const closeLater = useCallback(() => closeAfter(CLOSE_AFTER_MS), [closeAfter]);

  // The neighbours' conversations load as the wheel opens, the middle one's as it turns.
  const near = useCallback((i: number) => {
    const list = agentsRef.current;
    const agent = list[(i + list.length) % list.length];
    if (agent && i !== shown.current) nearRef.current?.(agent.id);
  }, []);

  const opened = useCallback(() => {
    setOpen(true);
    haptics.light();
    near(shown.current - 1);
    near(shown.current + 1);
  }, [near]);

  const tick = useCallback(
    (i: number) => {
      haptics.selection();
      near(i);
    },
    [near],
  );
  useAnimatedReaction(
    () => middleIndex(pos.value, n),
    (now, before) => {
      if (before !== null && now !== before && isOpen.value) scheduleOnRN(tick, now);
    },
  );

  const bounds = () => {
    "worklet";
    const lo = topSV.value + GAP;
    const hi = frameH.value - composerSV.value - Math.max(0, -keyboard.value) - GAP;
    return { lo, hi };
  };

  const openNow = () => {
    "worklet";
    isOpen.value = 1;
    if (h.value < 1) {
      w.value = 0;
      h.value = 22;
    }
    w.value = spring(OPEN_W, SPRING_W);
    h.value = spring(OPEN_H, SPRING_H);
    scheduleOnRN(opened);
  };

  // Turning the open wheel up and down, and pushing it back right to close: the edge's pull and the screen's swipe.
  const follow = (x: number, y: number) => {
    "worklet";
    minX.value = Math.min(minX.value, x);
    if (phase.value === TURN && pushStarts(x - minX.value, y - lastY.value)) {
      phase.value = PUSH;
      pushFrom.value = minX.value;
      pos.value = spring(Math.round(pos.value), SPRING_POS);
    }
    if (phase.value === PUSH) {
      const back = Math.max(0, x - pushFrom.value);
      const size = pushedSize(back);
      w.value = spring(size.w, SPRING_W);
      h.value = spring(size.h, SPRING_H);
      if (back >= PUSH_CLOSE) {
        phase.value = NONE;
        scheduleOnRN(close);
      } else if (back < 4) {
        phase.value = TURN;
        startY.value = y;
        lastY.value = y;
        startPos.value = pos.value;
        w.value = spring(OPEN_W, SPRING_W);
        h.value = spring(OPEN_H, SPRING_H);
      }
      return;
    }
    if (phase.value === TURN) {
      pos.value = startPos.value - (y - startY.value) / STEP;
      lastY.value = y;
    }
  };

  const release = (velocityY: number) => {
    "worklet";
    const was = phase.value;
    phase.value = NONE;
    if (was === PULL) scheduleOnRN(close);
    else if (was === PUSH) {
      w.value = spring(OPEN_W, SPRING_W);
      h.value = spring(OPEN_H, SPRING_H);
      scheduleOnRN(closeLater);
    } else if (was === TURN) {
      const velocity = -velocityY / STEP;
      pos.value = spring(settleAt(pos.value, velocity), SPRING_POS, velocity);
      scheduleOnRN(closeLater);
    }
  };

  const pan = Gesture.Pan()
    .manualActivation(true)
    .onTouchesDown((e) => {
      const touch = e.allTouches[0];
      if (!touch) return;
      active.value = 0;
      tapOpened.value = 0;
      slid.value = 0;
      startX.value = touch.absoluteX;
      minX.value = touch.absoluteX;
      startY.value = touch.absoluteY;
      lastY.value = touch.absoluteY;
      scheduleOnRN(holdOpen);
      if (isOpen.value) {
        phase.value = TURN;
        cancelAnimation(pos);
        startPos.value = pos.value;
        return;
      }
      phase.value = PULL;
      const { lo, hi } = bounds();
      // A little above the middle, wherever the finger is: under the thumb it couldn't be read.
      center.value = pillHome(lo, hi);
      if (h.value < 1) {
        w.value = 0;
        h.value = 12;
      }
      w.value = spring(TOUCH_BUMP.w, SPRING_W);
      h.value = spring(TOUCH_BUMP.h, SPRING_H);
    })
    .onTouchesMove((e, manager) => {
      if (active.value) return;
      const touch = e.allTouches[0];
      if (!touch) return;
      const dx = touch.absoluteX - startX.value;
      const dy = touch.absoluteY - startY.value;
      if (isOpen.value) {
        if (Math.abs(dx) > 6 || Math.abs(dy) > 6) manager.activate();
      } else if (dx < -6 && -dx > Math.abs(dy)) manager.activate();
      else if (Math.abs(dy) >= SLIDE_OPEN && Math.abs(dy) > Math.abs(dx)) {
        slid.value = 1;
        manager.activate();
      } else if (dx > 10) {
        // Away from the screen: no pull, no slide and no tap, the bump goes back into the edge.
        if (phase.value === PULL) {
          phase.value = NONE;
          scheduleOnRN(close);
        }
        manager.fail();
      }
    })
    .onStart(() => {
      active.value = 1;
    })
    .onUpdate((e) => {
      const x = e.absoluteX;
      const y = e.absoluteY;
      if (phase.value === PULL && slid.value) {
        // Slid along the edge: open and turn from here, the same finger.
        slid.value = 0;
        phase.value = TURN;
        startY.value = y;
        lastY.value = y;
        startPos.value = pos.value;
        minX.value = x;
        openNow();
        return;
      }
      if (phase.value === PULL) {
        const pull = Math.max(0, startX.value - x);
        const size = pulledSize(pull);
        w.value = spring(size.w, SPRING_W);
        h.value = spring(size.h, SPRING_H);
        if (pullOpens(pull, y - startY.value)) {
          phase.value = TURN;
          startY.value = y;
          lastY.value = y;
          startPos.value = pos.value;
          minX.value = x;
          openNow();
        }
        return;
      }
      follow(x, y);
    })
    .onEnd((e) => release(e.velocityY))
    .onFinalize(() => {
      // Never moved: a tap at the edge opens the pill and holds it for the next touch; a touch on the open pill is
      // the tap's.
      const was = phase.value;
      phase.value = NONE;
      active.value = 0;
      if (was === PULL) {
        tapOpened.value = 1;
        openNow();
        scheduleOnRN(closeAfter, TAP_HOLD_MS);
      } else if (was === TURN) {
        scheduleOnRN(closeLater);
      } else if (was === PUSH) {
        w.value = spring(OPEN_W, SPRING_W);
        h.value = spring(OPEN_H, SPRING_H);
        scheduleOnRN(closeLater);
      }
    });

  // A swipe to the left anywhere over the messages: the pill opens in its place and the same finger turns it. A scroll,
  // a swipe to the right (a reply) or a scroller inside a message takes the touch first.
  const screen = Gesture.Pan()
    .enabled(on && n >= 2)
    .manualActivation(true)
    .onTouchesDown((e, manager) => {
      const touch = e.allTouches[0];
      const { lo, hi } = bounds();
      const y = touch ? touch.absoluteY - frameTop.value : -1;
      if (!touch || e.allTouches.length > 1 || isOpen.value || phase.value !== NONE || y < lo || y > hi) {
        manager.fail();
        return;
      }
      sx.value = touch.absoluteX;
      sy.value = touch.absoluteY;
    })
    .onTouchesMove((e, manager) => {
      const touch = e.allTouches[0];
      if (!touch || led.value) return;
      if (e.allTouches.length > 1) {
        manager.fail();
        return;
      }
      const dx = touch.absoluteX - sx.value;
      const dy = touch.absoluteY - sy.value;
      if (screenSwipeOpens(dx, dy)) manager.activate();
      else if (screenSwipeFails(dx, dy)) manager.fail();
    })
    .onStart((e) => {
      led.value = 1;
      scheduleOnRN(holdOpen);
      const { lo, hi } = bounds();
      center.value = pillHome(lo, hi);
      cancelAnimation(pos);
      phase.value = TURN;
      startY.value = e.absoluteY;
      lastY.value = e.absoluteY;
      startPos.value = pos.value;
      minX.value = e.absoluteX;
      openNow();
    })
    .onUpdate((e) => {
      if (led.value) follow(e.absoluteX, e.absoluteY);
    })
    .onEnd((e) => {
      if (led.value) release(e.velocityY);
    })
    .onFinalize(() => {
      // Only the swipe that turned the wheel lets it go: a touch the edge's pull took is the pull's.
      if (!led.value) return;
      led.value = 0;
      if (phase.value !== NONE) {
        phase.value = NONE;
        scheduleOnRN(closeLater);
      }
    });

  // A tap on the open pill turns the wheel to the agent under the finger.
  const tap = Gesture.Tap()
    .maxDistance(6)
    .onEnd((e) => {
      if (!isOpen.value || tapOpened.value) return;
      const spread = STEP * (0.55 + 0.45 * revealOf(h.value));
      const d = Math.round((e.absoluteY - frameTop.value - center.value) / spread);
      if (d !== 0) pos.value = spring(Math.round(pos.value) + d, SPRING_POS);
      scheduleOnRN(closeLater);
    });

  const gesture = Gesture.Race(pan, tap);

  const shape = useDerivedValue(() => {
    const d = edgePath(Math.max(0, w.value), Math.max(0, h.value), center.value, CANVAS_W);
    return (d ? Skia.Path.MakeFromSVGString(d) : null) ?? Skia.Path.Make();
  });

  const touchStyle = useAnimatedStyle(() => {
    if (isOpen.value) return { top: center.value - OPEN_H / 2, height: OPEN_H, width: OPEN_W + EDGE_TOUCH_W / 2 };
    const { lo, hi } = bounds();
    const span = Math.max(0, hi - lo);
    if (Platform.OS === "android") {
      const kept = Math.min(ANDROID_EDGE_MAX, span);
      return { top: lo + (span - kept) / 2, height: kept, width: EDGE_TOUCH_W };
    }
    return { top: lo, height: span, width: EDGE_TOUCH_W };
  });
  // The pill's body is this view, black, with the path's own corners (`edgePath`): the faces and their ground move
  // in one layer, so a frame Skia draws late never shows them floating over the conversation.
  const wheelStyle = useAnimatedStyle(() => {
    const hh = Math.max(0, h.value);
    const ww = Math.max(0, w.value);
    const r = Math.max(0, Math.min(24, hh / 2, ww * 0.8));
    return {
      top: center.value - hh / 2,
      height: hh,
      width: ww,
      borderTopLeftRadius: r,
      borderBottomLeftRadius: r,
    };
  });
  const lensStyle = useAnimatedStyle(() => {
    const reveal = revealOf(h.value);
    return { top: h.value / 2 - 30, opacity: reveal, transform: [{ scale: 0.6 + 0.4 * reveal }] };
  });
  const grabberStyle = useAnimatedStyle(() => {
    const { lo, hi } = bounds();
    return { top: (lo + hi) / 2 - GRABBER_H / 2, opacity: isOpen.value || h.value > 1 ? 0 : 1 };
  });

  // VoiceOver and TalkBack: one adjustable control, swiped up or down to the next agent.
  const current = agents[start];
  const onAccessibilityAction = (e: AccessibilityActionEvent) => {
    const step = e.nativeEvent.actionName === "increment" ? 1 : e.nativeEvent.actionName === "decrement" ? -1 : 0;
    const next = agents[(start + step + n) % n];
    if (step && next) onPick(next.id, step > 0 ? 1 : -1);
  };

  const overlay = (
    <View
      ref={frame}
      pointerEvents="box-none"
      style={StyleSheet.absoluteFill}
      onLayout={(e) => {
        const layoutH = e.nativeEvent.layout.height;
        frameH.value = layoutH;
        setHeight(layoutH);
        frame.current?.measureInWindow((_x, y) => {
          frameTop.value = y;
        });
      }}
    >
      {open ? <View style={StyleSheet.absoluteFill} onTouchStart={close} /> : null}
      <Animated.View
        pointerEvents="none"
        style={[
          styles.grabber,
          { backgroundColor: theme.scheme === "dark" ? GRABBER_DARK : GRABBER_LIGHT },
          grabberStyle,
        ]}
      />
      <Canvas pointerEvents="none" style={StyleSheet.flatten([styles.canvas, { height }])}>
        <Path path={shape} color={FRAME} />
      </Canvas>
      <Animated.View pointerEvents="none" style={[styles.wheel, wheelStyle]}>
        <Animated.View style={[styles.lens, lensStyle]} />
        {/* The faces come once the conversation is standing (or the wheel is touched before): away, nobody sees them,
            and drawing every agent held back the messages. */}
        {open || rested
          ? agents.map((a, i) => <WheelAgent key={a.id} agent={a} index={i} count={n} pos={pos} h={h} />)
          : null}
      </Animated.View>
      {theme.scheme === "dark" ? (
        <Canvas pointerEvents="none" style={StyleSheet.flatten([styles.canvas, { height }])}>
          <Path path={shape} color={HAIRLINE} style="stroke" strokeWidth={StyleSheet.hairlineWidth * 2} />
        </Canvas>
      ) : null}
      <GestureDetector gesture={gesture}>
        <Animated.View
          style={[styles.touch, touchStyle]}
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel={t("mobile.chat.edgePicker")}
          accessibilityHint={t("mobile.chat.edgePickerHint")}
          accessibilityValue={{ text: current?.name ?? "" }}
          accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
          onAccessibilityAction={onAccessibilityAction}
        />
      </GestureDetector>
    </View>
  );

  return (
    <GestureDetector gesture={screen}>
      <View style={styles.area}>
        {children}
        {on && n >= 2 ? overlay : null}
      </View>
    </GestureDetector>
  );
}

function WheelAgent({
  agent,
  index,
  count,
  pos,
  h,
}: {
  agent: EdgePickerAgent;
  index: number;
  count: number;
  pos: SharedValue<number>;
  h: SharedValue<number>;
}) {
  const itemStyle = useAnimatedStyle(() => {
    const d = wheelDistance(index, pos.value, count);
    const look = wheelItem(d, revealOf(h.value));
    return {
      top: h.value / 2 - 22,
      opacity: look.opacity,
      transform: [{ translateY: look.y }, { scale: look.scale }],
    };
  });
  const nameStyle = useAnimatedStyle(() => {
    const a = Math.min(1, Math.abs(wheelDistance(index, pos.value, count)));
    return { color: a < 0.5 ? NAME_ON : NAME_OFF, transform: [{ translateY: 5 * (1 - a) }] };
  });
  return (
    <Animated.View style={[styles.item, itemStyle]}>
      <AgentFace agentId={agent.id} size={30} live={false} />
      <Animated.Text style={[styles.name, nameStyle]} numberOfLines={1} maxFontSizeMultiplier={1}>
        {agent.name}
      </Animated.Text>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  area: { flex: 1 },
  canvas: { position: "absolute", right: 0, top: 0, width: CANVAS_W },
  touch: { position: "absolute", right: 0 },
  wheel: { position: "absolute", right: 0, overflow: "hidden", backgroundColor: FRAME },
  lens: {
    position: "absolute",
    right: 9,
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: "#1A1D21",
    borderWidth: 1.5,
    borderColor: "#3B4046",
  },
  item: { position: "absolute", right: 0, width: OPEN_W, alignItems: "center", gap: 3 },
  name: { ...systemText("caption2", weights.semibold), fontSize: 9.5, lineHeight: 11, maxWidth: OPEN_W - 6 },
  grabber: { position: "absolute", right: 4, width: 4, height: GRABBER_H, borderRadius: 2 },
});
