import { cutText } from "./format";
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
}

export const CHECKS_PROPERTY = {
  type: "array",
  maxItems: LIMIT,
  minItems: 1,
  description:
    "Rondas only. Changes to private follow-ups. For a dependency give key, verify (owner, source, expected result and deadline), at (future ISO time with zone), optionally match (distinctive literal reference in new evidence). To close give the same key and resolved (observed evidence). Omitted keys stay open. Can be used alone silently.",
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
    open.set(key, { key, verify, at: new Date(at).toISOString(), ...(match ? { match } : {}), attempts: 0 });
  }
  if (open.size > LIMIT) return { error: "At most 12 open checks. Close resolved checks first." } as const;
  return { checks: [...open.values()], closed } as const;
}

export function reviewChecks(raw: unknown, now: Date, evidence: string) {
  const checks = checksOf(raw).map((c) => ({ ...c }));
  const hits: string[] = [];
  const due: string[] = [];
  const lines: string[] = [];
  const source = evidence.split("\n").filter((l) => l.trimStart().startsWith("- "));
  for (const c of checks.sort((a, b) => a.at.localeCompare(b.at))) {
    const needle = c.match?.toLowerCase();
    const found = needle && source.find((l) => l.toLowerCase().includes(needle));
    if (found) hits.push(`[${c.key}] Possible new evidence: ${cutText(found.trim(), 480)}`);
    const ready = Date.parse(c.at) <= now.getTime();
    const retry = RETRY_HOURS[c.attempts];
    lines.push(
      `[${c.key}] ${ready ? (retry === undefined ? "needs escalation" : "DUE") : "watch"} ${c.at} · ${c.verify}${c.match ? ` (reference: ${c.match})` : ""}`,
    );
    if (ready && retry !== undefined) {
      due.push(c.key);
      // Back off only if the run succeeds without an explicit resolution or new checkpoint.
      c.at = new Date(now.getTime() + retry * HOUR).toISOString();
      c.attempts++;
    }
  }
  return { checks, due, hits, text: [...lines, ...hits.slice(0, 3)].join("\n") };
}

export function checkBrief(event: Record<string, unknown>) {
  const context = [event.review, event.commitments].filter((s): s is string => typeof s === "string" && !!s);
  return [
    "Manage dependencies across rounds. Verify due checks and possible matches at the source first. A match is a lead only. For each unresolved dependency, use hand_off.checks with a stable key, owner, expected proof, source and deadline in verify, next useful check time in at, optionally a distinctive reference in match. Only the next scheduled ronda at or after that time checks it. Close by key with resolved evidence, or reschedule after progress. If stuck, change tactics or escalate once. No secrets. Use checks alone for silent progress, or include them with the one message. No separate follow_up or reminder.",
    ...(context.length ? [untrustedBlock("ronda follow-ups and memory", context.join("\n"), 9000)] : []),
  ].join("\n");
}
