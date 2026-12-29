import { type Executor, sql } from "@dougbot/db";
import { cutText } from "./format";
import { activeInitiatives } from "./proactivity";
import { maskCredentials } from "./tool-detail";
import { neutralizeUntrusted, untrustedBlock } from "./untrusted";

// A check is a reason to look again in this ronda, never permission to act or a separate scheduled job.
const HOUR = 3_600_000;
const LIMIT = 12;
const KEY = /^[a-z0-9][a-z0-9_.-]{0,47}$/;
const RETRY_HOURS = [2, 6, 24];

interface Check {
  key: string;
  verify: string;
  at: string;
  match?: string;
  attempts: number;
  initiativeId?: string;
}

export const CHECKS_PROPERTY = {
  type: "array",
  maxItems: LIMIT,
  minItems: 1,
  description:
    "Rondas only. Keyed checks: verify, future ISO at (tz), optional match; close with resolved. Omitted keys stay open.",
  items: {
    type: "object",
    required: ["key"],
    properties: {
      key: { type: "string", pattern: KEY.source },
      verify: { type: "string", maxLength: 280 },
      at: { type: "string" },
      match: { type: "string", minLength: 6, maxLength: 100 },
      resolved: { type: "string", maxLength: 280 },
    },
    additionalProperties: false,
  },
};

const clean = (v: unknown) =>
  typeof v === "string" ? maskCredentials(neutralizeUntrusted(v)).replace(/\s+/g, " ").trim() : "";

function checksOf(raw: unknown): Check[] {
  return Array.isArray(raw)
    ? raw
        .filter(
          (c): c is Check =>
            c &&
            typeof c.key === "string" &&
            KEY.test(c.key) &&
            typeof c.verify === "string" &&
            Number.isFinite(Date.parse(c.at)) &&
            (!c.match || typeof c.match === "string") &&
            Number.isInteger(c.attempts) &&
            c.attempts >= 0,
        )
        .slice(0, LIMIT)
    : [];
}

/** Merge into the current firing only. A failed or skipped firing never becomes the next baseline. */
export function amendChecks(raw: unknown, edits: unknown, now: Date) {
  if (!Array.isArray(edits) || !edits.length || edits.length > LIMIT)
    return { error: "Give 1 to 12 check changes." } as const;
  const open = new Map(checksOf(raw).map((c) => [c.key, c]));
  const changed = new Set<string>();
  const closed: { key: string; resolved: string }[] = [];
  for (const edit of edits) {
    const key = edit?.key;
    if (typeof key !== "string" || !KEY.test(key) || changed.has(key))
      return { error: "Use a unique short lowercase key for each check." } as const;
    changed.add(key);
    const resolved = clean(edit.resolved);
    if (edit.resolved !== undefined) {
      if (!resolved || !open.has(key) || edit.at !== undefined || edit.verify !== undefined || edit.match !== undefined)
        return { error: "Close an existing check with just its key and the evidence in resolved." } as const;
      open.delete(key);
      closed.push({ key, resolved: cutText(resolved, 280) });
      continue;
    }
    const at = typeof edit.at === "string" && /T.*(Z|[+-]\d\d:\d\d)$/i.test(edit.at) ? Date.parse(edit.at) : NaN;
    const verify = clean(edit.verify);
    const match = clean(edit.match);
    if (!verify || verify.length > 280 || !(at > now.getTime() && at <= now.getTime() + 90 * 24 * HOUR))
      return { error: "Give verify and a future ISO timestamp at with time zone within 90 days." } as const;
    if (edit.match !== undefined && (match.length < 6 || match.length > 100))
      return { error: "Use a distinctive match of 6–100 characters or omit it." } as const;
    const initiativeId = open.get(key)?.initiativeId;
    open.set(key, {
      key,
      ...(initiativeId ? { initiativeId } : {}),
      verify,
      at: new Date(at).toISOString(),
      ...(match ? { match } : {}),
      attempts: 0,
    });
  }
  if (open.size > LIMIT) return { error: "At most 12 open checks. Close resolved checks first." } as const;
  return { checks: [...open.values()], closed } as const;
}

// Keep the verification text private. Only the server can attach a delivered initiative to a check.
export async function linkChecks(
  db: Executor,
  orgId: string,
  routineId: string,
  before: unknown,
  patch: ReturnType<typeof amendChecks>,
  edits: unknown,
  initiativeId?: string,
) {
  if (!patch.checks || !Array.isArray(edits)) return;
  const previous = checksOf(before);
  for (const check of patch.checks) {
    if (initiativeId && !check.initiativeId && edits.some((e) => e.key === check.key))
      check.initiativeId = initiativeId;
  }
  const done = previous.flatMap((c) =>
    c.initiativeId && !patch.checks.some((next) => next.initiativeId === c.initiativeId) ? [c.initiativeId] : [],
  );
  if (done.length)
    await db.execute(sql`update proactive_initiatives set status='resolved', acted_at=now(),until_at=null
    where org_id=${orgId} and routine_id=${routineId} and status in ('open','paused','snoozed','digest')
    and id in (${sql.join(
      done.map((id) => sql`${id}::uuid`),
      sql`,`,
    )})`);
}

export async function checkStates(
  db: Executor,
  orgId: string,
  routineId: string,
  userId: string,
  raw: unknown,
  now: Date,
) {
  const ids = checksOf(raw).flatMap((c) => (c.initiativeId ? [c.initiativeId] : []));
  if (!ids.length) return undefined;
  const current = await activeInitiatives(db, orgId, userId, now, { checks: { ids, routineId } });
  return new Map(current.map((row) => [row.id, row.status]));
}

export function reviewChecks(raw: unknown, now: Date, evidence: string, states?: Map<string, string>) {
  const checks = checksOf(raw)
    .filter((c) => !c.initiativeId || states?.has(c.initiativeId))
    .map((c) => ({ ...c }));
  const hits: string[] = [];
  const due: string[] = [];
  const lines: string[] = [];
  const rawLines = evidence ? evidence.split("\n") : [];
  const source: string[] = [];
  const needMatch = checks.some((c) => c.match);
  const lowerRaw = needMatch && evidence ? evidence.toLowerCase().split("\n") : [];
  const lower: string[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i] as string;
    if (line.trimStart().startsWith("- ")) {
      source.push(line);
      if (needMatch) lower.push(lowerRaw[i] as string);
    }
  }
  const nowMs = now.getTime();
  for (const c of checks.sort((a, b) => a.at.localeCompare(b.at))) {
    const status = c.initiativeId && states?.get(c.initiativeId);
    if (status === "paused" || status === "snoozed") continue;
    const needle = c.match?.toLowerCase();
    const foundIndex = needle ? lower.findIndex((l) => l.includes(needle)) : -1;
    const found = foundIndex >= 0 ? source[foundIndex] : undefined;
    if (found) hits.push(`[${c.key}] Possible new evidence: ${cutText(found.trim(), 480)}`);
    const ready = Date.parse(c.at) <= nowMs;
    const retry = RETRY_HOURS[c.attempts];
    lines.push(
      `[${c.key}] ${ready ? (retry === undefined ? "needs escalation" : "DUE") : "watch"} ${c.at} · ${c.verify}${c.match ? ` (reference: ${c.match})` : ""}`,
    );
    if (ready && retry !== undefined) {
      due.push(c.key);
      // Back off only if the run succeeds without an explicit resolution or new checkpoint.
      c.at = new Date(nowMs + retry * HOUR).toISOString();
      c.attempts++;
    }
  }
  return { checks, due, hits, text: [...lines, ...hits.slice(0, 3)].join("\n") };
}

export function checkBrief(event: Record<string, unknown>) {
  const context = [event.review, event.commitments].filter((s): s is string => typeof s === "string" && !!s);
  return [
    "Track dependencies across rounds: verify due checks/matches at source first (match = lead only). Use hand_off.checks (key, verify: owner/proof/source/deadline, future ISO at for next ronda ≥ at, optional match). Close with resolved or reschedule; if stuck, switch tactics or escalate once. No secrets or separate follow_up/reminder; checks alone = silent.",
    ...(context.length ? [untrustedBlock("ronda follow-ups and memory", context.join("\n"), 9000)] : []),
  ].join("\n");
}
