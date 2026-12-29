import { and, desc, type Executor, eq, inArray, isNull, or, prepareSql, rowsOf, schema, sql } from "@dougbot/db";
import { type AuthorityRun, fedByRoutine, type RunAuthority, runAuthority, runsFedByRoutine } from "./authority";
import { caches, cachesEnabled, preparedFor } from "./cache";
import { sessionInstant, sessionRangeTime, sessionWindowAt, sessionWindowsFor } from "./conversation-sessions";
import { groupBy } from "./groups";
import { markedOutside, ownTypedSql } from "./message-origin";
import { postedBySql } from "./message-place";
import { mayHaveRows } from "./org-rows";
import { UUID } from "./uuid";

const { agentRuns, agentRunSteps, messages } = schema;

/**
 * A computer brain's own calls that read from outside (`transcript.harnessTried` lines, `callLine`): Claude Code's
 * WebFetch and WebSearch, and a command that starts with curl, wget or gh.
 */
const HARNESS_OUTSIDE = /^(?:WebFetch|WebSearch)\b|^\w+\(\s*(?:curl|wget|gh)\s/;

export type OutsideRun = AuthorityRun;

/** How many of a channel's newest top-level messages count as a top-level run's conversation (`runReadOutside`). */
const CONVERSATION_WINDOW = 30;

type Trigger = Pick<typeof messages.$inferSelect, "meta" | "channelId" | "createdAt" | "threadId">;
type Candidate = { id: string; triggerMessageId: string; trigger: Trigger; iso?: string };

// Each trigger gets its own limit. Test the mark on the selected row itself,
// since a partitioned message id need not be unique across timestamps.
const outsideHistory = preparedFor((db) =>
  prepareSql(
    db,
    "outside_history",
    sql`
  select t.run as id from jsonb_to_recordset(${sql.placeholder("items")}::jsonb)
    t(run uuid,trigger_id uuid,channel uuid,at_time timestamptz,thread uuid,ranges jsonb)
  where exists (
    select from (
      select meta from ${messages}
      where org_id=${sql.placeholder("orgId")} and channel_id=t.channel and deleted_at is null and thread_id is null
        and ${postedBySql(messages, { createdAt: sql`t.at_time`, id: sql`t.trigger_id` })}
        and (t.ranges is null or agent_run_id=t.run or exists (
          select from jsonb_to_recordset(t.ranges) s(lo timestamptz,hi timestamptz,skip uuid[],late uuid[])
          where (${sessionRangeTime()}) or (cardinality(s.late)>0 and ${sessionRangeTime(true)})
        ))
      order by created_at desc,id desc limit ${CONVERSATION_WINDOW}
    ) recent where meta->>'readOutside'='true'
  ) or (t.thread is not null and exists (
    select from ${messages} where org_id=${sql.placeholder("orgId")} and channel_id=t.channel
      and deleted_at is null and (id=t.thread or thread_id=t.thread) and meta->>'readOutside'='true'
  ))`,
  ),
);

async function markedHistory(db: Executor, orgId: string, candidates: Candidate[]) {
  if (!candidates.length || !(await mayHaveRows(db, orgId, "readOutsideMessages"))) return [];
  const windows =
    candidates.length === 1
      ? null
      : await sessionWindowsFor(
          db,
          orgId,
          candidates.map(({ id, trigger, iso }) => ({
            id,
            channelId: trigger.channelId,
            createdAt: trigger.createdAt,
            iso,
          })),
        );
  const items = [];
  for (const { id, triggerMessageId, trigger } of candidates) {
    const w = windows ? windows.get(id) : await sessionWindowAt(db, orgId, trigger.channelId, trigger.createdAt, id);
    const ranges = w
      ? [
          { lo: w.fromIso ?? w.from.toISOString(), hi: w.untilIso ?? "infinity", skip: w.held, late: w.late },
          ...w.spans.map((s) => ({ lo: s.from, hi: s.until, skip: s.skip, late: s.late })),
        ]
      : undefined;
    items.push({
      run: id,
      trigger_id: triggerMessageId,
      at_time: trigger.createdAt,
      channel: trigger.channelId,
      thread: trigger.threadId,
      ranges,
    });
  }
  return rowsOf<{ id: string }>(await outsideHistory(db).execute({ orgId, items: JSON.stringify(items) }));
}

async function conversationReadOutside(
  db: Executor,
  run: OutsideRun,
  authority?: RunAuthority,
  preloaded?: Trigger | null,
) {
  if (fedByRoutine(authority ?? (await runAuthority(db, run)))) return true;
  const triggers = preloaded
    ? [preloaded]
    : await db
        .select(triggerFields)
        .from(messages)
        .where(and(eq(messages.orgId, run.orgId), eq(messages.id, run.triggerMessageId)))
        .limit(2);
  if (triggers.length > 1) return true;
  const [trigger] = triggers;
  return (
    !!trigger &&
    (markedOutside(trigger.meta) ||
      (await markedHistory(db, run.orgId, [{ id: run.id, triggerMessageId: run.triggerMessageId, trigger }])).length >
        0)
  );
}

const triggerFields = {
  meta: messages.meta,
  channelId: messages.channelId,
  createdAt: messages.createdAt,
  threadId: messages.threadId,
};

/** Per run, once: what `conversationReadOutside` found (a run's conversation before it is fixed). */
export interface OutsideMemo {
  conversation?: boolean;
}

/**
 * Whether a run read content from outside the org (ADR 0117): its computer brain fetched the web itself, one of its
 * tool results came from outside (the gateway's `outside` mark), or its conversation already relays outside content
 * (`conversationReadOutside`). What such a run posts carries `meta.readOutside`, so the next agent reads it as
 * relayed and memory built from it stays low trust. It never stops, asks or refuses anything by itself. Once true it
 * stays true, so it is remembered per run (`caches.readOutsideRuns`); `memo` keeps the conversation's answer for the
 * rest of a run.
 */
export async function runReadOutside(
  db: Executor,
  run: OutsideRun,
  authority?: RunAuthority,
  memo: OutsideMemo = {},
  options: {
    skipStepRead?: boolean;
    trigger?: Trigger | null;
  } = {},
): Promise<boolean> {
  const key = `${run.orgId}:${run.id}`;
  if (cachesEnabled(db) && caches.readOutsideRuns.get(key)) return true;
  let read = harnessOutside(run.transcript) || (!options.skipStepRead && (await stepReadOutside(db, run)));
  if (!read) {
    memo.conversation ??= await conversationReadOutside(db, run, authority, options.trigger);
    read = memo.conversation;
  }
  if (read && cachesEnabled(db)) caches.readOutsideRuns.set(key, true);
  return read;
}

const outsideLine = (line: unknown) => typeof line === "string" && HARNESS_OUTSIDE.test(line);

function harnessOutside(transcript: OutsideRun["transcript"]) {
  const tried = transcript?.harnessTried;
  return transcript?.harnessReadOutside === true || (Array.isArray(tried) && tried.some(outsideLine));
}

/** The judge gets twenty lines. A new read or one evicted from an older transcript stays marked. */
export function recordHarnessCall(t: { harnessTried?: string[]; harnessReadOutside?: true }, line: string) {
  t.harnessTried ??= [];
  const tried = t.harnessTried;
  tried.push(line);
  const dropped = tried.length > 20 && tried.splice(0, tried.length - 20).some(outsideLine);
  if (dropped || outsideLine(line)) t.harnessReadOutside = true;
}

function outsideSteps(db: Executor, orgId: string | typeof agentRuns.orgId, runId: string | typeof agentRuns.id) {
  return db
    .select({ id: agentRunSteps.id })
    .from(agentRunSteps)
    .where(
      and(
        eq(agentRunSteps.orgId, orgId),
        eq(agentRunSteps.runId, runId),
        eq(agentRunSteps.kind, "tool_result"),
        sql`${agentRunSteps.data}->'data'->>'outside' = 'true'`,
      ),
    );
}

async function stepReadOutside(db: Executor, run: OutsideRun): Promise<boolean> {
  const [step] = await outsideSteps(db, run.orgId, run.id).limit(1);
  return Boolean(step);
}

// A known computer read needs neither the tool steps nor its potentially large call log.
// Keep the seed array behind a scalar subquery so the plan is reusable across batch sizes.
const runEvidence = preparedFor((db) =>
  prepareSql(
    db,
    "outside_run_evidence",
    sql`
  select id, trigger_message_id as "triggerMessageId", background, channel_id as "channelId",
    case when t."harnessReadOutside" = 'true'::jsonb then true
         else exists (${outsideSteps(db, agentRuns.orgId, agentRuns.id)}) end as "direct",
    case when t."harnessReadOutside" is distinct from 'true'::jsonb then
      ${sessionInstant(sql`${agentRuns.createdAt}`)} end as iso,
    case when t."harnessReadOutside" is distinct from 'true'::jsonb then
      jsonb_build_object('steeredBy', t."steeredBy", 'harnessTried', t."harnessTried") end as transcript
  from ${agentRuns}
  left join lateral jsonb_to_record(transcript)
      t("steeredBy" jsonb,"harnessReadOutside" jsonb,"harnessTried" jsonb) on true
  where org_id=${sql.placeholder("orgId")} and id=any((select ${sql.placeholder("ids")}::uuid[])::uuid[])`,
  ),
);

type RunEvidence = Omit<OutsideRun, "orgId"> & { channelId: string; iso: string | null; direct: boolean };

async function outsideRuns(db: Executor, orgId: string, ids: string[]) {
  const unique = [...new Set(ids.filter((id) => UUID.test(id)).map((id) => id.toLowerCase()))];
  if (!unique.length) return [];
  return rowsOf<RunEvidence>(await runEvidence(db).execute({ orgId, ids: `{${unique.join(",")}}` }));
}

/** A fresh request from a person counts only the run's own tools and computer calls. */
export async function runItselfReadOutside(db: Executor, orgId: string, runId: string): Promise<boolean> {
  const [run] = await outsideRuns(db, orgId, [runId]);
  return !!run && (run.direct || harnessOutside(run.transcript));
}

export async function runReadOutsideById(db: Executor, orgId: string, runId: string): Promise<boolean> {
  return (await runsReadingOutside(db, orgId, [runId])).size > 0;
}

/** Resolve immutable parent links together. Keep each run's own conversation limit,
 * session, steering and thread, even when several agents answered the same request. */
export async function runsReadingOutside(db: Executor, orgId: string, ids: string[]) {
  const found = new Set<string>();
  const cache = cachesEnabled(db);
  const pending = (await outsideRuns(db, orgId, ids)).filter((run) => {
    if (
      !run.background &&
      !run.direct &&
      !harnessOutside(run.transcript) &&
      !(cache && caches.readOutsideRuns.get(`${orgId}:${run.id}`))
    )
      return true;
    found.add(run.id);
    return false;
  });
  if (pending.length) {
    const triggers = groupBy(
      await db
        .select({
          ...triggerFields,
          id: messages.id,
          authorType: messages.authorType,
          authorUserId: messages.authorUserId,
          agentRunId: messages.agentRunId,
          origin: messages.origin,
        })
        .from(messages)
        .where(
          and(eq(messages.orgId, orgId), inArray(messages.id, [...new Set(pending.map((r) => r.triggerMessageId))])),
        ),
      (m) => m.id,
    );
    const candidates = pending.flatMap((run) => {
      const matches = triggers.get(run.triggerMessageId);
      const trigger = matches?.[0];
      if (!trigger) return [];
      // A partitioned id can name two rows. Neither proves that the input was clean.
      if ((matches?.length ?? 0) > 1 || markedOutside(trigger.meta)) {
        found.add(run.id);
        return [];
      }
      return [
        { ...run, orgId, trigger, iso: trigger.channelId === run.channelId ? (run.iso ?? undefined) : undefined },
      ];
    });
    for (const id of await runsFedByRoutine(db, orgId, candidates)) found.add(id);
    for (const { id } of await markedHistory(
      db,
      orgId,
      candidates.filter((r) => !found.has(r.id)),
    ))
      found.add(id);
  }
  if (cache) for (const id of found) caches.readOutsideRuns.set(`${orgId}:${id}`, true);
  return found;
}

/** The refusal code of a remembered rule naming an address no person wrote (`remember`). */
export const UNASKED_DESTINATION = "memory.unasked_destination";

/** How many of a conversation's newest person messages `personWords` reads. */
const PERSON_WORDS_LIMIT = 200;

/**
 * What people wrote in a conversation (its thread and the channel's top level), newest first, joined: an address,
 * handle or credential found here was written by a person, not read from outside. Only what they typed in DougBot's
 * own apps counts (`ownTyped`, ADR 0250): a message posted with a token, sent through an AI app (ADR 0119), relayed
 * from WhatsApp or the Approval Portal, or bridged in is left out.
 */
export async function personWords(
  db: Executor,
  orgId: string,
  channelId: string,
  threadId: string | null,
): Promise<string> {
  const rows = await db
    .select({ body: messages.body })
    .from(messages)
    .where(
      and(
        eq(messages.orgId, orgId),
        eq(messages.channelId, channelId),
        ownTypedSql(),
        isNull(messages.deletedAt),
        threadId
          ? or(isNull(messages.threadId), eq(messages.id, threadId), eq(messages.threadId, threadId))
          : isNull(messages.threadId),
      ),
    )
    .orderBy(desc(messages.createdAt))
    .limit(PERSON_WORDS_LIMIT);
  return rows.map((r) => r.body).join("\n");
}

/** Defanged forms (`hxxps://evil[.]io`, `ana[at]x.io`) read as what they stand for. */
const refang = (text: string) =>
  text
    .replace(/\bhxxp(s?):\/\//gi, "http$1://")
    .replace(/\s*[[({]\s*(?:\.|dot)\s*[\])}]\s*/gi, ".")
    .replace(/\s*[[({]\s*at\s*[\])}]\s*/gi, "@");

const SCHEME_HOST = /\b(?:https?|ftp|wss?):\/\/(?:[^\s/@]*@)?(\[[0-9a-f:.]+\]|[^\s/:?#[\]]+)/giu;
const BARE_HOST =
  /(?<![\p{L}\p{N}@._-])((?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+(\p{L}{2,63}))(?![\p{L}\p{N}-]|\.[\p{L}\p{N}])/gu;
const IPV4 = /(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/g;
const EMAIL = /[\p{L}\p{N}._%+-]+@((?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,63})/giu;
const HANDLE = /(?<![\w.@])@([a-z0-9_][\w-]*)/gi;
/** A phone: a leading + or digit groups ending in four digits; never a date or a bare id. */
const PHONE = /(?<![\w+])(?:\+\d[\d\s().-]{6,}\d|\(?\d{2,4}\)?[\s.-]?\d{3,5}[\s.-]\d{4})(?![\w])/g;
const digits = (s: string) => s.replace(/\D/g, "");

/** Generic TLDs counted for a bare host (no scheme); any two-letter one counts too unless it is a file extension. */
const TLDS = new Set(
  "com net org io ai app dev co me info biz xyz site online tech store cloud link click top club live pro page email digital agency tools zone world space fun shop news blog today life website host run gov edu".split(
    " ",
  ),
);
const FILE_EXTENSIONS = new Set("js ts md py sh rb go rs cs db gz pl ps hs ml so el mk cc hh am in".split(" "));
const isTld = (tld: string) => {
  const t = tld.toLowerCase();
  return TLDS.has(t) || (/^[a-z]{2}$/.test(t) && !FILE_EXTENSIONS.has(t));
};

/**
 * Every host in `text` (a URL's, a bare domain with a known TLD, an IPv4 address), lowercased, without a trailing
 * dot. `anyTld`: a bare domain with any TLD counts (what a person wrote: reading more there only lets more through).
 */
function hostsIn(text: string, anyTld = false): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(SCHEME_HOST)) out.push(m[1] ?? "");
  for (const m of text.replace(EMAIL, " ").matchAll(BARE_HOST)) if (anyTld || isTld(m[2] ?? "")) out.push(m[1] ?? "");
  for (const m of text.matchAll(IPV4)) out.push(m[0]);
  return out.map((h) => h.toLowerCase().replace(/\.$/, "")).filter(Boolean);
}

/** Whether `text` holds an email address or a phone number: someone's contact details. */
export function hasContact(text: string) {
  if (text.search(EMAIL) >= 0) return true;
  for (const match of text.matchAll(PHONE)) if (digits(match[0]).length >= 8) return true;
  return false;
}

/**
 * The first address in `text` (a URL's host, a bare domain, an IP address, an email address, an @handle, a phone
 * number) that no person wrote in `words` (`personWords`), or null. Hosts and emails compare whole, without case; a
 * host counts as written when a person wrote it or a domain it belongs to, an email when a person wrote it or its
 * domain; a handle when a person wrote the name; a phone by its digits (a country code may be left out).
 */
export function unaskedDestination(text: string, words: string): string | null {
  const rule = refang(text);
  const said = refang(words);
  const saidHosts = new Set([
    ...hostsIn(said, true),
    ...[...said.matchAll(EMAIL)].map((m) => (m[1] ?? "").toLowerCase()),
  ]);
  // Every email already contributed its domain. Only full label suffixes can match.
  function hostSaid(host: string) {
    for (let i = 0; ; ) {
      if (saidHosts.has(host.slice(i))) return true;
      i = host.indexOf(".", i) + 1;
      if (!i) return false;
    }
  }
  for (const m of rule.matchAll(EMAIL)) if (!hostSaid((m[1] ?? "").toLowerCase())) return m[0];
  for (const host of hostsIn(rule)) if (!hostSaid(host)) return host;
  const noEmails = rule.replace(EMAIL, " ");
  const saidNames = new Set(said.toLowerCase().split(/[^\w-]+/));
  for (const m of noEmails.matchAll(HANDLE)) if (!saidNames.has((m[1] ?? "").toLowerCase())) return m[0];
  const saidPhones = [...said.matchAll(PHONE)].map((m) => digits(m[0]));
  for (const m of noEmails.matchAll(PHONE)) {
    const d = digits(m[0]);
    if (d.length >= 8 && !saidPhones.some((p) => p.length >= 8 && (d.endsWith(p) || p.endsWith(d)))) return m[0].trim();
  }
  return null;
}
