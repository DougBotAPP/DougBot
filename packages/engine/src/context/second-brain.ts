import { contentWords } from "@dougbot/adapters";
import { and, type Database, desc, eq, inArray, isNull, schema, sql } from "@dougbot/db";
import { cachesEnabled, hasOrgResource } from "../cache";
import { cutText } from "../format";
import { maskCredentials } from "../tool-detail";
import { untrustedBlock } from "../untrusted";
import { looksLikeSecret } from "./items";
import { type MemoryDocument, qmdLex, reciprocalRankFusion } from "./qmd";

const { routineRuns, teamActions, agentActions, messages } = schema;
const clean = (s: string) =>
  s
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
export const memoryReferences = (s: string): string[] => clean(s).match(/\b[a-z]{2,16}-\d{3,12}\b/g) ?? [];

/** Keep event evidence local. The embedding provider still sees only the original request. */
export async function rondaRecall(db: Database, orgId: string, runId: string, slotId: string) {
  const [slot] = await db
    .select({ event: routineRuns.event })
    .from(routineRuns)
    .where(and(eq(routineRuns.orgId, orgId), eq(routineRuns.agentRunId, runId), eq(routineRuns.id, slotId)));
  const e = slot?.event;
  return e?.type === "ronda.changes" ? [e.text, e.review].filter((s) => typeof s === "string").join("\n") : "";
}

/** Remove row identifiers and timestamps before picking search terms. Keep case references even late in a long brief. */
export function memoryTerms(text: string) {
  const plain = maskCredentials(text.slice(0, 20000))
    .replace(/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/gi, " ")
    .replace(/\b\d{4}-\d\d-\d\d(?:T[\d:.]+Z)?/g, " ");
  const refs = [...new Set(memoryReferences(plain))].slice(0, 12);
  const words = contentWords(plain.replace(/\b[a-z]{2,16}-\d{3,12}\b/gi, " "), 24).filter(
    (w) => w.length <= 64 && !/^\d+$/.test(w),
  );
  return { refs, words };
}

/** Exact CPU evaluation of the SWAP test in eval/second-brain/swap.qasm.
 * P(ancilla=0) = (1 + |<a|b>|²) / 2. Zero vectors have no matching evidence.
 */
export function swapFidelity(a: number[], b: number[]) {
  let ab = 0,
    aa = 0,
    bb = 0;
  for (const [i, x] of a.entries()) {
    const y = b[i] ?? 0;
    ab += x * y;
    aa += x * x;
    bb += y * y;
  }
  return aa && bb ? Math.min(1, (ab * ab) / (aa * bb)) : 0;
}

// Failures are bounded by stage. Never log queries, rows, identifiers or exception text.
type RecallStage = "qmd" | "activity" | "ronda" | "recent" | "search" | "run";
const warnedAt = new Map<RecallStage, number>();
export function recallWarning(stage: RecallStage) {
  const now = performance.now();
  if (now - (warnedAt.get(stage) ?? -Infinity) < 60_000) return;
  warnedAt.set(stage, now);
  console.warn("[memory] recall degraded", { stage });
}

// A runtime without FTS5 still needs local matches for fresh notes, activity and rounds that
// have no Postgres search results. The inputs here are normalized terms, never raw QMD syntax.
function portableLex(pool: MemoryDocument[], words: string[], refs: string[]) {
  const lexical = [];
  const anchors = [];
  for (const { id, title, body } of pool) {
    const text = clean(`${title} ${body}`);
    const tokens = new Set(text.match(/[\p{L}\p{N}]+/gu));
    const score = words.filter((w) => tokens.has(clean(w))).length;
    if (score) lexical.push({ file: id, score });
    if (refs.length && memoryReferences(text).some((ref) => refs.includes(ref))) anchors.push({ file: id, score: 1 });
  }
  return [lexical.sort((a, b) => b.score - a.score), anchors];
}

/** Rank only currently readable documents. No cross-request index or file cache. */
export function recallRank(
  docs: (MemoryDocument & { humanLesson?: boolean })[],
  text: string,
  hybrid: string[] = [],
  lex = qmdLex,
) {
  const { refs, words } = memoryTerms(text);
  if (!docs.length || !(refs.length || words.length)) return hybrid;
  const byId = new Map(docs.map((d) => [d.id, d]));
  const pool = docs.filter((d) => !looksLikeSecret(`${d.title} ${d.body}`));
  const baseline = hybrid.map((file) => ({ file, score: 0 }));
  let lists: ReturnType<typeof qmdLex>;
  try {
    lists = lex(pool, [words, refs]);
  } catch {
    recallWarning("qmd");
    lists = portableLex(pool, words, refs);
  }
  const [lexical = [], anchors = []] = lists;
  const exact = new Set(
    anchors
      .filter((h) => {
        const row = byId.get(h.file);
        return row && memoryReferences(`${row.title} ${row.body}`).some((ref) => refs.includes(ref));
      })
      .map((h) => h.file),
  );
  const fused = reciprocalRankFusion([baseline, lexical, anchors], [1, 1, 2]);
  // The eight most informative query terms form two three-qubit states. A term in the title
  // receives more amplitude. Fidelity rewards coverage of distinct terms over repetition.
  const normalized = pool.map((d) => ({ id: d.id, title: clean(d.title), body: clean(d.body) }));
  const terms = words
    .map(clean)
    .map((term) => {
      const n = normalized.filter((d) => d.title.includes(term) || d.body.includes(term)).length;
      return { term, weight: n ? 1 + Math.log((1 + pool.length) / (1 + n)) : 0 };
    })
    .filter((t) => t.weight)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 8);
  const query = terms.map((t) => t.weight);
  const states = new Map(
    normalized.map((d) => [
      d.id,
      terms.map(({ term, weight }) => (d.title.includes(term) ? weight : d.body.includes(term) ? 0.8 * weight : 0)),
    ]),
  );
  return fused
    .map((h) => ({
      id: h.file,
      // Give a verified human lesson a second coverage vote. No match earns
      // nothing, and an exact case reference still outweighs both votes.
      score:
        h.score +
        (exact.has(h.file) ? 1 : 0) +
        (byId.get(h.file)?.humanLesson ? 0.08 : 0.04) * swapFidelity(query, states.get(h.file) ?? []),
    }))
    .sort((a, b) => b.score - a.score)
    .map((h) => h.id);
}

// Exercise the real ranking path with synthetic data only. A successful fallback must never
// masquerade as a working QMD install in release checks.
export function probeSecondBrain(lex = qmdLex): "qmd" | "portable" | "unavailable" {
  const docs = [
    { id: "other", title: "Revisão", body: "PO-1234" },
    { id: "wanted", title: "Orçamento", body: "PO-4321" },
  ];
  let portable = false;
  const checked: typeof qmdLex = (pool, lists) => {
    try {
      return lex(pool, lists);
    } catch (error) {
      portable = true;
      throw error;
    }
  };
  try {
    if (
      recallRank(docs, "revisao PO-4321", ["other"], checked)[0] !== "wanted" ||
      recallRank(docs, "orcamento", [], checked)[0] !== "wanted"
    )
      return "unavailable";
    return portable ? "portable" : "qmd";
  } catch {
    return "unavailable";
  }
}

/** History from the Tool Gateway and internal receipts. No targets, credentials or command bodies.
 * Runs in a shared agents' DM cannot infer who a receipt belongs to from its channel alone. */
export async function matchingActions(db: Database, orgId: string, channels: string[], text: string) {
  const { refs, words } = memoryTerms(text);
  if (!channels.length || (!refs.length && words.length < 2)) return "";
  const [hasTeam, hasAgent] = cachesEnabled()
    ? await Promise.all([
        hasOrgResource(orgId, "teamActions", async () => {
          const [row] = await db
            .select({ id: teamActions.id })
            .from(teamActions)
            .where(eq(teamActions.orgId, orgId))
            .limit(1);
          return Boolean(row);
        }),
        hasOrgResource(orgId, "agentActions", async () => {
          const [row] = await db
            .select({ id: agentActions.id })
            .from(agentActions)
            .where(eq(agentActions.orgId, orgId))
            .limit(1);
          return Boolean(row);
        }),
      ])
    : [true, true];
  if (!hasTeam && !hasAgent) return "";
  const [outside, inside] = await Promise.all([
    hasTeam
      ? db
          .select({
            id: teamActions.id,
            body: teamActions.summary,
            title: teamActions.tool,
            source: teamActions.source,
            at: teamActions.createdAt,
          })
          .from(teamActions)
          .where(
            and(
              eq(teamActions.orgId, orgId),
              inArray(teamActions.channelId, channels),
              inArray(teamActions.source, ["approval", "tool"]),
              isNull(teamActions.ref),
            ),
          )
          .orderBy(desc(teamActions.createdAt))
          .limit(80)
      : [],
    // Only the labels on receipts actually published to an accessible, still live message.
    hasAgent
      ? db
          .select({
            id: agentActions.id,
            title: agentActions.kind,
            source: agentActions.kind,
            body: sql<string>`coalesce(${agentActions.target}->>'title',${agentActions.target}->>'name','')`,
            at: agentActions.createdAt,
          })
          .from(agentActions)
          .innerJoin(
            messages,
            and(
              eq(messages.id, agentActions.messageId),
              eq(messages.orgId, orgId),
              eq(messages.channelId, agentActions.channelId),
              isNull(messages.deletedAt),
            ),
          )
          .where(
            and(
              eq(agentActions.orgId, orgId),
              inArray(agentActions.channelId, channels),
              isNull(agentActions.undoneAt),
              inArray(agentActions.targetType, ["issue", "routine", "wiki_page", "thread"]),
            ),
          )
          .orderBy(desc(agentActions.createdAt))
          .limit(60)
      : [],
  ]);
  const rows = [...outside, ...inside].sort((a, b) => b.at.getTime() - a.at.getTime());
  const docs = rows.filter((r) => {
    const wordsInRow = new Set(contentWords(r.body).map(clean));
    const ids = memoryReferences(r.body);
    if (refs.length && ids.length) return ids.some((ref) => refs.includes(ref));
    return words.filter((w) => wordsInRow.has(clean(w))).length >= 2;
  });
  const lines = recallRank(docs, text)
    .slice(0, 3)
    .map((id) => {
      const r = docs.find((d) => d.id === id);
      if (!r) return "";
      return `- ${r.at.toISOString()} [${r.source} ${id}] ${cutText(maskCredentials(r.body), 180)}`;
    });
  return lines.length ? untrustedBlock("Related team activity", lines.join("\n"), 900) : "";
}

// An old reference must still be a candidate after hundreds of newer memories. The terms are
// constrained to letter-digit references before building the parameterized LIKE patterns.
export function referenceMatch(refs: string[]) {
  const c = schema.contextItems;
  return sql`lower(${c.title} || ' ' || ${c.content}) like any(array[${sql.join(
    refs.map((ref) => sql`${`%${ref}%`}`),
    sql`,`,
  )}]::text[])`;
}

export function referenceOrder(text: string) {
  const { refs } = memoryTerms(text);
  return refs.length ? [desc(referenceMatch(refs))] : [];
}
