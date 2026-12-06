import type { AccessibilityActionEvent } from "react-native";

/**
 * A press area that holds other controls (a row with a button, a card with a link, a message with its files) must
 * not swallow them: iOS and Android make an accessible view one element, read whole, and a screen reader's double tap
 * lands in its middle, so the controls inside can never be reached one by one. Two ways out, held by
 * `apps/mobile/test/nested-presses.test.ts`:
 *
 * - the area steps aside (`accessible={false}`) and each control inside is an element of its own, its words too;
 * - or the area stays one element and offers what is inside as its actions (`spokenActions`), the controls it offers
 *   hidden from the reader (`SPOKEN_ELSEWHERE`), the way VoiceOver's Actions rotor and TalkBack's actions menu read.
 */
export interface SpokenAction {
  /** `activate` and `longpress` are the platforms' own tap and hold; any other name is a custom action. */
  name: string;
  label: string;
  run: () => void;
}

/** The props that offer `actions` to a screen reader; nothing when there are none. */
export function spokenActions(actions: readonly (SpokenAction | null | undefined | false)[]) {
  const list = actions.filter((a): a is SpokenAction => Boolean(a));
  if (list.length === 0) return {};
  return {
    accessibilityActions: list.map(({ name, label }) => ({ name, label })),
    onAccessibilityAction: (e: AccessibilityActionEvent) => {
      list.find((a) => a.name === e.nativeEvent.actionName)?.run();
    },
  };
}

/** A control the press area around it offers as one of its actions: seen and touched, never read twice. */
export const SPOKEN_ELSEWHERE = {
  accessibilityElementsHidden: true,
  importantForAccessibility: "no-hide-descendants",
} as const;
