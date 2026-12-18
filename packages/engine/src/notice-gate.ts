import type { Presence } from "@dougbot/adapters";
import { and, type Database, desc, type Executor, eq, inArray, rowsOf, schema, sql } from "@dougbot/db";
import { personLocale } from "./requester";

/**
 * The notice gatekeeper (docs/adr/doug-0204-notice-gatekeeper.md): one arbiter per person for every notice they did
 * not ask for. A source calls `gateNotice` before it speaks and does what it says: stay silent, keep it for the day's
 * summary, say it now, or put a card in the conversation that waits for the person. Pure rules first (`decideNotice`,
 * the quiet hours, a push's expiry), then what reads and writes the person's choices and the `unasked_notices` rows.
 */

const {
  unaskedNotices,
  organizationMembers,
  organizationSettings,
  messages,
  notifications,
  blockActions,
  routines,
  pushDevices,
  channels,
  channelMembers,
} = schema;

export const GATE_OUTCOMES = ["silent", "digest", "now", "approval"] as const;
export type GateOutcome = (typeof GATE_OUTCOMES)[number];

/**
 * What can speak on its own. `digest` is the day's summary itself and `held_push` a push the quiet hours held: neither
 * can be lowered ("Menos disso" sends the others to the summary). `team_watch` (the right hand's word on what stops
 * the team), `team_card` (its "Resumo do dia" and "Semana da equipe" cards) and `routine_alert` (what someone else's
 * routine found) speak through their pushes (`gatePush`, `postFromLodi`).
 */
export const GATE_CATEGORIES = [
  "check_in",
  "sector_card",
  "ronda",
  "learned_offer",
  "media",
  "proposal",
  "team_watch",
  "team_card",
  "routine_alert",
  "digest",
  "held_push",
] as const;
export type GateCategory = (typeof GATE_CATEGORIES)[number];
export const LOWERABLE_CATEGORIES: readonly GateCategory[] = GATE_CATEGORIES.filter(
  (c) => c !== "digest" && c !== "held_push",
);
export const isGateCategory = (value: unknown): value is GateCategory =>
  typeof value === "string" && (GATE_CATEGORIES as readonly string[]).includes(value);

/** With nothing set: quiet from 22:00 to 08:00 in the person's time zone, one interruption a day. */
export const GATE_DEFAULTS = { quietStart: 22 * 60, quietEnd: 8 * 60, perDay: 1 } as const;
/** "Avisos por dia": what a person may choose. */
export const PER_DAY_CHOICES = [1, 2, 3] as const;
export type PerDay = (typeof PER_DAY_CHOICES)[number];
/** Notices of a category in a row with no reaction before the gatekeeper asks about it, once. */
export const UNANSWERED_STREAK = 3;
/** How long the question waits for an answer before its category goes to the summary. */
export const ASK_WAIT_MS = 24 * 3600_000;
/**
 * How long a question waits for the person to open their conversation with the agent it is about; after that, or
 * when that agent is gone, it is asked in their conversation with the right hand.
 */
export const ASK_ROUTE_MS = 2 * 24 * 3600_000;
/** A question never asked in this long is given up: its category goes to the summary, as if left unanswered. */
export const ASK_PENDING_MS = 5 * 24 * 3600_000;
/** The same item again within this is a duplicate. */
export const DUPLICATE_WINDOW_MS = 24 * 3600_000;
/** Kept for a summary that never comes (a workspace without the right hand's ronda) this long, then dropped. */
export const QUEUED_KEPT_MS = 48 * 3600_000;
/** The longest a push provider keeps a push, as before (ADR 0035, 0071). */
export const PUSH_MAX_TTL_SECONDS = 86_400;
/** Lines a summary lists; the rest are counted. */
export const DIGEST_LINES = 8;

/**
 * Pushes that ring during the quiet hours, pre-authorized here and nowhere else: someone using the person's device
 * right now, and their workspace being held or suspended. A new one is a decision for the ADR.
 */
export const CRITICAL_PUSH_KINDS: ReadonlySet<string> = new Set(["device.in_use", "org_standing"]);

/**
 * Where a message says it is a reminder the person set for themselves (§4): `meta.ownReminder` holds their id. Written
 * only where a reminder routine a person created for themselves fires (`executeRoutineRun`), never by anything the
 * server says on its own, so it alone rings through the quiet hours.
 */
export const OWN_REMINDER = "ownReminder";

export interface AskState {
  /** `pending`: to ask in the next conversation opened with `agentId`; `asked`: waiting; `done`: answered. */
  state: "pending" | "asked" | "done";
  at: string;
  agentId?: string | null;
}

export interface GatePrefs {
  quietStart: number;
  quietEnd: number;
  perDay: PerDay;
  /** Categories the person sent to the summary ("Menos disso", or a question about it left unanswered). */
  less: GateCategory[];
  ask: Partial<Record<GateCategory, AskState>>;
}

const minuteOfDay = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value < 1440 ? value : null;

/** The person's stored choices, every value checked: anything else reads as the default. */
export function gatePrefsOf(raw: unknown): GatePrefs {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const perDay = (PER_DAY_CHOICES as readonly unknown[]).includes(r.perDay)
    ? (r.perDay as PerDay)
    : GATE_DEFAULTS.perDay;
  const less = Array.isArray(r.less)
    ? [...new Set(r.less.filter((c): c is GateCategory => isGateCategory(c) && LOWERABLE_CATEGORIES.includes(c)))]
    : [];
  const ask: GatePrefs["ask"] = {};
  if (r.ask && typeof r.ask === "object") {
    for (const [key, value] of Object.entries(r.ask as Record<string, unknown>)) {
      const v = value as Partial<AskState> | null;
      if (!isGateCategory(key) || !v || typeof v.at !== "string") continue;
      if (v.state !== "pending" && v.state !== "asked" && v.state !== "done") continue;
      ask[key] = { state: v.state, at: v.at, agentId: typeof v.agentId === "string" ? v.agentId : null };
    }
  }
  return {
    quietStart: minuteOfDay(r.quietStart) ?? GATE_DEFAULTS.quietStart,
    quietEnd: minuteOfDay(r.quietEnd) ?? GATE_DEFAULTS.quietEnd,
    perDay,
    less,
    ask,
  };
}

// ── Time ─────────────────────────────────────────────────────────────────────

/** Minutes past midnight at `zone` (UTC when it isn't one). */
export function zoneMinutes(zone: string | null | undefined, now: Date): number {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone || "UTC",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now);
    const n = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    return n("hour") * 60 + n("minute");
  } catch {
    return now.getUTCHours() * 60 + now.getUTCMinutes();
  }
}

/** The calendar day at `zone` (`2026-12-17`): what the day's limit counts. */
export function zoneDay(zone: string | null | undefined, now: Date): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: zone || "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/** Whether `minutes` past midnight fall in the quiet hours (which may cross midnight; start = end is none). */
export function inQuiet(prefs: Pick<GatePrefs, "quietStart" | "quietEnd">, minutes: number): boolean {
  const { quietStart: start, quietEnd: end } = prefs;
  if (start === end) return false;
  return start > end ? minutes >= start || minutes < end : minutes >= start && minutes < end;
}

export interface QuietNow {
  quiet: boolean;
  /** When the quiet ends (while quiet) or the next one starts (while not); null without quiet hours. */
  endsAt: Date | null;
  startsAt: Date | null;
}

/** Where `now` stands against the person's quiet hours at `zone`. */
export function quietNow(prefs: Pick<GatePrefs, "quietStart" | "quietEnd">, zone: string, now: Date): QuietNow {
  if (prefs.quietStart === prefs.quietEnd) return { quiet: false, endsAt: null, startsAt: null };
  const m = zoneMinutes(zone, now);
  const into = (target: number) => {
    const minutes = (target - m + 1440) % 1440 || 1440;
    return new Date(now.getTime() + minutes * 60_000 - (now.getTime() % 60_000));
  };
  const quiet = inQuiet(prefs, m);
  return quiet
    ? { quiet, endsAt: into(prefs.quietEnd), startsAt: null }
    : { quiet, endsAt: null, startsAt: into(prefs.quietStart) };
}

/**
 * How long a push provider may keep a push (§4): never past the start of the person's next quiet hours, nor past the
 * notice's own validity, nor past a day. A push allowed during the quiet (`throughQuiet`: the person's own reminder,
 * something critical) isn't bound by the quiet's start. 0: deliver now or never.
 */
export function pushTtlSeconds(input: {
  now: Date;
  quiet: QuietNow;
  validUntil?: Date | null;
  max?: number;
  throughQuiet?: boolean;
}): number {
  const limits = [(input.max ?? PUSH_MAX_TTL_SECONDS) * 1000];
  if (!input.throughQuiet && !input.quiet.quiet && input.quiet.startsAt)
    limits.push(input.quiet.startsAt.getTime() - input.now.getTime());
  if (input.validUntil) limits.push(input.validUntil.getTime() - input.now.getTime());
  return Math.max(0, Math.floor(Math.min(...limits) / 1000));
}

// ── The rule ─────────────────────────────────────────────────────────────────

export interface DecideInput {
  /** What the source thinks it deserves; null: it couldn't tell (its judge failed, or it has none). */
  wanted: GateOutcome | null;
  /** Saying it now would ring the person's devices. */
  rings: boolean;
  critical: boolean;
  quiet: boolean;
  /** The person said "Agora não" to this very item. */
  dismissed: boolean;
  /** The same item already went out or waits. */
  duplicate: boolean;
  /** Its category goes to the summary. */
  lowered: boolean;
  /** No longer true. */
  expired: boolean;
  /** Interruptions already today, and how many the person allows. */
  ringsToday: number;
  perDay: number;
  /** Whether it can be said in a summary at all (a GIF can't). */
  digestable: boolean;
}

export type GateReason =
  | "expired"
  | "dismissed"
  | "duplicate"
  | "source"
  | "unsure"
  | "lowered"
  | "critical"
  | "quiet"
  | "limit"
  | "ok";

/**
 * The four ways out (§2–§5), in this order: what is no longer true, was dismissed or already said is silent; what the
 * source wants silent stays so; what nobody could judge, or whose category was lowered, goes to the summary; a card
 * that waits for the person's decision goes in as one; the critical rings; during the quiet hours or past the day's interruptions, the summary. A summary for
 * what can't be summed up is silence. `held`: kept for a second look when the quiet hours end.
 */
export function decideNotice(i: DecideInput): { outcome: GateOutcome; reason: GateReason; held: boolean } {
  const pick = (outcome: GateOutcome, reason: GateReason, held = false) =>
    outcome === "digest" && !i.digestable
      ? { outcome: "silent" as const, reason, held: false }
      : { outcome, reason, held };
  if (i.expired) return pick("silent", "expired");
  if (i.dismissed) return pick("silent", "dismissed");
  if (i.duplicate) return pick("silent", "duplicate");
  if (i.wanted === "silent") return pick("silent", "source");
  if (i.wanted === null) return pick("digest", "unsure");
  if (i.lowered) return pick("digest", "lowered");
  if (i.wanted === "approval") return pick("approval", "source");
  if (i.wanted === "digest") return pick("digest", "source");
  if (i.critical) return pick("now", "critical");
  if (i.quiet) return pick("digest", "quiet", true);
  if (i.rings && i.ringsToday >= i.perDay) return pick("digest", "limit");
  return pick("now", "ok");
}

// ── The person ───────────────────────────────────────────────────────────────

/** The person's time zone in the workspace: theirs, else the workspace's, else UTC (one that isn't a zone too). */
export async function personZone(db: Executor, orgId: string, userId: string): Promise<string> {
  const [row] = await db
    .select({ own: organizationMembers.timezone, org: organizationSettings.timezone })
    .from(organizationMembers)
    .leftJoin(organizationSettings, eq(organizationSettings.orgId, organizationMembers.orgId))
    .where(and(eq(organizationMembers.orgId, orgId), eq(organizationMembers.userId, userId)));
  const zone = row?.own || row?.org || "UTC";
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return zone;
  } catch {
    return "UTC";
  }
}

export async function readGatePrefs(db: Executor, orgId: string, userId: string): Promise<GatePrefs> {
  const [row] = await db
    .select({ gate: organizationMembers.noticeGate })
    .from(organizationMembers)
    .where(and(eq(organizationMembers.orgId, orgId), eq(organizationMembers.userId, userId)));
  return gatePrefsOf(row?.gate);
}

/** Writes the person's choices back, checked again. */
export async function writeGatePrefs(db: Executor, orgId: string, userId: string, prefs: GatePrefs): Promise<void> {
  const clean = gatePrefsOf(prefs);
  await db
    .update(organizationMembers)
    .set({ noticeGate: clean as unknown as Record<string, unknown> })
    .where(and(eq(organizationMembers.orgId, orgId), eq(organizationMembers.userId, userId)));
}

/** What "Não incomodar" and "Avisos por dia" show: minutes as `HH:MM`. */
export interface GateSettingsView {
  quietStart: string;
  quietEnd: string;
  perDay: PerDay;
}

export const hhmm = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** `HH:MM` as minutes past midnight, or null. */
export function minutesOf(text: string): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

export const gateSettingsView = (prefs: GatePrefs): GateSettingsView => ({
  quietStart: hhmm(prefs.quietStart),
  quietEnd: hhmm(prefs.quietEnd),
  perDay: prefs.perDay,
});

/** Changes the quiet hours and the day's interruptions; what isn't given stays. */
export async function setGateSettings(
  db: Database,
  orgId: string,
  userId: string,
  input: { quietStart?: string; quietEnd?: string; perDay?: number },
): Promise<GateSettingsView> {
  const prefs = await readGatePrefs(db, orgId, userId);
  if (input.quietStart !== undefined) prefs.quietStart = minutesOf(input.quietStart) ?? prefs.quietStart;
  if (input.quietEnd !== undefined) prefs.quietEnd = minutesOf(input.quietEnd) ?? prefs.quietEnd;
  if (input.perDay !== undefined && (PER_DAY_CHOICES as readonly number[]).includes(input.perDay))
    prefs.perDay = input.perDay as PerDay;
  await writeGatePrefs(db, orgId, userId, prefs);
  return gateSettingsView(prefs);
}

// ── Gating ───────────────────────────────────────────────────────────────────

/**
 * Who has the app open (a realtime connection), set at boot (`setNoticePresence`); null reads as nobody. The server's
 * `Presence`, the same that tells the workspace who is online (`announcePresence`, ADR 0084).
 */
let noticePresence: Pick<Presence, "online"> | null = null;

/** The server's presence, which tells the gatekeeper who has the app open. */
export function setNoticePresence(presence: Pick<Presence, "online"> | null): void {
  noticePresence = presence;
}

/** Whether the person has the app open in this workspace as far as the presence says (unreadable: not known open). */
async function appOpen(orgId: string, userId: string): Promise<boolean> {
  if (!noticePresence) return false;
  try {
    return (await noticePresence.online(orgId)).includes(userId);
  } catch {
    return false;
  }
}

/** Whether the person has a phone or a browser registered for pushes. */
async function hasPushDevice(db: Executor, userId: string): Promise<boolean> {
  const [device] = await db
    .select({ id: pushDevices.id })
    .from(pushDevices)
    .where(eq(pushDevices.userId, userId))
    .limit(1);
  return !!device;
}

/**
 * How a notice said now reaches the person (§3). A message in the conversation (`via` `chat`: a check-in, a sector
 * card, an offer, a ronda) is something they will read: `chat`, always counted. A notification alone (`via`
 * `notification`, `gatePush`) only when it does ring: the app open (`app`, its banner), or a push on its way to a
 * device (`sending`, settled by the push: `noticePushSent`); a merge that pushes nothing with the app closed, or no
 * device, reaches nobody (`none`). Having a device is not a push delivered. Where the presence is one process's and the
 * app is open on another replica, that replica's socket says so when it shows the banner (`noticeBannerShown`).
 */
async function reachOf(
  db: Executor,
  input: Pick<GateInput, "orgId" | "userId" | "via" | "pushes">,
): Promise<"chat" | "app" | "sending" | "none"> {
  if (input.via !== "notification") return "chat";
  if (await appOpen(input.orgId, input.userId)) return "app";
  return input.pushes !== false && (await hasPushDevice(db, input.userId)) ? "sending" : "none";
}

export interface GateInput {
  orgId: string;
  userId: string;
  /** The part of the server that wants to speak (`instinct_check_in`, `sector_cards`, `ronda`…). */
  source: string;
  /**
   * How it is said (§3): `chat` (default), a message in the person's conversation; `notification`, only a notification
   * (`gatePush`), whose banner or push must actually ring for it to count.
   */
  via?: "chat" | "notification";
  /** A notification: whether a push goes out for this version (a merge into an open row pushes nothing). */
  pushes?: boolean;
  category: GateCategory;
  /** The item itself: the same key is the same thing ("Agora não", duplicates). */
  key: string;
  wanted: GateOutcome | null;
  /** Saying it now rings the person's devices; default: when it is wanted now. */
  rings?: boolean;
  critical?: boolean;
  /** Can be said in a summary (default true). */
  digestable?: boolean;
  /** Its line in the day's summary. */
  summary?: string;
  /** Until when it is worth saying now: past it, it is silent. */
  validUntil?: Date | null;
  /**
   * Until when its line is still worth the summary, when it goes there (default `validUntil`); null: until the next
   * summary takes it (at most `QUEUED_KEPT_MS`). A check-in's window to interrupt is not its question's life.
   */
  digestValidUntil?: Date | null;
  /** The notification its push says (`gatePush`): the person's reading, finishing or deciding it is their reaction. */
  notificationId?: string | null;
  agentId?: string | null;
  channelId?: string | null;
  /**
   * The thread a check-in's question lives in (its run's thread, or the question's own replies): an answer there takes
   * it out of the summary (`pendingDigest`), a word anywhere else in a shared channel doesn't.
   */
  threadId?: string | null;
  /** A check-in's question: the person's next word at the top of its channel, nobody else in between, answers it. */
  questionId?: string | null;
  now?: Date;
}

export interface GateDecision {
  id: string;
  outcome: GateOutcome;
  reason: GateReason;
  held: boolean;
}

/**
 * Where a message says the gatekeeper kept it for the summary (doug-0204 §2): it is in the conversation, and it
 * notifies nobody (`quietForPeople`).
 */
export const HELD_FOR_SUMMARY = "heldForSummary";

/**
 * Interruptions today, critical aside (§3): every message said in the conversation, and the notifications that rang
 * (a banner the open app showed, a push a device took) or whose push is on its way (`sending`, until it settles). A
 * notification that reached nobody (`unreached`) or whose push no device confirmed (`uncertain`) interrupted no one.
 */
async function ringsOn(db: Executor, orgId: string, userId: string, day: string): Promise<number> {
  const [row] = rowsOf<{ n: number }>(
    await db.execute(sql`select count(*)::int as n from ${unaskedNotices}
      where org_id = ${orgId}::uuid and user_id = ${userId} and day = ${day}
        and outcome = 'now' and rings and not critical and status in ('delivered', 'sending')`),
  );
  return row?.n ?? 0;
}

/**
 * Settles the person's questions (§5), in place: one asked and left a day unanswered, or one still waiting to be asked
 * after `ASK_PENDING_MS`, sends its category to the summary. Whether anything changed.
 */
export function settleAsks(prefs: GatePrefs, now: Date): boolean {
  let changed = false;
  for (const category of LOWERABLE_CATEGORIES) {
    const ask = prefs.ask[category];
    if (!ask) continue;
    const age = now.getTime() - Date.parse(ask.at);
    const over = (ask.state === "asked" && age >= ASK_WAIT_MS) || (ask.state === "pending" && age >= ASK_PENDING_MS);
    if (!over) continue;
    if (!prefs.less.includes(category)) prefs.less.push(category);
    prefs.ask[category] = { ...ask, state: "done", at: now.toISOString() };
    changed = true;
  }
  return changed;
}

/**
 * The last `UNANSWERED_STREAK` notices of a category the person saw arrive (`delivered`: a message in the conversation,
 * a banner or a push that rang; an unreached, uncertain or still-sending one is not, §3), and whether each got a reaction (§5): any press on it ("Agora não", "Menos disso", a
 * card's own button or its "Abrir", `reaction`; for a push, reading, finishing, snoozing or deciding that very
 * notification, `noticePushReacted`), a button of its cards that ran (`block_actions` done by the person), or the
 * person writing in that conversation after it. Only none of these is "no reaction": clearing the whole inbox at once
 * ("Marcar tudo como lido", "Concluir todas") reacts to nothing in particular.
 */
async function unansweredStreak(db: Executor, orgId: string, userId: string, category: GateCategory) {
  const rows = rowsOf<{ agent_id: string | null; reacted: boolean }>(
    await db.execute(sql`select n.agent_id,
        (n.reaction is not null
          or exists (
            select 1 from ${messages} m
            where m.org_id = n.org_id and m.channel_id = n.channel_id and m.author_user_id = n.user_id
              and m.created_at > n.created_at and m.deleted_at is null)
          or exists (
            select 1 from ${blockActions} b
            where b.org_id = n.org_id and b.done_by_user_id = n.user_id and b.done_at is not null
              and (n.refs -> 'artifactIds') @> jsonb_build_array(b.artifact_id::text))) as reacted
      from ${unaskedNotices} n
      where n.org_id = ${orgId}::uuid and n.user_id = ${userId} and n.category = ${category}
        and n.outcome in ('now', 'approval') and n.status = 'delivered'
      order by n.created_at desc
      limit ${UNANSWERED_STREAK}`),
  );
  return rows.length === UNANSWERED_STREAK && rows.every((r) => !r.reacted)
    ? { agentId: rows[0]?.agent_id ?? null }
    : null;
}

/**
 * The gatekeeper's verdict for one notice (§1–§6), recorded as a row of `unasked_notices` under a lock per person, so
 * two sources at once can't both take the day's last interruption. The source does what it says: `now` and
 * `approval` are said by the caller (then `noticeSaid`), `digest` waits for the day's summary (`takeDigest`),
 * `silent` is never said. Three of a category in a row with no reaction queue the one question about it
 * (`askOnceOnOpen`); a question left a day unanswered lowers the category.
 */
export async function gateNotice(db: Executor, input: GateInput): Promise<GateDecision> {
  const now = input.now ?? new Date();
  const lock = `notice_gate:${input.orgId}:${input.userId}`;
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lock}))`);
    const prefs = await readGatePrefs(tx, input.orgId, input.userId);
    const zone = await personZone(tx, input.orgId, input.userId);
    const day = zoneDay(zone, now);
    const quiet = quietNow(prefs, zone, now).quiet;
    // A question nobody answered in a day, or never asked in `ASK_PENDING_MS`: its category goes to the summary (§5).
    let changed = settleAsks(prefs, now);
    const lowered = prefs.less.includes(input.category);
    const [seen] = rowsOf<{ dismissed: boolean; duplicate: boolean }>(
      await tx.execute(sql`select
          coalesce(bool_or(reaction = 'not_now'), false) as dismissed,
          coalesce(bool_or(outcome <> 'silent' and status <> 'dropped'
            and created_at > ${new Date(now.getTime() - DUPLICATE_WINDOW_MS)}), false) as duplicate
        from ${unaskedNotices}
        where org_id = ${input.orgId}::uuid and user_id = ${input.userId}
          and category = ${input.category} and item_key = ${input.key}`),
    );
    const rings = input.rings ?? input.wanted === "now";
    const critical = input.critical === true;
    const decision = decideNotice({
      wanted: input.wanted,
      rings,
      critical,
      quiet,
      dismissed: seen?.dismissed ?? false,
      duplicate: seen?.duplicate ?? false,
      lowered,
      expired: !!input.validUntil && input.validUntil.getTime() <= now.getTime(),
      ringsToday: rings ? await ringsOn(tx, input.orgId, input.userId, day) : 0,
      perDay: prefs.perDay,
      digestable: input.digestable !== false,
    });
    // Three in a row and no reaction: ask once, in the next conversation with that agent (§5).
    if ((decision.outcome === "now" || decision.outcome === "approval") && !prefs.ask[input.category] && !lowered) {
      const streak = await unansweredStreak(tx, input.orgId, input.userId, input.category);
      if (streak) {
        prefs.ask[input.category] = {
          state: "pending",
          at: now.toISOString(),
          agentId: streak.agentId ?? input.agentId ?? null,
        };
        changed = true;
      }
    }
    if (changed) await writeGatePrefs(tx, input.orgId, input.userId, prefs);
    // How it reaches the person (§3): a message in the conversation always, and counts; a notification only when its
    // banner shows in an open app or its push leaves for a device (`sending` until the push says).
    const reach = decision.outcome === "now" && rings && !critical ? await reachOf(tx, input) : null;
    const status =
      decision.outcome === "silent"
        ? "dropped"
        : decision.outcome === "digest"
          ? decision.held
            ? "held"
            : "queued"
          : reach === "none"
            ? "unreached"
            : reach === "sending"
              ? "sending"
              : "delivered";
    const refs = {
      ...(input.notificationId ? { notificationId: input.notificationId } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.questionId ? { questionId: input.questionId } : {}),
      ...(reach === "chat" || reach === "app" ? { reach } : reach === "sending" ? { reach: "device" as const } : {}),
    };
    // Kept for the summary, it lives as long as its line is worth it, never shorter than the next summary when the
    // source says so (§3): nothing waits for a summary only to expire before one comes.
    const validUntil =
      decision.outcome === "digest" && input.digestValidUntil !== undefined
        ? input.digestValidUntil
        : (input.validUntil ?? null);
    const [row] = await tx
      .insert(unaskedNotices)
      .values({
        orgId: input.orgId,
        userId: input.userId,
        source: input.source,
        category: input.category,
        itemKey: input.key.slice(0, 300),
        wanted: input.wanted,
        outcome: decision.outcome,
        reason: decision.reason,
        rings: decision.outcome === "now" && rings,
        critical,
        status,
        day,
        summary: (input.summary ?? "").replace(/\s+/g, " ").trim().slice(0, 280),
        agentId: input.agentId ?? null,
        channelId: input.channelId ?? null,
        refs,
        validUntil,
        createdAt: now,
        settledAt: status === "dropped" ? now : null,
      })
      .returning({ id: unaskedNotices.id });
    return { id: row?.id ?? "", ...decision };
  });
}

/** The notice was said: the message and cards that carry it (how a push and a press find the row). */
export async function noticeSaid(
  db: Executor,
  id: string,
  refs: { messageId?: string | null; channelId?: string | null; artifactIds?: string[] },
  now = new Date(),
): Promise<void> {
  if (!id) return;
  await db
    .update(unaskedNotices)
    .set({
      ...(refs.messageId ? { messageId: refs.messageId } : {}),
      ...(refs.channelId ? { channelId: refs.channelId } : {}),
      ...(refs.artifactIds?.length
        ? { refs: sql`${unaskedNotices.refs} || ${JSON.stringify({ artifactIds: refs.artifactIds })}::jsonb` }
        : {}),
      settledAt: now,
    })
    .where(eq(unaskedNotices.id, id));
}

/** The source didn't say it after all (it found nothing to say, or failed): never counted. */
export async function noticeDropped(db: Executor, id: string, now = new Date()): Promise<void> {
  if (!id) return;
  await db.update(unaskedNotices).set({ status: "dropped", settledAt: now }).where(eq(unaskedNotices.id, id));
}

/** The row of a notice said by `messageId` to `userId`, if it was gated. */
export async function noticeOfMessage(db: Executor, orgId: string, userId: string, messageId: string) {
  const [row] = await db
    .select()
    .from(unaskedNotices)
    .where(
      and(eq(unaskedNotices.orgId, orgId), eq(unaskedNotices.userId, userId), eq(unaskedNotices.messageId, messageId)),
    )
    .orderBy(desc(unaskedNotices.createdAt))
    .limit(1);
  return row ?? null;
}

/** Where a message says its push wasn't confirmed by any device (§6): the apps show a discreet mark on it. */
export const NOTICE_UNCERTAIN = "noticeUncertain";

/**
 * Its push wasn't confirmed by the provider (§6), and that is all: nothing is sent again, nor elsewhere, and the
 * message that said it carries `meta.noticeUncertain`, which the apps show as a discreet mark. A notification alone
 * (`sending`) reached nobody: `uncertain`, and it gives the day's interruption back. A message in the conversation was
 * said all the same (`reach` `chat`): it stays `delivered`, counted, with `refs.pushUncertain`. One the open app
 * already showed as it was decided (`reach` `app`) reached the person: it stays said.
 */
export async function noticeUncertain(db: Executor, id: string, now = new Date()): Promise<void> {
  const chat = sql`${unaskedNotices.refs} ->> 'reach' = 'chat'`;
  const [row] = await db
    .update(unaskedNotices)
    .set({
      status: sql`case when ${chat} then ${unaskedNotices.status} else 'uncertain' end`,
      refs: sql`case when ${chat} then ${unaskedNotices.refs} || '{"pushUncertain": true}'::jsonb else ${unaskedNotices.refs} end`,
      settledAt: now,
    })
    .where(
      and(
        eq(unaskedNotices.id, id),
        inArray(unaskedNotices.status, ["delivered", "sending"]),
        sql`${unaskedNotices.refs} ->> 'reach' is distinct from 'app'`,
      ),
    )
    .returning({ orgId: unaskedNotices.orgId, messageId: unaskedNotices.messageId });
  if (!row?.messageId) return;
  await db
    .update(messages)
    .set({ meta: sql`${messages.meta} || jsonb_build_object(${NOTICE_UNCERTAIN}::text, true)` })
    .where(and(eq(messages.orgId, row.orgId), eq(messages.id, row.messageId)));
}

/** A push on its way (`sending`) longer than this never went: it reached nobody (the sweep settles it). */
export const SENDING_KEPT_MS = 3600_000;

/**
 * What became of the push of a notification the gatekeeper let through (§3): a device took it (`delivered`, it rang),
 * or none did, since nothing was there to send to or it was no longer worth it (`unreached`, the day's interruption
 * given back). Only a version still on its way (`sending`); `key`: that version (`pushVersionKey`), else every one.
 */
export async function noticePushSent(
  db: Executor,
  notificationId: string,
  key: string | null,
  sent: boolean,
  now = new Date(),
): Promise<void> {
  await db
    .update(unaskedNotices)
    .set({ status: sent ? "delivered" : "unreached", settledAt: now })
    .where(
      and(
        // A push that did go out rang even when it came past `SENDING_KEPT_MS` and the sweep had given its place back
        // (a stopped worker, a full outbox): it is counted then too. One that didn't only closes what still waits.
        sent ? inArray(unaskedNotices.status, ["sending", "unreached"]) : eq(unaskedNotices.status, "sending"),
        sql`${unaskedNotices.refs} ->> 'notificationId' = ${notificationId}`,
        key ? eq(unaskedNotices.itemKey, key) : undefined,
      ),
    );
}

/**
 * The banner of a notification the gatekeeper let through was shown by an open app (§3): the socket that delivered it
 * says so (`notification.upserted` with `alert` and its `noticeId`, `realtime/ws.ts`), on whichever replica holds it.
 * One that read as reaching nobody (the presence didn't see the app open there) or whose push was still on its way
 * rang after all: `delivered`, by the app, and counted.
 */
export async function noticeBannerShown(
  db: Executor,
  orgId: string,
  userId: string,
  noticeId: string,
  now = new Date(),
): Promise<void> {
  await db
    .update(unaskedNotices)
    .set({
      status: "delivered",
      refs: sql`${unaskedNotices.refs} || '{"reach": "app"}'::jsonb`,
      settledAt: now,
    })
    .where(
      and(
        eq(unaskedNotices.id, noticeId),
        eq(unaskedNotices.orgId, orgId),
        eq(unaskedNotices.userId, userId),
        inArray(unaskedNotices.status, ["unreached", "sending"]),
      ),
    );
}

// ── Reactions ────────────────────────────────────────────────────────────────

/**
 * How the person reacted to a gated card (§5, §6): `not_now` ("Agora não": that item only, its key silent from then
 * on), `less` ("Menos disso" on it), `acted` (any other button of the card ran), `opened` (its "Abrir"). A press after
 * "Agora não" or "Menos disso" never takes their place; `not_now` always wins. Returns whether a gated notice carried
 * the card.
 */
export type NoticeReaction = "not_now" | "less" | "acted" | "opened";

export async function noticeReacted(
  db: Executor,
  userId: string,
  orgId: string,
  artifactId: string,
  reaction: NoticeReaction,
  now = new Date(),
): Promise<boolean> {
  const rows = await db
    .update(unaskedNotices)
    .set({ reaction, reactedAt: now })
    .where(
      and(
        eq(unaskedNotices.orgId, orgId),
        eq(unaskedNotices.userId, userId),
        sql`(${unaskedNotices.refs} -> 'artifactIds') @> jsonb_build_array(${artifactId}::text)`,
        reaction === "not_now"
          ? sql`true`
          : reaction === "less"
            ? sql`${unaskedNotices.reaction} is distinct from 'not_now'`
            : sql`${unaskedNotices.reaction} is null`,
      ),
    )
    .returning({ id: unaskedNotices.id });
  return rows.length > 0;
}

/**
 * The person dealt with the notification an unasked push said (§5): read or opened it (`opened`), finished, snoozed or
 * decided it (`acted`). Their reaction to every gated notice it carried that has none yet.
 */
export async function noticePushReacted(
  db: Executor,
  orgId: string,
  userId: string,
  notificationIds: readonly string[],
  reaction: "opened" | "acted",
  now = new Date(),
): Promise<void> {
  if (notificationIds.length === 0) return;
  await db
    .update(unaskedNotices)
    .set({ reaction, reactedAt: now })
    .where(
      and(
        eq(unaskedNotices.orgId, orgId),
        eq(unaskedNotices.userId, userId),
        inArray(sql`${unaskedNotices.refs} ->> 'notificationId'`, [...notificationIds]),
        sql`${unaskedNotices.reaction} is null`,
      ),
    );
}

/** "Agora não" on a card the gatekeeper let through: that item only (§5). */
export const noticeNotNow = (db: Executor, userId: string, orgId: string, artifactId: string, now = new Date()) =>
  noticeReacted(db, userId, orgId, artifactId, "not_now", now);

/**
 * "Menos disso" (§5): the whole category goes to the summary for this person. Also the answer "só no resumo" to the
 * question about it. The latest notice of it records the reaction.
 */
export async function lowerCategory(
  db: Database,
  userId: string,
  orgId: string,
  category: GateCategory,
  now = new Date(),
): Promise<void> {
  if (!LOWERABLE_CATEGORIES.includes(category)) return;
  const prefs = await readGatePrefs(db, orgId, userId);
  if (!prefs.less.includes(category)) prefs.less.push(category);
  const ask = prefs.ask[category];
  if (ask) prefs.ask[category] = { ...ask, state: "done", at: now.toISOString() };
  await writeGatePrefs(db, orgId, userId, prefs);
  await reactToLatest(db, userId, orgId, category, "less", now);
}

/** "Continuar avisando", the answer to the question: the category stays as it is, and is never asked about again. */
export async function keepCategory(
  db: Database,
  userId: string,
  orgId: string,
  category: GateCategory,
  now = new Date(),
): Promise<void> {
  const prefs = await readGatePrefs(db, orgId, userId);
  prefs.less = prefs.less.filter((c) => c !== category);
  prefs.ask[category] = { state: "done", at: now.toISOString(), agentId: prefs.ask[category]?.agentId ?? null };
  await writeGatePrefs(db, orgId, userId, prefs);
  await reactToLatest(db, userId, orgId, category, "kept", now);
}

async function reactToLatest(
  db: Executor,
  userId: string,
  orgId: string,
  category: GateCategory,
  reaction: "less" | "kept",
  now: Date,
) {
  await db.execute(sql`update ${unaskedNotices} set reaction = ${reaction}, reacted_at = ${now}
    where id in (select id from ${unaskedNotices}
      where org_id = ${orgId}::uuid and user_id = ${userId} and category = ${category}
        and reaction is null and outcome <> 'silent'
      order by created_at desc limit ${UNANSWERED_STREAK})`);
}

// ── The quiet's end and the summary ──────────────────────────────────────────

/** People whose held notices the sweep reads at once; it goes on, page after page, until it has read everyone. */
export const SWEEP_PAGE = 500;

/**
 * One person's notices held by their quiet hours, looked at again once the quiet is over (§4): what stopped being true
 * (`valid_until`; a held push whose notification was read, done or is gone) is dropped, the rest is queued for the
 * summary. Nothing while the quiet goes on. Called by the sweep and by the summary itself, so what the night held is
 * in the morning's summary whenever it is made.
 */
export async function releaseHeld(
  db: Executor,
  orgId: string,
  userId: string,
  now = new Date(),
): Promise<{ queued: number; dropped: number }> {
  const prefs = await readGatePrefs(db, orgId, userId);
  const zone = await personZone(db, orgId, userId);
  if (quietNow(prefs, zone, now).quiet) return { queued: 0, dropped: 0 };
  const gone = await db.execute(sql`update ${unaskedNotices} n set status = 'dropped', settled_at = ${now}
    where n.org_id = ${orgId}::uuid and n.user_id = ${userId} and n.status = 'held'
      and ((n.valid_until is not null and n.valid_until <= ${now})
        or (n.category = 'held_push' and not exists (
          select 1 from ${notifications} x
          where x.id::text = n.item_key and x.read_at is null and x.done_at is null)))
    returning n.id`);
  const kept = await db.execute(sql`update ${unaskedNotices} set status = 'queued'
    where org_id = ${orgId}::uuid and user_id = ${userId} and status = 'held'
    returning id`);
  return { queued: rowsOf(kept).length, dropped: rowsOf(gone).length };
}

/**
 * The workers' `noticeGate` tick (§4): every person with notices held by their quiet hours, in order and a page at a
 * time so nobody is left out however many are still quiet, has them looked at again (`releaseHeld`). Queued notices
 * past their validity, or older than `QUEUED_KEPT_MS`, are dropped, and a push on its way past `SENDING_KEPT_MS` never
 * went (`unreached`). Never sends anything.
 */
export async function sweepNoticeGate(
  db: Database,
  now = new Date(),
  pageSize = SWEEP_PAGE,
): Promise<{ queued: number; dropped: number }> {
  let queued = 0;
  let dropped = 0;
  let after: { org_id: string; user_id: string } | null = null;
  for (;;) {
    const page: { org_id: string; user_id: string }[] = rowsOf<{ org_id: string; user_id: string }>(
      await db.execute(sql`select distinct org_id, user_id from ${unaskedNotices}
        where status = 'held'
          ${after ? sql`and (org_id, user_id) > (${after.org_id}::uuid, ${after.user_id})` : sql``}
        order by org_id, user_id
        limit ${pageSize}`),
    );
    for (const person of page) {
      const done = await releaseHeld(db, person.org_id, person.user_id, now);
      queued += done.queued;
      dropped += done.dropped;
    }
    if (page.length < pageSize) break;
    after = page[page.length - 1] ?? null;
  }
  const stale = await db.execute(sql`update ${unaskedNotices} set status = 'dropped', settled_at = ${now}
    where status = 'queued'
      and ((valid_until is not null and valid_until <= ${now}) or created_at < ${new Date(now.getTime() - QUEUED_KEPT_MS)})
    returning id`);
  dropped += rowsOf(stale).length;
  // A push that never left (its job gone, its sender off): it reached nobody, and holds no interruption (§3).
  await db.execute(sql`update ${unaskedNotices} set status = 'unreached', settled_at = ${now}
    where status = 'sending' and created_at < ${new Date(now.getTime() - SENDING_KEPT_MS)}`);
  return { queued, dropped };
}

export interface Digest {
  /** The rows it takes (to mark `digested` once said). */
  ids: string[];
  /** One line each, the latest first, at most `DIGEST_LINES`. */
  lines: string[];
  /** Lines past `DIGEST_LINES`. */
  more: number;
  /** Pushes the quiet hours held whose notifications still wait in the inbox. */
  heldPushes: number;
}

/**
 * What waits for the person's summary in this workspace (§3): still true, queued, not yet said. What their quiet hours
 * held is looked at first (`releaseHeld`), so it is here as soon as the quiet is over, not a tick later.
 */
export async function pendingDigest(db: Executor, orgId: string, userId: string, now = new Date()): Promise<Digest> {
  await releaseHeld(db, orgId, userId, now);
  // A check-in's question kept for the summary lives until a summary takes it (§3), unless the person answered it
  // meanwhile (§5): in their one-to-one conversation with the agent, any word after it; where it was asked (a channel
  // or a group conversation), a reply in its thread, a mention of the agent, or their first word at the top right
  // after the question with nobody speaking in between. Anything else they say there is not an answer, and never
  // takes the question away unsaid. The question is `refs.questionId`, else the agent's own top message its thread is.
  await db.execute(sql`update ${unaskedNotices} n set status = 'dropped', settled_at = ${now}
    where n.org_id = ${orgId}::uuid and n.user_id = ${userId} and n.status = 'queued' and n.category = 'check_in'
      and exists (
        select 1 from ${messages} m
        where m.org_id = n.org_id and m.author_user_id = n.user_id
          and m.created_at > n.created_at and m.deleted_at is null
          and ((n.agent_id is not null and exists (
                select 1 from ${channels} c
                where c.org_id = n.org_id and c.id = m.channel_id and c.kind = 'dm'
                  and exists (select 1 from ${channelMembers} cm where cm.channel_id = c.id and cm.agent_id = n.agent_id)
                  and exists (select 1 from ${channelMembers} cm where cm.channel_id = c.id and cm.user_id = n.user_id)
                  and (select count(*) from ${channelMembers} cm where cm.channel_id = c.id) = 2))
            or (m.channel_id = n.channel_id and (
              m.thread_id::text = n.refs ->> 'threadId'
              or (n.agent_id is not null and n.agent_id = any(m.mentioned_agent_ids))
              or (m.thread_id is null and exists (
                select 1 from ${messages} q
                where q.org_id = n.org_id and q.channel_id = n.channel_id and q.thread_id is null
                  and q.created_at < m.created_at
                  and (q.id::text = n.refs ->> 'questionId'
                    or (n.refs ->> 'questionId' is null and q.id::text = n.refs ->> 'threadId'
                      and q.author_agent_id = n.agent_id))
                  and not exists (
                    select 1 from ${messages} x
                    where x.org_id = n.org_id and x.channel_id = n.channel_id and x.thread_id is null
                      and x.deleted_at is null and x.id <> m.id
                      and x.created_at > q.created_at and x.created_at < m.created_at)))))))`);
  const rows = await db
    .select({
      id: unaskedNotices.id,
      category: unaskedNotices.category,
      summary: unaskedNotices.summary,
      itemKey: unaskedNotices.itemKey,
    })
    .from(unaskedNotices)
    .where(
      and(
        eq(unaskedNotices.orgId, orgId),
        eq(unaskedNotices.userId, userId),
        eq(unaskedNotices.status, "queued"),
        sql`(${unaskedNotices.validUntil} is null or ${unaskedNotices.validUntil} > ${now})`,
      ),
    )
    .orderBy(desc(unaskedNotices.createdAt));
  const pushes = rows.filter((r) => r.category === "held_push");
  const open = pushes.length
    ? await db
        .select({ id: notifications.id })
        .from(notifications)
        .where(
          and(
            inArray(
              notifications.id,
              pushes.map((p) => p.itemKey),
            ),
            sql`${notifications.readAt} is null and ${notifications.doneAt} is null`,
          ),
        )
    : [];
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const r of rows) {
    if (r.category === "held_push" || !r.summary || seen.has(r.summary)) continue;
    seen.add(r.summary);
    lines.push(r.summary);
  }
  return {
    ids: rows.map((r) => r.id),
    lines: lines.slice(0, DIGEST_LINES),
    more: Math.max(0, lines.length - DIGEST_LINES),
    heldPushes: open.length,
  };
}

/** The summary was said: its rows are `digested`. */
export async function markDigested(db: Executor, ids: readonly string[], now = new Date()): Promise<void> {
  if (ids.length === 0) return;
  await db
    .update(unaskedNotices)
    .set({ status: "digested", settledAt: now })
    .where(and(inArray(unaskedNotices.id, [...ids]), eq(unaskedNotices.status, "queued")));
}

// ── Pushes ───────────────────────────────────────────────────────────────────

export interface PushGate {
  /** Not sent: the quiet hours hold it, or the gatekeeper kept it for the summary (either way it is recorded). */
  held: boolean;
  /** Seconds the provider may keep it. */
  ttlSeconds: number;
  /** The gated notice this push says, if any: its delivery is recorded there. */
  noticeId: string | null;
  /** Held because the gatekeeper said no to an unasked kind (not the quiet hours). */
  gated?: boolean;
}

/** The summary's line for a held push that says nothing of its own (an agent's proposals waiting carry no text). */
const PUSH_LINES: Partial<Record<GateCategory, { pt: string; en: string }>> = {
  proposal: { pt: "Sugestões de agentes esperando sua decisão", en: "Agents' suggestions waiting for your decision" },
  team_watch: { pt: "Algo travando a equipe", en: "Something holding the team up" },
  routine_alert: { pt: "Um alerta de rotina", en: "A routine's alert" },
};

/**
 * The notification kinds nobody asked for that reach the person only as a push (§1, the inventory in the ADR), each
 * with its category: an agent's proposal waiting on an admin (`proposal_waiting`, `dashboard_proposal`), the right
 * hand's word on what stops the team (`team_watch`), what a routine someone else created found (`routine_alert`).
 */
export async function unaskedPushCategory(
  db: Executor,
  row: { orgId: string; userId: string; kind: string; source: unknown },
): Promise<GateCategory | null> {
  if (row.kind === "proposal_waiting" || row.kind === "dashboard_proposal") return "proposal";
  if (row.kind === "team_watch") return "team_watch";
  if (row.kind === "routine_alert") {
    const routineId = (row.source as { routineId?: unknown } | null)?.routineId;
    if (typeof routineId !== "string" || !routineId) return null;
    const [routine] = await db
      .select({ creator: routines.createdByUserId })
      .from(routines)
      .where(and(eq(routines.orgId, row.orgId), sql`${routines.id}::text = ${routineId}`));
    return routine && routine.creator !== row.userId ? "routine_alert" : null;
  }
  return null;
}

/**
 * A reminder the person set for themselves, which rings even in their quiet hours (§4): the message of a reminder
 * routine they created for themselves, marked `meta.ownReminder` with their id by that path alone (`OWN_REMINDER`).
 * Nothing the server writes on its own counts: an agent's nag (`latest.reminder` on a browser hand-off, a day's
 * reminder of what waits) is a notice like any other. The person's own "Volto a avisar" waits for the quiet's end
 * instead (`wakeSnoozedNotifications`), and is never gated past it (`gatePush`'s `wake`).
 */
export async function ownReminder(db: Executor, row: { orgId: string; userId: string; source: unknown }) {
  const messageId = (row.source as { messageId?: unknown } | null)?.messageId;
  if (typeof messageId !== "string" || !messageId) return false;
  const [message] = await db
    .select({ meta: messages.meta })
    .from(messages)
    .where(and(eq(messages.orgId, row.orgId), eq(messages.id, messageId)))
    .limit(1);
  return (message?.meta as Record<string, unknown> | undefined)?.[OWN_REMINDER] === row.userId;
}

/**
 * When a notification rings again (§4): a wake of the person's own "Volto a avisar" (`wake`, the wake's time), a notice
 * of its own they asked for, outside the day's limit and the summary; or a reminder the server sends of it (`remind`,
 * the reminder's time: an agent still needing them in the browser, a day's "Esperando você"), a new moment the
 * gatekeeper judges as any notice. Neither inherits the verdict of an earlier push of the same row.
 */
export interface PushMoment {
  wake?: number | null;
  remind?: number | null;
}

/**
 * The version of a notification a verdict is about: each event that opens or merges its row (`count`, as the event
 * left it: a producer that adjusts its row right after is the same operation, decided once), a wake of the person's
 * "Volto a avisar", or one reminder of it (`PushMoment`).
 */
export const pushVersionKey = (row: { id: string; count?: number }, moment: PushMoment = {}) =>
  moment.wake
    ? `push:${row.id}:woke:${moment.wake}`
    : moment.remind
      ? `push:${row.id}:remind:${moment.remind}`
      : `push:${row.id}:${row.count ?? 1}`;

/**
 * Whether a notification may ring now (§4): its push, and the banner and sound of the apps (`notification.upserted`'s
 * `alert`), which ask this same verdict once per version (`pushVersionKey`) and so never disagree. During the quiet
 * hours only the person's own reminders (`ownReminder`) and `CRITICAL_PUSH_KINDS` ring; anything else is recorded as a
 * `held_push` (its notification stays in the inbox and the summary counts it) and that version never rings later.
 * Outside them, an unasked kind (`unaskedPushCategory`) asks the gatekeeper like any notice, once per version (a retry
 * or the push after the banner finds the same decision), and the notice is tied to its notification so that the
 * person's dealing with it counts as their reaction; a wake of the person's own "Volto a avisar" (`wake`) is theirs,
 * so it rings, outside the day's limit and the summary. What goes expires before the next quiet starts (unless it may
 * ring through it) and before the gated notice it says stops being true. An unasked kind counts only once it rang
 * (§3): `pushes` says whether a push goes out for this version (a merge into an open row sends none), and the push job
 * and the socket that shows the banner settle it (`noticePushSent`, `noticeBannerShown`).
 */
export async function gatePush(
  db: Database,
  row: {
    id: string;
    orgId: string;
    userId: string;
    kind: string;
    source: unknown;
    latest: unknown;
    count?: number;
  },
  options: {
    reminder?: boolean;
    wake?: number | null;
    remind?: number | null;
    /** Whether a push goes out for this version (the banner's caller says; the push itself does). Default true. */
    pushes?: boolean;
    now?: Date;
  } = {},
): Promise<PushGate> {
  const now = options.now ?? new Date();
  const prefs = await readGatePrefs(db, row.orgId, row.userId);
  const zone = await personZone(db, row.orgId, row.userId);
  const quiet = quietNow(prefs, zone, now);
  const messageId = (row.source as { messageId?: unknown } | null)?.messageId;
  let notice =
    typeof messageId === "string" && messageId ? await noticeOfMessage(db, row.orgId, row.userId, messageId) : null;
  const reminder = options.reminder ?? (await ownReminder(db, row));
  const exempt = reminder || CRITICAL_PUSH_KINDS.has(row.kind) || notice?.critical === true;
  const key = pushVersionKey(row, { wake: options.wake, remind: options.remind });
  if (!exempt) {
    // A version the quiet hours held stays held, whichever of the banner and the push asks, and whenever. A later
    // reminder or wake is a version of its own (`pushVersionKey`): what the night held never silences it.
    const [kept] = await db
      .select({ id: unaskedNotices.id })
      .from(unaskedNotices)
      .where(
        and(
          eq(unaskedNotices.orgId, row.orgId),
          eq(unaskedNotices.userId, row.userId),
          eq(unaskedNotices.category, "held_push"),
          sql`(${unaskedNotices.refs} -> 'pushKeys') @> jsonb_build_array(${key}::text)`,
        ),
      )
      .limit(1);
    if (kept) return { held: true, ttlSeconds: 0, noticeId: notice?.id ?? null };
  }
  if (quiet.quiet && !exempt) {
    const [already] = await db
      .select({ id: unaskedNotices.id, refs: unaskedNotices.refs })
      .from(unaskedNotices)
      .where(
        and(
          eq(unaskedNotices.orgId, row.orgId),
          eq(unaskedNotices.userId, row.userId),
          eq(unaskedNotices.category, "held_push"),
          eq(unaskedNotices.itemKey, row.id),
        ),
      )
      .limit(1);
    // One row per notification, which remembers every version the quiet held.
    const refs = { notificationId: row.id, pushKeys: [...new Set([...(already?.refs.pushKeys ?? []), key])] };
    if (already)
      await db
        .update(unaskedNotices)
        .set({ refs, ...(options.remind ? { status: "held", settledAt: null } : {}) })
        .where(eq(unaskedNotices.id, already.id));
    else {
      await db.insert(unaskedNotices).values({
        orgId: row.orgId,
        userId: row.userId,
        source: `push:${row.kind}`.slice(0, 80),
        category: "held_push",
        itemKey: row.id,
        wanted: "now",
        outcome: "digest",
        reason: "quiet",
        rings: false,
        critical: false,
        status: "held",
        day: zoneDay(zone, now),
        messageId: typeof messageId === "string" && messageId ? messageId : null,
        refs,
        createdAt: now,
      });
    }
    return { held: true, ttlSeconds: 0, noticeId: notice?.id ?? null };
  }
  // A wake the person asked for says it: what the quiet held of it no longer waits for a summary.
  if (options.wake)
    await db
      .update(unaskedNotices)
      .set({ status: "delivered", settledAt: now })
      .where(
        and(
          eq(unaskedNotices.orgId, row.orgId),
          eq(unaskedNotices.userId, row.userId),
          eq(unaskedNotices.category, "held_push"),
          eq(unaskedNotices.itemKey, row.id),
          inArray(unaskedNotices.status, ["held", "queued"]),
        ),
      );
  const category = exempt || options.wake ? null : await unaskedPushCategory(db, row);
  if (category) {
    const [decided] = await db
      .select()
      .from(unaskedNotices)
      .where(
        and(
          eq(unaskedNotices.orgId, row.orgId),
          eq(unaskedNotices.userId, row.userId),
          eq(unaskedNotices.category, category),
          eq(unaskedNotices.itemKey, key),
        ),
      )
      .orderBy(desc(unaskedNotices.createdAt))
      .limit(1);
    if (decided) {
      if (decided.outcome !== "now") return { held: true, gated: true, ttlSeconds: 0, noticeId: decided.id };
      notice = decided;
    } else {
      const latest = (row.latest ?? {}) as { title?: unknown; text?: unknown };
      const said = [latest.title, latest.text].filter((v): v is string => typeof v === "string" && !!v).join(": ");
      const pt = (await personLocale(db, row.userId)).toLowerCase().startsWith("pt");
      const line = said || PUSH_LINES[category]?.[pt ? "pt" : "en"] || "";
      const gate = await gateNotice(db, {
        orgId: row.orgId,
        userId: row.userId,
        source: `push:${row.kind}`.slice(0, 80),
        via: "notification",
        pushes: options.pushes !== false,
        category,
        key,
        wanted: "now",
        rings: true,
        summary: line,
        notificationId: row.id,
        now,
      });
      if (gate.outcome !== "now") return { held: true, gated: true, ttlSeconds: 0, noticeId: gate.id };
      const [made] = await db.select().from(unaskedNotices).where(eq(unaskedNotices.id, gate.id));
      notice = made ?? null;
    }
  }
  return {
    held: false,
    ttlSeconds: pushTtlSeconds({ now, quiet, validUntil: notice?.validUntil ?? null, throughQuiet: exempt }),
    noticeId: notice?.id ?? null,
  };
}
