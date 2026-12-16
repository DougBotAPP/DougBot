import { and, desc, type Executor, eq, inArray, schema, sql } from "@dougbot/db";
import type { AnswerCard } from "@dougbot/ui/answer/cards";
import { type Claim, normalizeFact, type Origin, phrasesIn, valuesIn } from "@dougbot/ui/answer/origins";

export type Evidence = { origin: Origin; text: string };
type Step = { kind: string; data: Record<string, unknown> };
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export function memoryEvidence(text: string): Evidence[] {
  const result: Evidence[] = [];
  for (const line of text.split("\n")) {
    const item =
      /^(?:- )?\[((?:fact|preference|decision|lesson|note|entity_profile|open_question|thread_summary|period_summary)\b[^\]]*)\] (?:id=[\da-f-]+ \(\d{4}-\d{2}-\d{2}\) )?(.+)/i.exec(
        line,
      );
    if (!item?.[2]) continue;
    const date = item[1]?.match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0];
    result.push({ origin: { kind: "memory", ...(date ? { date } : {}) }, text: item[2].replace(/ \(id [^)]+\)$/, "") });
  }
  return result;
}

function publicUrl(raw: unknown) {
  if (typeof raw !== "string" || raw.length > 1500) return;
  try {
    const url = new URL(raw);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) return;
    // A signed path or an invitation key must not travel on an answer as a new link.
    if (/\b(?:token|secret|invite|reset|auth|login)\b|[a-zA-Z0-9_-]{32,}|%[0-9a-f]{2}/i.test(url.pathname)) return;
    return url.href;
  } catch {
    return;
  }
}

// Pair tool calls with successful, public step results. Never send step text, inputs or memory contents to chat.
export function toolEvidence(steps: Step[]): Evidence[] {
  const calls = new Map<string, Step["data"]>();
  const out: Evidence[] = [];
  for (const { kind, data: d } of steps) {
    const key = d.toolUseId;
    if (typeof key !== "string" || !key) continue;
    if (kind === "tool_call") {
      calls.set(key, d);
      continue;
    }
    const call = calls.get(key);
    if (!call || call.name !== d.name || d.isError || typeof d.content !== "string") continue;
    const input = call.input as Record<string, unknown> | undefined;
    const text = d.content;
    const connector = call.connector ?? call.service;
    if (typeof connector === "string" && connector && !call.builtIn) {
      out.push({ origin: { kind: "integration", label: connector.slice(0, 80) }, text });
    } else if (call.builtIn && (d.name === "search_context" || d.name === "expand")) {
      out.push(...memoryEvidence(text));
    } else if (call.builtIn && (d.name === "read_artifact" || d.name === "read_document")) {
      const id = input?.artifact_id ?? input?.file;
      if (typeof id !== "string" || !uuid.test(id)) continue;
      const version = Number(text.split("\n", 1)[0]?.match(/, version (\d+)/)?.[1]);
      const pages = text.slice(text.indexOf("\n") + 1).split("\f");
      for (const [i, part] of pages.slice(0, 100).entries()) {
        out.push({
          origin: {
            kind: "document",
            id,
            ...(Number.isSafeInteger(version) && version > 0 ? { version } : {}),
            ...(pages.length > 1 && !input?.offset ? { page: i + 1 } : {}),
          },
          text: part,
        });
      }
    } else if (call.builtIn && d.name === "web_fetch") {
      const url = publicUrl((d.data as { url?: unknown } | undefined)?.url);
      if (url) out.push({ origin: { kind: "web", url }, text: text.replace(/https?:\/\/\S+/g, "") });
    } else if (call.builtIn && ["web_search", "place_search", "people_search"].includes(String(d.name))) {
      const cards = (d.data as { cards?: AnswerCard[] } | undefined)?.cards;
      if (!Array.isArray(cards)) continue;
      for (const c of cards.slice(0, 15)) {
        const url = publicUrl(c?.kind === "place" ? c.website : c?.url);
        if (url)
          out.push({
            origin: { kind: "web", url },
            text: [c.title, c.text, c.price, c.address].filter(Boolean).join("\n").slice(0, 3000),
          });
      }
    }
  }
  return out;
}

/** Literal matches are leads, not proof of causation. Suppress ambiguous matches rather than guessing which source. */
export function matchOrigins(body: string, evidence: Evidence[]): Claim[] {
  const text = body.slice(0, 16000).replace(/https?:\/\/\S+/g, "");
  const numbers = valuesIn(text).slice(0, 48);
  const values = new Set(numbers.map(normalizeFact));
  const phrases = phrasesIn(text).slice(0, 32);
  if (!numbers.length && !phrases.length) return [];
  const matches = new Map<string, Origin | null>();
  function add(key: string, origin: Origin) {
    const old = matches.get(key);
    matches.set(key, old === undefined || JSON.stringify(old) === JSON.stringify(origin) ? origin : null);
  }
  let left = 180000;
  for (const entry of evidence) {
    if (left <= 0) break;
    const source = entry.text.slice(0, Math.min(left, 16000));
    left -= source.length;
    const normalized = normalizeFact(source);
    for (const p of phrases) if (normalized.includes(normalizeFact(p))) add(p, entry.origin);
    for (const fact of new Set(valuesIn(source).map(normalizeFact))) if (values.has(fact)) add(fact, entry.origin);
  }
  const result: Claim[] = [];
  for (const part of new Set([...numbers, ...phrases])) {
    const origin = matches.get(part) ?? matches.get(normalizeFact(part));
    if (origin) result.push({ text: part, origin });
    else if (
      /^(?:minha (?:hipótese|estimativa|inferência)|eu (?:estimo|suponho)|my (?:guess|estimate|inference)|i (?:estimate|infer))\b/iu.test(
        part,
      )
    )
      result.push({ text: part, origin: { kind: "inference" } });
    if (result.length >= 32) break;
  }
  return result;
}

export async function readEvidence(db: Executor, run: { id: string; orgId: string }) {
  const s = schema.agentRunSteps;
  const steps = await db
    .select({
      kind: s.kind,
      data: sql<Record<string, unknown>>`jsonb_build_object(
      'name', ${s.data}->'name','toolUseId',${s.data}->'toolUseId',
      'builtIn',${s.data}->'builtIn','isError',${s.data}->'isError',
      'connector',${s.data}->'connector','service',${s.data}->'service','content',${s.data}->'content',
      'input',jsonb_build_object('artifact_id',${s.data}#>'{input,artifact_id}','file',${s.data}#>'{input,file}','offset',${s.data}#>'{input,offset}'),
      'data',jsonb_build_object('url',${s.data}#>'{data,url}','cards',${s.data}#>'{data,cards}'))`,
    })
    .from(s)
    .where(and(eq(s.orgId, run.orgId), eq(s.runId, run.id), inArray(s.kind, ["tool_result", "tool_call"])))
    .orderBy(desc(s.seq))
    .limit(48);
  return toolEvidence(steps.reverse());
}
