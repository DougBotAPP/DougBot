import { type RefObject, useEffect } from "react";
import { useOpenParam } from "@/lib/open-param";

/** `?setting={id}`: the setting the section opens at (one of `SETTINGS`' ids), gone from the address once it is there. */
export const SETTING_PARAM = "setting";

/** What lights up: the setting's own row or, without one, its card. */
const PLACE = ".settings-row, .ac-setrow, .chat-look__group, .vd-menu__row, .ac-card";

/** How long a section may take to load the setting, and how long what loads above it may still push it around. */
const GIVE_UP_MS = 10_000;
const SETTLE_MS = 1_200;
export const LIT_MS = 2_400;

/** The row or card on screen that holds the setting anchored at `anchor`: its `data-setting`, or its `id`. */
export function settingPlace(root: ParentNode, anchor: string): HTMLElement | null {
  const found = root.querySelector(`[data-setting="${anchor}"]`) ?? root.querySelector(`[id="${anchor}"]`);
  return found?.closest<HTMLElement>(PLACE) ?? null;
}

/**
 * Takes the person to the setting the address names: waits for its section to load it, scrolls to it, gives it the
 * focus (a screen reader reads it) and lights it up for a moment. Until the page settles it keeps the setting in place,
 * unless the person scrolls, types or presses something first.
 */
export function useSettingLanding(body: RefObject<HTMLElement | null>, anchorOf: (id: string) => string | undefined) {
  const [wanted, setWanted] = useOpenParam(SETTING_PARAM);
  // biome-ignore lint/correctness/useExhaustiveDependencies: one landing per setting asked for, not per render
  useEffect(() => {
    const root = body.current;
    if (!wanted || !root) return;
    const anchor = anchorOf(wanted);
    let place: HTMLElement | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rafId: number | null = null;
    const done = () => setWanted(null);
    const align = () => {
      if (!place?.isConnected) {
        place = anchor ? settingPlace(root, anchor) : null;
        if (!place) return;
        light(place);
        clearTimeout(timer);
        timer = setTimeout(done, SETTLE_MS);
      }
      // A card taller than the screen starts at its top; anything else goes to the middle.
      place.scrollIntoView({ block: place.offsetHeight > window.innerHeight * 0.6 ? "start" : "center" });
    };
    const scheduleAlign = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        align();
      });
    };
    const changes = new MutationObserver(scheduleAlign);
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(scheduleAlign);
    const taken = () => {
      if (place) done();
    };
    const byHand = ["wheel", "touchmove", "pointerdown", "keydown"] as const;
    timer = setTimeout(done, anchor ? GIVE_UP_MS : 0);
    changes.observe(root, { childList: true, subtree: true });
    for (const child of root.children) sizes?.observe(child);
    // From the next task on: the Enter that chose the setting is still on its way up to the window.
    const listen = setTimeout(() => {
      for (const kind of byHand) window.addEventListener(kind, taken, { passive: true });
    });
    align();
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      clearTimeout(timer);
      clearTimeout(listen);
      changes.disconnect();
      sizes?.disconnect();
      for (const kind of byHand) window.removeEventListener(kind, taken);
    };
  }, [wanted]);
}

/** Focus and light, taken back on their own: the light after a moment, the focus stop once the focus moves on. */
function light(place: HTMLElement) {
  place.dataset.found = "";
  setTimeout(() => delete place.dataset.found, LIT_MS);
  // A row that is a button already takes the focus; the rest take it for this once.
  if (!place.matches("button, a")) {
    place.tabIndex = -1;
    place.dataset.landed = "";
    place.addEventListener(
      "blur",
      () => {
        place.removeAttribute("tabindex");
        delete place.dataset.landed;
      },
      { once: true },
    );
  }
  place.focus({ preventScroll: true });
}
