import { useNavigation } from "expo-router";
import { startTransition, useEffect, useState } from "react";

/** A push's slide and a little more (ms): what a screen under it changes about itself waits for that. */
export const SETTLE_MS = 420;

/**
 * Whether the screen is on show, told once the slide between screens is over and as a transition. For what only rests
 * or wakes with the screen (faces that move, a poll): `useIsFocused` redraws whoever reads it inside the navigation's
 * own render, so a whole list was drawn again between the tap on a conversation and its first frame, and once more on
 * the way back (docs/adr/doug-0154-mobile-chat-fast-scroll.md, addendum of 2026-12-22). What must know at once reads
 * `useIsFocused` in a component of its own that draws nothing.
 */
export function useSettledFocus(): boolean {
  const navigation = useNavigation();
  const [focused, setFocused] = useState(() => navigation.isFocused());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const later = (to: boolean) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => startTransition(() => setFocused(to)), SETTLE_MS);
    };
    // What changed between the first render and here.
    later(navigation.isFocused());
    const offs = [
      navigation.addListener("focus", () => later(true)),
      navigation.addListener("blur", () => later(false)),
    ];
    return () => {
      if (timer) clearTimeout(timer);
      for (const off of offs) off();
    };
  }, [navigation]);
  return focused;
}
