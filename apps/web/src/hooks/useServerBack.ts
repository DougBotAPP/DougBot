import { HEALTH_PATH } from "@dougbot/client/boot";
import { useEffect, useRef } from "react";

/** How often a screen that couldn't reach the server asks whether it's back. */
const ASK_EVERY_MS = 5000;
/** With `onBack`, how long the screen shows it's back (the Doug waking) before the page loads again. */
export const BACK_SHOWN_MS = 1200;

/**
 * While `on`: asks the server's health every 5 s while the tab is visible, and as soon as the network is back, and
 * reloads the page once it answers (after `onBack` and `BACK_SHOWN_MS`, when given). Plain `fetch`: the screen may stand
 * above the app's providers.
 */
export function useServerBack(on: boolean, onBack?: () => void) {
  const back = useRef(onBack);
  useEffect(() => {
    back.current = onBack;
  }, [onBack]);
  useEffect(() => {
    if (!on) return;
    let active = true;
    let asking = false;
    let reloadTimer: ReturnType<typeof setTimeout> | null = null;
    const ask = () => {
      if (asking || !active || document.visibilityState === "hidden") return;
      asking = true;
      void fetch(HEALTH_PATH, { cache: "no-store", credentials: "same-origin" })
        .then((res) => {
          if (!active || res.status !== 200) return;
          if (!back.current) {
            window.location.reload();
            return;
          }
          back.current();
          clearInterval(timer);
          reloadTimer = setTimeout(() => window.location.reload(), BACK_SHOWN_MS);
        })
        .catch(() => {
          // Still no answer: the next ask.
        })
        .finally(() => {
          asking = false;
        });
    };
    const timer = setInterval(ask, ASK_EVERY_MS);
    const online = () => ask();
    window.addEventListener("online", online);
    return () => {
      active = false;
      clearInterval(timer);
      if (reloadTimer !== null) clearTimeout(reloadTimer);
      window.removeEventListener("online", online);
    };
  }, [on]);
}
