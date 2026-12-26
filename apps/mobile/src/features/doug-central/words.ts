import { ApiError } from "@dougbot/client";
import {
  type DougCentralUrgency,
  type DougCentralWorkspace,
  dougCentralUrgency,
} from "@dougbot/client/lib/doug-central";
import type { DougPulse } from "@dougbot/client/lib/doug-central-view";
import { errorText } from "@dougbot/client/lib/errors";
import type { TFunction } from "i18next";
import { dateTimeFormat } from "@/lib/intl-cache";

/**
 * Doug Central's words on the phone (docs/adr/doug-0212-doug-central.md, addendum of the phone): every one of them is
 * the web's `dougCentral.*`, read the same way, so both apps say the same thing.
 */

/** The Doug's own name (what the workspace calls it), else "Doug". */
export const dougName = (w: Pick<DougCentralWorkspace, "doug"> | undefined, fallback: string) =>
  w?.doug?.name?.trim() || fallback;

/** What a card says under its name (`dougPulse`). */
export function pulseText(t: TFunction, pulse: DougPulse): string {
  switch (pulse.kind) {
    case "followUps":
      return `${t("proactivity.follow")} · ${pulse.count}`;
    case "decisions":
      return t("dougCentral.roster.pulse.decisions", { count: pulse.count });
    case "working":
      return t("dougCentral.roster.pulse.working", { count: pulse.count });
    case "unread":
      return t("dougCentral.roster.pulse.unread", { count: pulse.count });
    default:
      return t(`dougCentral.roster.pulse.${pulse.kind}`);
  }
}

/** "Até 10h", "Até 22 dez", "Atrasada": how soon a decision is due, in the person's language. */
export function dueText(
  t: TFunction,
  locale: string,
  dueAt: string | null,
  now = new Date(),
): { urgency: DougCentralUrgency; text: string } | null {
  const urgency = dougCentralUrgency(dueAt, now);
  if (urgency === "none" || !dueAt) return null;
  if (urgency === "overdue") return { urgency, text: t("dougCentral.triage.due.overdue") };
  const at = new Date(dueAt);
  if (urgency === "later") {
    const date = dateTimeFormat(locale, { day: "numeric", month: "short" }).format(at);
    return { urgency, text: t("dougCentral.triage.due.byDate", { date }) };
  }
  const time = dateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(at);
  return { urgency, text: t("dougCentral.triage.due.byTime", { time }) };
}

/** An error code a workspace answered with, in the person's words (`errors.dougCentral.*` and the rest). */
export const codeText = (t: TFunction, code: string, locale: string) =>
  errorText(t, new ApiError(400, code, ""), locale);
