// Index only the text already visible to the caller. Never surface hidden structured fields.
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function terms(s: string) {
  return new Set(
    s
      .toLowerCase()
      .normalize("NFKC")
      .match(/[\p{L}\p{N}]{4,}/gu) ?? [],
  );
}
/** Keep the source order and every dissenting result. The index contains only derived signals. */
export function recallEvidence(content: string, query: unknown, now = Date.now()): string {
  if (typeof query !== "string" || !query.trim() || content.length > 128000) return content;
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    return content;
  }
  const rows = record(raw) ? raw.results : raw;
  if (!Array.isArray(rows) || rows.length < 2 || rows.length > 100) return content;
  const wanted = terms(query.slice(0, 2000));
  const recent = /\b(latest|current|recent|recentes?|atuais|atual|hoje|today|newest)\b/iu.test(query);
  const signals = [];
  for (const [i, item] of rows.entries()) {
    if (!record(item) || typeof item.text !== "string") return content;
    const meta = record(item.metadata) ? item.metadata : {};
    const source = [item.document_id, meta.source].some((x) => typeof x === "string" && x.trim().length > 0);
    const context = typeof item.context === "string" ? item.context : "";
    const words = terms(item.text + " " + context);
    const overlap = [...wanted].filter((x) => words.has(x)).length;
    const event = item.occurred_start;
    const time = typeof event === "string" && /^\d{4}-\d\d-\d\d(T|$)/.test(event) ? Date.parse(event) : NaN;
    const dated = Number.isFinite(time) && time <= now;
    const fresh = dated && now - time <= 90 * 86400000;
    const score = overlap * 4 + Number(source) + Number(Boolean(context.trim())) + (recent && fresh ? 1 : 0);
    signals.push({ i, overlap, source, score, when: dated ? new Date(time).toISOString().slice(0, 10) : "unknown" });
  }
  const best = signals
    .filter((s) => s.overlap > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, 3);
  if (!best.length) return content;
  const hints = best.map(
    (s) => `#${s.i + 1} (matches ${s.overlap}, source ${s.source ? "listed" : "unknown"}, event ${s.when})`,
  );
  return `Reading order by query overlap and provenance, not a truth score. Compare conflicting results. ${hints.join("; ")}\n${content}`;
}
