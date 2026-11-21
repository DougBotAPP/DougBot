import { SEND_FLY } from "@dougbot/ui/motion/micro";
import { useEffect } from "react";
import type { LayoutAnimation, SharedValue } from "react-native-reanimated";
import { Easing, useSharedValue, withTiming } from "react-native-reanimated";

/**
 * The send button leaving (docs/adr/doug-0060-animations.md): after a send it flies up and out, the way the message
 * goes; when the words are only deleted it shrinks away in place, as before (`calm`). `sent` is read when it leaves.
 */
export function sendButtonOut(sent: SharedValue<boolean>, calm: () => LayoutAnimation): () => LayoutAnimation {
  return () => {
    "worklet";
    if (!sent.value) return calm();
    const ease = Easing.in(Easing.quad);
    return {
      initialValues: { opacity: 1, transform: [{ translateY: 0 }, { scale: 1 }] },
      animations: {
        opacity: withTiming(0, { duration: SEND_FLY.outMs, easing: ease }),
        transform: [
          { translateY: withTiming(-SEND_FLY.up, { duration: SEND_FLY.outMs, easing: ease }) },
          { scale: withTiming(0.86, { duration: SEND_FLY.outMs, easing: ease }) },
        ],
      },
    };
  };
}

/**
 * Whether the last button left because it sent (read by `sendButtonOut` when it leaves): set on a send, cleared as soon
 * as there is something to send again. A flag of the composer's, never a glyph's value.
 */
export function useSendFlight(has: boolean): { sent: SharedValue<boolean>; mark: () => void } {
  const sent = useSharedValue(false);
  useEffect(() => {
    if (has) sent.value = false;
  }, [has, sent]);
  return {
    sent,
    mark: () => {
      sent.value = true;
    },
  };
}
