import { memo, type ReactNode, useCallback, useRef } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import ReanimatedSwipeable, {
  type SwipeableMethods,
  SwipeDirection,
} from "react-native-gesture-handler/ReanimatedSwipeable";
import Animated, {
  interpolate,
  type SharedValue,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
} from "react-native-reanimated";
import { haptics } from "./haptics";
import { Icon, type IconName } from "./Icon";
import { Text } from "./Text";

/** What a swipe does: its word and icon on the pane, the pane's color and the word's color on it. */
export interface SwipeAction {
  label: string;
  icon: IconName;
  color: string;
  ink: string;
  onAction: () => void;
}

/** The pane's width: the row opens this far, and letting go past half of it leaves it open. */
const PANE = 92;
/** Pulled at least this far, the swipe is the action itself (the system's full swipe); short of it, the row waits open. */
const FULL = 200;

/**
 * How far the finger moves sideways before the row takes the swipe (the pan's `activeOffsetX` of [-14, 14]): past the
 * library's 10, so a list's vertical scroll and Android's edge swipe back keep a slightly slanted move.
 */
const ACTIVE_X = 14;

/** One action, or two side by side (Fixar · Silenciar), on a side. */
type Side = SwipeAction | readonly SwipeAction[] | undefined;
const actionsOf = (side: Side): readonly SwipeAction[] => (side ? ("label" in side ? [side] : side) : []);

/**
 * A list row that swipes to an action, as the system's lists do: the row follows the finger (on the UI thread),
 * revealing the action's color under all of it and its pane with the icon and the word, always whole. As the system's
 * lists: letting go past half the pane leaves the row open on its panes (a light tap as it catches) and a tap on a pane
 * does it; pulling all the way (`FULL`) with one action on that side is the action itself. A short swipe never acts on
 * its own (it used to, past 46 points: a look at the pane pinned the row and closed it). `left` is revealed by swiping right, `right` by swiping left. The row's content must be opaque (it covers
 * the panes).
 */
export const SwipeRow = memo(function SwipeRow({
  left,
  right,
  children,
}: {
  left?: Side;
  right?: Side;
  children: ReactNode;
}) {
  const lefts = actionsOf(left);
  const rights = actionsOf(right);
  if (lefts.length === 0 && rights.length === 0) return <>{children}</>;
  return (
    <SwipeRowActive lefts={lefts} rights={rights}>
      {children}
    </SwipeRowActive>
  );
});

function SwipeRowActive({
  lefts,
  rights,
  children,
}: {
  lefts: readonly SwipeAction[];
  rights: readonly SwipeAction[];
  children: ReactNode;
}) {
  const ref = useRef<SwipeableMethods>(null);
  // The farthest the row was pulled in this swipe, read when it settles open.
  const reach = useSharedValue(0);
  const leftsRef = useRef(lefts);
  leftsRef.current = lefts;
  const rightsRef = useRef(rights);
  rightsRef.current = rights;
  const run = useCallback((action: SwipeAction | undefined) => {
    ref.current?.close();
    if (!action) return;
    haptics.light();
    action.onAction();
  }, []);
  const renderPanes = useCallback(
    (actions: readonly SwipeAction[], progress: SharedValue<number>, drag: SharedValue<number>) => {
      const [only, ...more] = actions;
      if (!only) return null;
      if (more.length === 0)
        return (
          <Hidden progress={progress}>
            <Reach drag={drag} reach={reach} />
            <Pane action={only} progress={progress} onRun={run} />
          </Hidden>
        );
      // Two: the outer action's color under the whole row, each pane on its own color, side by side.
      const outer = actions[actions.length - 1] ?? only;
      return (
        <Hidden progress={progress}>
          <Under color={outer.color} progress={progress} />
          <View style={styles.panes}>
            {actions.map((action) => (
              <Pane key={action.label} action={action} progress={progress} fill={false} onRun={run} />
            ))}
          </View>
        </Hidden>
      );
    },
    [reach, run],
  );
  const hasLeft = lefts.length > 0;
  const hasRight = rights.length > 0;
  const renderLeft = useCallback(
    (progress: SharedValue<number>, drag: SharedValue<number>) => renderPanes(leftsRef.current, progress, drag),
    [renderPanes],
  );
  const renderRight = useCallback(
    (progress: SharedValue<number>, drag: SharedValue<number>) => renderPanes(rightsRef.current, progress, drag),
    [renderPanes],
  );
  const onSwipeableOpen = useCallback(
    (direction: SwipeDirection) => {
      const side = direction === SwipeDirection.RIGHT ? leftsRef.current : rightsRef.current;
      const full = reach.value >= FULL;
      reach.value = 0;
      if (full && side.length === 1) run(side[0]);
      else haptics.light();
    },
    [reach, run],
  );
  const onSwipeableClose = useCallback(() => {
    reach.value = 0;
  }, [reach]);
  return (
    <ReanimatedSwipeable
      ref={ref}
      friction={1}
      dragOffsetFromLeft={ACTIVE_X}
      dragOffsetFromRight={-ACTIVE_X}
      // Past the panes the row still follows, at half the finger's pace, so a full pull is reachable and feels heavy.
      overshootFriction={2}
      leftThreshold={(PANE * Math.max(1, lefts.length)) / 2}
      rightThreshold={(PANE * Math.max(1, rights.length)) / 2}
      {...(hasLeft ? { renderLeftActions: renderLeft } : {})}
      {...(hasRight ? { renderRightActions: renderRight } : {})}
      // Settled open: pulled all the way with one action, the swipe was it (the row moved right: the left pane's);
      // otherwise the row waits open and the tap marks the moment it caught.
      onSwipeableOpen={onSwipeableOpen}
      onSwipeableClose={onSwipeableClose}
    >
      {children}
    </ReanimatedSwipeable>
  );
}

/** Keeps the farthest the row was pulled (`drag` is its offset, negative when it moves left). */
function Reach({ drag, reach }: { drag: SharedValue<number>; reach: SharedValue<number> }) {
  useAnimatedReaction(
    () => Math.abs(drag.value),
    (now) => {
      if (now > reach.value) reach.value = now;
    },
  );
  return null;
}

/**
 * The panes drawn only once the row moves: a row may be see-through (the redesign's home rows sit on the stage), and
 * nothing of its actions shows under it at rest.
 */
function Hidden({ progress, children }: { progress: SharedValue<number>; children: ReactNode }) {
  const shown = useAnimatedStyle(() => ({ opacity: progress.value > 0.01 ? 1 : 0 }));
  return <Animated.View style={[StyleSheet.absoluteFill, shown]}>{children}</Animated.View>;
}

/** The action's color under the whole row, only while its side shows. */
function Under({ color, progress }: { color: string; progress: SharedValue<number> }) {
  const shown = useAnimatedStyle(() => ({ opacity: progress.value > 0 ? 1 : 0 }));
  return <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: color }, shown]} />;
}

/** One side's pane: the action's color under the whole row (only while its side shows) and its word at the edge. */
const Pane = memo(function Pane({
  action,
  progress,
  fill = true,
  onRun,
}: {
  action: SwipeAction;
  progress: SharedValue<number>;
  /** Paint the action's color under the whole row (the outer pane); else only under its own width. */
  fill?: boolean;
  onRun: (action: SwipeAction) => void;
}) {
  const onPress = useCallback(() => onRun(action), [onRun, action]);
  // The icon and the word grow in as the pane opens.
  const grow = useAnimatedStyle(() => {
    const k = Math.min(1, progress.value);
    return {
      opacity: interpolate(k, [0, 0.5, 1], [0, 0.6, 1]),
      transform: [{ scale: interpolate(k, [0, 1], [0.7, 1]) }],
    };
  });
  return (
    <>
      {fill ? <Under color={action.color} progress={progress} /> : null}
      <Pressable
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={action.label}
        style={({ pressed }) => [
          styles.pane,
          !fill && { backgroundColor: action.color },
          pressed ? { opacity: 0.6 } : null,
        ]}
      >
        <Animated.View style={[styles.in, grow]}>
          <Icon name={action.icon} size={20} color={action.ink} />
          <Text variant="caption" numberOfLines={1} style={[styles.word, { color: action.ink }]}>
            {action.label}
          </Text>
        </Animated.View>
      </Pressable>
    </>
  );
});

const styles = StyleSheet.create({
  panes: { flexDirection: "row" },
  pane: { width: PANE, alignItems: "center", justifyContent: "center" },
  in: { alignItems: "center", gap: 4 },
  word: { fontWeight: "600" },
});
