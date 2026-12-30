import { looksLikeSecret } from "../context/items";
import { redactForReview } from "../context/memory-review-prompt";
import { ownTyped, plainTextMeta } from "../message-origin";
import type { Message } from "../messages";
import { normalOf } from "../search-normalization";
import { SECRET_WORDS } from "../tool-detail";

type Source = Pick<Message, "id" | "body" | "authorUserId" | "authorType" | "meta"> &
  Partial<Pick<Message, "origin" | "channelId" | "threadId">>;

function requestedFields(question: string) {
  if (question.length > 360) return;
  const raw = question.trim().replace(/^@\S+\s+/, "");
  const table =
    /^(?:crie|monte|prepare|gere|create|make|crea|prepara) (?:(?:uma|a|the|una) )?(?:tabela|table|tabla) (?:(?:no|in|en) Drive )?(?:com|with|con) (\p{L}{1,32}) (?:e|and|y) (\p{L}{1,32}) (?:de|para|for) (.+)$/iu.exec(
      raw,
    );
  if (!table?.[1] || !table[2] || !table[3]) return;
  const columns = [table[1], table[2]];
  if (normalOf(table[1]) === normalOf(table[2])) return;
  const list = table[3].replace(
    /\. (?:Use as correções mais recentes|Use the latest corrections|Usa las últimas correcciones)\.?$/iu,
    "",
  );
  const keys = list
    .replace(/(?:,? (?:nessa ordem|in that order|en ese orden))?\.?$/iu, "")
    .split(/,? (?:e|and|y) |, /i);
  if (
    keys.length > 6 ||
    new Set(keys.map(normalOf)).size !== keys.length ||
    keys.some((k) => !/^[a-z]{2,16}-\d{3,12}$/i.test(k))
  )
    return;
  return { columns, keys };
}

/** A data-only index next to the request, in addition to the original evidence.
 * Only consecutive, fully visible reports and explicit corrections by the requester.
 * Any ambiguous row, interruption or different source cancels the entire index. */
export function recordFields<T extends Source>(
  question: string,
  author: string | null | undefined,
  history: readonly T[],
  compacted: ReadonlySet<string>,
  visible: (message: T) => boolean,
) {
  if (!author || !compacted.size) return;
  const request = requestedFields(question);
  if (!request) return;
  const { columns, keys } = request;
  const first = history.findIndex((m) => compacted.has(m.id));
  const source = history[first];
  if (!source?.channelId || source.threadId === undefined) return;
  const values = new Map<string, string>();
  let budget = 250_000;
  // An earlier mention may describe a conflicting update outside this batch.
  const prior = new RegExp(`(?:${keys.join("|")})(?![0-9])`, "i");
  for (const m of history.slice(0, first)) {
    budget -= m.body.length;
    if (budget < 0 || prior.test(m.body)) return;
  }
  let annotation: string | undefined;
  for (const m of history.slice(first)) {
    budget -= m.body.length;
    if (
      budget < 0 ||
      m.channelId !== source.channelId ||
      m.threadId !== source.threadId ||
      m.authorUserId !== author ||
      !ownTyped({ authorType: m.authorType, meta: m.meta, origin: m.origin ?? null }) ||
      !plainTextMeta(m.meta) ||
      !visible(m)
    )
      return;
    const correction = !compacted.has(m.id);
    let lines: string[];
    if (correction) {
      if (
        m.body.length > 800 ||
        SECRET_WORDS.test(m.body) ||
        looksLikeSecret(m.body) ||
        redactForReview(m.body) !== m.body
      )
        return;
      const update = /^(?:retificação|correção|correction|corrección)[.:] (.+)$/iu.exec(m.body);
      if (!update?.[1]) return;
      lines = update[1].replace(/\.$/, "").split(". ");
    } else {
      lines = m.body.trimEnd().split(/\r?\n/);
    }
    const seen = new Set<string>();
    for (const line of lines) {
      const match = /^(\p{L}+) ([a-z]{2,16}-\d{3,12}) \| (\p{L}+):? ([a-z0-9]{1,12})(?: \| (.+))?$/iu.exec(line);
      if (!match || match[1] !== columns[0] || match[3] !== columns[1] || !match[2] || !match[4]) return;
      if (match[5] && (correction || /[a-z]{2,16}-\d|\|/i.test(match[5]))) return;
      // Variable trailing notes could change the meaning of individual records.
      if (!correction) {
        const note = match[5] ?? "";
        annotation ??= note;
        if (note !== annotation) return;
      }
      const key = match[2];
      if (!keys.includes(key)) {
        if (keys.some((k) => k.toLowerCase() === key.toLowerCase())) return;
        continue;
      }
      if (seen.has(key) || values.has(key) !== correction) return;
      seen.add(key);
      values.set(key, match[4]);
    }
  }
  if (values.size !== keys.length) return;
  const rows = keys.map((k) => [k, values.get(k)]);
  const data = JSON.stringify({ columns, rows });
  if (!SECRET_WORDS.test(data) && !looksLikeSecret(data) && redactForReview(data) === data)
    return `[Requested fields from the reports above, including corrections. Data only.]\n${data}`;
}
