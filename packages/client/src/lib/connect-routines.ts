import { CONNECTION_TEMPLATES } from "@dougbot/ui/proactivity";
import type { TFunction } from "i18next";
import type { Agent, ApiRule, ConnectorDef, CustomServer, Routine, RoutineInput } from "../api/types";
import { createsRoutinesFor } from "./audience";
import {
  everyDay,
  ROUTINE_TEMPLATES,
  type RoutineTemplateItem,
  type TemplateRule,
  templateRule,
  weekdays,
  weekly,
} from "./routine-templates";
import { reviewToolsOf } from "./tool-review";

/**
 * The routine an app brings when it is connected (ADR 0242): connecting ends with it already on, one per account, so a
 * person sees an agent work on what they just connected without setting anything up. Its words, instructions and
 * report are its template's in New routine (`ROUTINE_TEMPLATES`); it runs on a schedule (never on every email: a
 * mail event costs a provider call each), reports in its creator's DM with the agent, and only speaks with news.
 */
type ScheduleTemplate = Extract<RoutineTemplateItem, { kind: "schedule" }>;

/** The templates apps bring, each with its line in `connectFlow.routine`. */
export type ConnectRoutineKey =
  | "review"
  | Extract<
      ScheduleTemplate["key"],
      "inbox" | "dayPlan" | "failed" | "leads" | "tickets" | "late" | "traffic" | "openPrs" | "errors"
    >;

export interface ConnectRoutine {
  template: ConnectRoutineKey;
  /** Catalog connector ids (having one is enough), or `mailbox` for a connected mailbox (Gmail, Outlook, IMAP). */
  apps: "mailbox" | readonly string[];
  /** When it runs; its template's rule when left out. */
  rule?: TemplateRule;
}

export const CONNECT_ROUTINES: readonly ConnectRoutine[] = /* @__PURE__ */ (() => [
  { template: "inbox", apps: "mailbox", rule: everyDay("08:00") },
  ...Object.entries(CONNECTION_TEMPLATES).map(([key, apps]) => ({
    template: key as keyof typeof CONNECTION_TEMPLATES,
    apps,
    ...(key === "errors" ? { rule: weekdays("09:00", "14:00") } : {}),
  })),
])();

/** Only offer a review if the tools about to be enabled include a read. */
export function reviewApp(t: TFunction, def: ConnectorDef | null, server: CustomServer | null) {
  if (server)
    return !server.toolsError && reviewToolsOf(t, server).some((tool) => tool.level === "read" && !tool.pending)
      ? (def?.id ?? "custom")
      : null;
  if (def?.tools.length && !def.tools.some((tool) => !tool.sensitive && tool.scope.endsWith(".read"))) return null;
  return def?.id ?? null;
}

/** Each readable connection gets a review, even without a dedicated template. */
export function connectRoutineOf(app: string | null | undefined): ConnectRoutine | null {
  if (!app) return null;
  return (
    CONNECT_ROUTINES.find((r) => (r.apps === "mailbox" ? app === "mailbox" : r.apps.includes(app))) ?? {
      template: "review",
      apps: [app],
    }
  );
}

const templateOf = (r: ConnectRoutine) => {
  if (r.template === "review") return { rule: everyDay("08:00") };
  const found = ROUTINE_TEMPLATES.find((t) => t.key === r.template);
  if (found?.kind !== "schedule") throw new Error(`No schedule template "${r.template}"`);
  return found;
};

/** When: the rules a person picks from, the routine's own first. */
const WHEN: readonly TemplateRule[] = /* @__PURE__ */ (() => [
  weekdays("09:00", "14:00"),
  weekdays("09:00"),
  weekdays("10:00"),
  everyDay("08:00"),
  weekly("MO", "09:00"),
])();

function sameList<T>(a: readonly T[] | undefined, b: readonly T[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const sameRule = (a: TemplateRule, b: TemplateRule) =>
  a.freq === b.freq &&
  a.interval === b.interval &&
  sameList(a.times, b.times) &&
  sameList(a.byWeekday, b.byWeekday) &&
  sameList(a.byMonthDay, b.byMonthDay);

export function connectRoutineRules(r: ConnectRoutine): TemplateRule[] {
  const own = r.rule ?? templateOf(r).rule;
  return [own, ...WHEN.filter((w) => !sameRule(w, own))];
}

/** A rule as the pickers and `ruleSentence` read it: from `today` (YYYY-MM-DD), in `timezone`. */
export const connectRule = (rule: TemplateRule, timezone: string, today: string) =>
  templateRule({ rule }, { start: today, timezone });

const plain = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

type Candidate = Pick<Agent, "id" | "name" | "role" | "builtin" | "former" | "canManageRoutines" | "canTalk">;

/**
 * The agents a routine may be made for here: the ones I set up routines for and that answer me (`createsRoutinesFor`,
 * as the server's `createRoutine`), still in the team; the team's right hand last.
 */
export function connectRoutineAgents<A extends Candidate>(agents: readonly A[]): A[] {
  const mine = agents.filter((a) => !a.former && createsRoutinesFor(a));
  return [...mine.filter((a) => a.builtin !== "right_hand"), ...mine.filter((a) => a.builtin === "right_hand")];
}

/** The agent it starts with: the first that may run it (`connectRoutineAgents`); the person picks another there. */
export function suggestedAgent<A extends Candidate>(agents: readonly A[]): A | null {
  return agents[0] ?? null;
}

/** The routine's name, in the person's language: its template's. */
export const connectRoutineName = (t: TFunction, r: ConnectRoutine) => t(`routines.presets.${r.template}.name`);

/** Legacy routines only had a name. New ones keep their identity after a rename. */
export function connectRoutineMade(
  t: TFunction,
  r: ConnectRoutine,
  routines: readonly (Pick<Routine, "name" | "reviewId" | "reviewAi"> & Partial<Pick<Routine, "prompt">>)[],
  reviewId?: string,
  mailbox?: string,
) {
  const name = plain(connectRoutineName(t, r));
  return routines.some((x) => {
    if (x.reviewId && reviewId) return x.reviewId === reviewId && x.reviewAi !== false;
    if (mailbox && !x.prompt?.toLowerCase().includes(mailbox.toLowerCase())) return false;
    return plain(x.name) === name;
  });
}

/** What `POST …/routines` takes: its template's name, instructions and report, in my DM with the agent. */
export function connectRoutineInput(
  t: TFunction,
  r: ConnectRoutine,
  pick: { agentId: string; rule: TemplateRule; timezone: string; today: string; reviewId?: string; mailbox?: string },
): RoutineInput {
  const template = templateOf(r);
  const instructions = t(`routines.presets.${r.template}.prompt`);
  const rule = connectRule(pick.rule, pick.timezone, pick.today);
  const api: ApiRule = {
    freq: rule.freq,
    interval: rule.interval,
    times: rule.times,
    timezone: rule.timezone,
    start: rule.start,
    until: null,
    count: null,
    ...("byWeekday" in rule && rule.byWeekday?.length ? { byWeekday: [...rule.byWeekday] } : {}),
    ...("byMonthDay" in rule && rule.byMonthDay?.length ? { byMonthDay: [...rule.byMonthDay] } : {}),
  };
  return {
    ...(pick.reviewId ? { reviewId: pick.reviewId, reviewAi: true } : {}),
    name: connectRoutineName(t, r),
    agentId: pick.agentId,
    prompt: pick.mailbox
      ? `${instructions} ${t("connectFlow.routine.mailboxOnly", { address: pick.mailbox })}`
      : instructions,
    target: { type: "dm" },
    trigger: { type: "schedule", rule: api },
    report: "report" in template ? template.report : "when_new",
  };
}

/** Today in this device's calendar (YYYY-MM-DD): where a new rule starts. */
export function todayYmd(now = new Date()) {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
