import type { TFunction } from "i18next";
import type { AiLimit } from "../api/types";
import { namesText } from "./format";
import { resetWhen } from "./usage-when";

const EMAIL_PIECE = 24;
const EMAIL_BREAK = "\u200B";
const planName = (plan: string) => plan.charAt(0).toUpperCase() + plan.slice(1);

const accountTitle = (a: Pick<AiLimit, "label" | "plan">) =>
  a.plan && !a.label.toLowerCase().split(/\s+/).includes(a.plan.toLowerCase())
    ? `${a.label} · ${planName(a.plan)}`
    : a.label;

function breakableEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at <= 0) return email;
  const name = email.slice(0, at);
  const pieces = name.match(/[^._+-]+[._+-]*|[._+-]+/g) ?? [name];
  const shown = pieces.map((p) => (p.length > EMAIL_PIECE ? `${p.slice(0, EMAIL_PIECE - 8)}…${p.slice(-6)}` : p));
  return `${shown.join(EMAIL_BREAK)}${EMAIL_BREAK}${email.slice(at)}`;
}

/*
 * "Sua conta chegou ao limite" (ADR doug-0003, addendum 2026-11-27): the alert every app shows while an AI account of
 * the viewer's is at its plan's limit with agents stopped on it, and its two ways out. Shared by the web and the phone.
 */

/** The alerts to show: not dismissed (by episode), and not past their reset (the list reads again each minute). */
export function shownAiLimits(
  alerts: readonly AiLimit[] | undefined,
  dismissed: readonly string[],
  now = Date.now(),
): AiLimit[] {
  return (alerts ?? []).filter(
    (a) => a.agents.length > 0 && !dismissed.includes(a.id) && !(a.until && Date.parse(a.until) <= now),
  );
}

/** "Claude · Max", as the accounts are named everywhere. */
export const aiLimitAccount = (a: Pick<AiLimit, "label" | "plan">) => accountTitle(a);

/** "18:00", or "sáb 18:00" on another day this week, or the date beyond it. */
export function aiLimitWhen(locale: string, until: string, now = new Date()) {
  const { day, time } = resetWhen(locale, until, now);
  return day ? `${day} ${time}` : time;
}

/** The account at its limit as the alert's title names it: its name and plan, and its email for its owner. */
export const aiLimitTitleAccount = (a: Pick<AiLimit, "label" | "plan" | "email">) =>
  a.email ? `${aiLimitAccount(a)} · ${breakableEmail(a.email)}` : aiLimitAccount(a);

/**
 * The alert's words: the title ("Sua conta Claude · Max · ana@estudio.com chegou ao limite até 18:00") and the line under it ("Ana e
 * Bruno pararam. Troque a IA ou adicione uma conta de backup."). Someone else's account (an administrator's view of
 * one that serves everyone) asks only for another AI: the backup order is its owner's.
 */
export function aiLimitWords(t: TFunction, locale: string, a: AiLimit, now = new Date()) {
  const account = aiLimitTitleAccount(a);
  const until = a.until && Date.parse(a.until) > now.getTime() ? aiLimitWhen(locale, a.until, now) : null;
  const key = a.mine ? (until ? "titleUntil" : "title") : until ? "titleSharedUntil" : "titleShared";
  const title = t(`aiLimit.${key}`, { account, when: until ?? "" });
  const names = namesText(
    t,
    a.agents.map((x) => x.name),
    2,
  );
  const stopped = t("aiLimit.stopped", { count: a.agents.length, names });
  const ask = t(a.mine ? "aiLimit.ask" : "aiLimit.askShared");
  return { title, sub: t("common.joinSentences", { a: stopped, b: ask }) };
}

/** "Trocar a IA": one agent opens its change at once; several open the panel where each has its own. */
export const changeAiAgent = (a: Pick<AiLimit, "agents">): string | null =>
  a.agents.length === 1 ? (a.agents[0]?.id ?? null) : null;

/**
 * The backup's way: `use` makes the account the viewer already has the backup in one click, `add` connects a new one,
 * null for someone else's account (its backup order is its owner's).
 */
export const backupWay = (a: Pick<AiLimit, "mine" | "backup">): "use" | "add" | null =>
  !a.mine ? null : a.backup ? "use" : "add";
