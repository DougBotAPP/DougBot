import { and, desc, type Executor, eq, inArray, schema, sql } from "@dougbot/db";
import type { AnswerCard } from "@dougbot/ui/answer/cards";
import {
  type Claim,
  completeValuePrefix,
  normalizeFact,
  type Origin,
  phrasesIn,
  valueSpans,
  valuesIn,
} from "@dougbot/ui/answer/origins";
import { cutText } from "./format";

export type Evidence = { origin: Origin; text: string };
type Step = { kind: string; data: Record<string, unknown> };
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

/** Keep a reference only for a retrieved item or a built-in tool's own result. Never copy a note to chat. */
export function memoryEvidence(
  text: string,
  source: { retrieved?: string[]; search?: boolean; expanded?: string } = {},
): Evidence[] {
  const result: Evidence[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    const item =
      /^(?:- )?\[((?:fact|preference|decision|lesson|note|entity_profile|open_question|thread_summary|period_summary)\b[^\]]*)\] (?:id=([\da-f-]+) \((\d{4}-\d{2}-\d{2})\) )?(.+)/i.exec(
        line,
      );
    if (!item?.[4]) continue;
    const date = item[1]?.match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0] ?? item[3];
    const suffix = item[4].match(/ \(id ([^)]+)\)$/)?.[1];
    const ref = source.search
      ? item[2]
      : suffix && source.retrieved?.includes(suffix)
        ? suffix
        : index === 0
          ? source.expanded
          : undefined;
    const id = ref && uuid.test(ref) ? ref : undefined;
    result.push({
      origin: { kind: "memory", ...(date ? { date } : {}), ...(id ? { id } : {}) },
      text: item[4].replace(/ \(id [^)]+\)$/, ""),
    });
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
    const text = typeof d.evidenceChars === "number" ? d.content.slice(0, d.evidenceChars) : d.content;
    const connector = call.connector ?? call.service;
    if (typeof connector === "string" && connector && !call.builtIn) {
      out.push({ origin: { kind: "integration", label: cutText(connector, 80) }, text });
    } else if (call.builtIn && (d.name === "search_context" || d.name === "expand")) {
      out.push(
        ...memoryEvidence(
          text,
          d.name === "search_context"
            ? { search: true }
            : { expanded: typeof input?.item_id === "string" ? input.item_id : undefined },
        ),
      );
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
            text: completeValuePrefix([c.title, c.text, c.price, c.address].filter(Boolean).join("\n"), 3000),
          });
      }
    }
  }
  return out;
}

/** Literal matches are leads, not proof of causation. Suppress ambiguous matches rather than guessing which source. */
export function matchOrigins(body: string, evidence: Evidence[]): Claim[] {
  const text = completeValuePrefix(body, 16000).replace(/https?:\/\/\S+/g, "");
  const numbers = valuesIn(text).slice(0, 48);
  const values = new Set(numbers.map(normalizeFact));
  const phrases = phrasesIn(text).slice(0, 32);
  if (!numbers.length && !phrases.length) return [];
  const wanted = new Map(phrases.map((p) => [p, normalizeFact(p)]));
  const matches = new Map<string, Origin | null>();
  function add(key: string, origin: Origin) {
    const old = matches.get(key);
    if (old === origin || old === null) return;
    matches.set(key, old === undefined || JSON.stringify(old) === JSON.stringify(origin) ? origin : null);
  }
  let left = 180000;
  for (const entry of evidence) {
    if (left <= 0) break;
    const budget = Math.min(left, 16000, entry.text.length);
    const source = completeValuePrefix(entry.text, budget);
    left -= budget;
    const normalized = normalizeFact(source);
    // The client can attribute a value through its enclosing sentence. Neither edge of the
    // sentence may split a price, date or other measurement in the source.
    let inside: Uint8Array | undefined;
    for (const m of valueSpans(normalized)) {
      const fact = m[0];
      if (values.has(fact)) add(fact, entry.origin);
      if (wanted.size && fact.length > 1) {
        inside ??= new Uint8Array(normalized.length);
        inside.fill(1, m.index + 1, m.index + fact.length);
      }
    }
    for (const [part, phrase] of wanted) {
      for (let i = normalized.indexOf(phrase); i >= 0; i = normalized.indexOf(phrase, i + 1)) {
        if (inside?.[i] || inside?.[i + phrase.length]) continue;
        add(part, entry.origin);
        break;
      }
    }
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
      data: sql<Record<string, unknown>>`(select jsonb_build_object(
        'name', d->'name',
        'toolUseId', d->'toolUseId',
        'builtIn', d->'builtIn',
        'isError', d->'isError',
        'connector', d->'connector',
        'service', d->'service',
        'content', case
          when ${s.kind} <> 'tool_result' or d->'isError' = 'true'::jsonb or jsonb_typeof(d->'content') <> 'string' then null
          when d->>'name' in ('read_artifact', 'read_document', 'search_context', 'expand') then d->'content'
          when jsonb_typeof(d->'evidenceChars') = 'number'
            then to_jsonb(left(d->>'content', greatest(0, least(trunc((d->>'evidenceChars')::numeric), 16500))::int))
          else to_jsonb(left(d->>'content', 16500))
        end,
        'evidenceChars', d->'evidenceChars',
        'input', case
          when ${s.kind} = 'tool_call' then jsonb_build_object(
            'item_id', d#>'{input,item_id}',
            'artifact_id', d#>'{input,artifact_id}',
            'file', d#>'{input,file}',
            'offset', d#>'{input,offset}'
          )
          else null
        end,
        'data', case
          when ${s.kind} = 'tool_result' and d->'isError' is distinct from 'true'::jsonb then jsonb_build_object(
            'url', d#>'{data,url}',
            'cards', d#>'{data,cards}'
          )
          else null
        end
      ) from (select ${s.data} as d) _t)`,
    })
    .from(s)
    .where(and(eq(s.orgId, run.orgId), eq(s.runId, run.id), inArray(s.kind, ["tool_result", "tool_call"])))
    .orderBy(desc(s.seq))
    .limit(48);
  return toolEvidence(steps.reverse());
}
