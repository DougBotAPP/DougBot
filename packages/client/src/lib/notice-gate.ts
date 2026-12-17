import type { TFunction } from "i18next";

/**
 * "Não incomodar" and "Avisos por dia" on both apps (docs/adr/doug-0204-notice-gatekeeper.md): what a person may
 * choose, and the quiet hours' clock moved a step at a time.
 */

/** Interruptions a day a person may allow, as the server takes them. */
export const NOTICE_PER_DAY = [1, 2, 3] as const;

/** The step of the phone's ‹ › around a quiet hour's start or end. */
export const QUIET_STEP_MINUTES = 30;

/** `HH:MM` moved by `minutes` around the clock ("23:30" + 60 = "00:30"); anything else reads as midnight. */
export function shiftClock(text: string, minutes: number): string {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text);
  const now = m ? Number(m[1]) * 60 + Number(m[2]) : 0;
  const next = (((now + minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(next / 60)).padStart(2, "0")}:${String(next % 60).padStart(2, "0")}`;
}

/**
 * The line under a message whose push the phone's provider didn't confirm (doug-0204 §6): marked on the message by
 * the server, said quietly here and never sent again.
 */
export const noticeUncertainLine = (t: TFunction, meta: unknown): string | null =>
  (meta as { noticeUncertain?: unknown } | null | undefined)?.noticeUncertain === true
    ? t("noticePrefs.uncertain")
    : null;
