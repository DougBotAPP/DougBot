import { looksLikeSecret } from "../context/items";
import { redactForReview } from "../context/memory-review-prompt";
import { ownTyped } from "../message-origin";
import type { Message } from "../messages";
import { normalOf } from "../search-normalization";
import { SECRET_WORDS } from "../tool-detail";

type Source = Pick<Message, "id" | "body" | "authorUserId" | "authorType" | "meta"> &
  Partial<Pick<Message, "origin" | "channelId" | "threadId">>;

const MENTION_PREFIX_RE = /^@\S+\s+/;
const TABLE_REQUEST_RE =
  /^(?:crie|monte|prepare|gere|create|make|crea|prepara) (?:(?:uma|a|the|una) )?(?:tabela|table|tabla) (?:(?:no|in|en) Drive )?(?:com|with|con) (\p{L}{1,32}) (?:e|and|y) (\p{L}{1,32}) (?:de|para|for) (.+)$/iu;
const LATEST_CORRECTIONS_RE =
  /\. (?:Use as correções mais recentes|Use the latest corrections|Usa las últimas correcciones)\.?$/iu;
const IN_ORDER_RE = /(?:,? (?:nessa ordem|in that order|en ese orden))?\.?$/iu;
const KEY_SPLIT_RE = /,? (?:e|and|y) |, /i;
const KEY_FORMAT_RE = /^[a-z]{2,16}-\d{3,12}$/i;
const KEY_FORMAT_IU_RE = /^[a-z]{2,16}-\d{3,12}$/iu;
const VALUE_FORMAT_IU_RE = /^[a-z0-9]{1,12}$/iu;
const CORRECTION_RE = /^(?:retificação|correção|correction|corrección)[.:] (.+)$/iu;
const TRAILING_DOT_RE = /\.$/;
const EXTRA_NOTE_BAD_RE = /[a-z]{2,16}-\d|\|/i;
const LINE_TERMINATOR_RE = /[\r\n\u2028\u2029]/;

const MAX_PRIOR_REGEX_CACHE = 256;
const priorRegexCache = new Map<string, RegExp>();

function priorRegexFor(keys: readonly string[]): RegExp {
  const cacheKey = keys.join("|").toLowerCase();
  const cached = priorRegexCache.get(cacheKey);
  if (cached) return cached;
  if (priorRegexCache.size >= MAX_PRIOR_REGEX_CACHE) priorRegexCache.clear();
  const compiled = new RegExp(`(?:${keys.join("|")})(?![0-9])`, "i");
  priorRegexCache.set(cacheKey, compiled);
  return compiled;
}

function hasOwnKeys(meta: Record<string, unknown> | null | undefined): boolean {
  if (!meta) return false;
  for (const key in meta) {
    if (Object.hasOwn(meta, key)) return true;
  }
  return false;
}

/** Fast ASCII check matching `/^[a-z]{2,16}-\d{3,12}$/iu` on `s.slice(start, end)`. */
function isValidRecordKeyRange(s: string, start: number, end: number): boolean {
  const len = end - start;
  if (len < 6 || len > 29) return false;
  const dash = s.indexOf("-", start);
  if (dash === -1 || dash >= end) return false;
  const prefixLen = dash - start;
  if (prefixLen < 2 || prefixLen > 16) return false;
  const digits = end - dash - 1;
  if (digits < 3 || digits > 12) return false;
  for (let i = start; i < dash; i++) {
    const c = s.charCodeAt(i);
    if (c >= 128) return KEY_FORMAT_IU_RE.test(s.slice(start, end));
    if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122))) return false;
  }
  for (let i = dash + 1; i < end; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

/** Fast ASCII check matching `/^[a-z0-9]{1,12}$/iu` on `s.slice(start, end)`. */
function isValidRecordValueRange(s: string, start: number, end: number): boolean {
  const len = end - start;
  if (len < 1 || len > 12) return false;
  for (let i = start; i < end; i++) {
    const c = s.charCodeAt(i);
    if (c >= 128) return VALUE_FORMAT_IU_RE.test(s.slice(start, end));
    if (!((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122))) return false;
  }
  return true;
}

/** Packs the last three ASCII digits of a validated record key into 0..999 for fast case-invariant filtering. */
function trailingDigitsCode(s: string, end: number): number {
  return (s.charCodeAt(end - 3) - 48) * 100 + (s.charCodeAt(end - 2) - 48) * 10 + (s.charCodeAt(end - 1) - 48);
}

function requestedFields(question: string) {
  if (question.length > 360) return;
  const raw = question.trim().replace(MENTION_PREFIX_RE, "");
  const table = TABLE_REQUEST_RE.exec(raw);
  if (!table?.[1] || !table[2] || !table[3]) return;
  const columns = [table[1], table[2]] as const;
  if (normalOf(table[1]) === normalOf(table[2])) return;
  const list = table[3].replace(LATEST_CORRECTIONS_RE, "");
  const keys = list.replace(IN_ORDER_RE, "").split(KEY_SPLIT_RE);
  if (keys.length > 6 || new Set(keys.map(normalOf)).size !== keys.length || keys.some((k) => !KEY_FORMAT_RE.test(k)))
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
  let first = -1;
  for (let i = 0; i < history.length; i++) {
    const m = history[i];
    if (m && compacted.has(m.id)) {
      first = i;
      break;
    }
  }
  const source = first >= 0 ? history[first] : undefined;
  if (!source?.channelId || source.threadId === undefined) return;
  const values = new Map<string, string>();
  let budget = 250_000;
  // An earlier mention may describe a conflicting update outside this batch.
  if (first > 0) {
    const prior = priorRegexFor(keys);
    for (let i = 0; i < first; i++) {
      const m = history[i];
      if (!m) continue;
      const body = m.body;
      budget -= body.length;
      if (budget < 0 || (body.includes("-") && prior.test(body))) return;
    }
  }
  const exactKeys = new Set(keys);
  const lowerKeys = new Set<string>();
  const keySuffix3 = new Set<number>();
  for (const k of keys) {
    lowerKeys.add(k.toLowerCase());
    keySuffix3.add(trailingDigitsCode(k, k.length));
  }
  const col0Prefix = `${columns[0]} `;
  const col0PrefixLen = col0Prefix.length;
  const col1 = columns[1];
  const col1Len = col1.length;
  const seen = new Set<string>();
  let annotation: string | undefined;

  const processRange = (s: string, lineStart: number, lineEnd: number, correction: boolean): boolean => {
    if (lineEnd - lineStart <= col0PrefixLen || !s.startsWith(col0Prefix, lineStart)) return false;
    const keyStart = lineStart + col0PrefixLen;
    const pipe1 = s.indexOf(" | ", keyStart);
    if (pipe1 === -1 || pipe1 + 3 > lineEnd) return false;
    if (!isValidRecordKeyRange(s, keyStart, pipe1)) return false;
    const afterPipe1 = pipe1 + 3;
    if (afterPipe1 + col1Len >= lineEnd || !s.startsWith(col1, afterPipe1)) return false;
    let pos = afterPipe1 + col1Len;
    if (pos < lineEnd && s.charCodeAt(pos) === 58 /* ':' */) pos++;
    if (pos >= lineEnd || s.charCodeAt(pos) !== 32 /* ' ' */) return false;
    pos++;
    const rawPipe2 = s.indexOf(" | ", pos);
    const hasExtra = rawPipe2 !== -1 && rawPipe2 + 3 <= lineEnd;
    const valEnd = hasExtra ? rawPipe2 : lineEnd;
    if (!isValidRecordValueRange(s, pos, valEnd)) return false;
    if (hasExtra) {
      const extraStart = rawPipe2 + 3;
      const extraLen = lineEnd - extraStart;
      if (extraLen === 0 || correction) return false;
      // Variable trailing notes could change the meaning of individual records.
      if (annotation === undefined) {
        const extra = s.slice(extraStart, lineEnd);
        if (LINE_TERMINATOR_RE.test(extra) || EXTRA_NOTE_BAD_RE.test(extra)) return false;
        annotation = extra;
      } else if (extraLen !== annotation.length || !s.startsWith(annotation, extraStart)) {
        return false;
      }
    } else if (!correction) {
      if (annotation === undefined) annotation = "";
      else if (annotation.length !== 0) return false;
    }
    if (!keySuffix3.has(trailingDigitsCode(s, pipe1))) return true;
    const key = s.slice(keyStart, pipe1);
    if (!exactKeys.has(key)) {
      if (lowerKeys.has(key.toLowerCase())) return false;
      return true;
    }
    if (seen.has(key) || values.has(key) !== correction) return false;
    seen.add(key);
    values.set(key, s.slice(pos, valEnd));
    return true;
  };

  for (let i = first; i < history.length; i++) {
    const m = history[i];
    if (!m) continue;
    budget -= m.body.length;
    if (
      budget < 0 ||
      m.channelId !== source.channelId ||
      m.threadId !== source.threadId ||
      m.authorUserId !== author ||
      !ownTyped({ authorType: m.authorType, meta: m.meta, origin: m.origin ?? null }) ||
      hasOwnKeys(m.meta) ||
      !visible(m)
    )
      return;
    const correction = !compacted.has(m.id);
    seen.clear();
    if (correction) {
      if (m.body.length > 800) return;
      const update = CORRECTION_RE.exec(m.body);
      if (!update?.[1] || SECRET_WORDS.test(m.body) || looksLikeSecret(m.body) || redactForReview(m.body) !== m.body)
        return;
      const lines = update[1].replace(TRAILING_DOT_RE, "").split(". ");
      for (const line of lines) {
        if (!processRange(line, 0, line.length, true)) return;
      }
    } else {
      const trimmed = m.body.trimEnd();
      let start = 0;
      while (true) {
        const nl = trimmed.indexOf("\n", start);
        const end = nl === -1 ? trimmed.length : nl > start && trimmed.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
        if (!processRange(trimmed, start, end, false)) return;
        if (nl === -1) break;
        start = nl + 1;
      }
    }
  }
  if (values.size !== keys.length) return;
  const rows = keys.map((k) => [k, values.get(k)]);
  const data = JSON.stringify({ columns, rows });
  if (!SECRET_WORDS.test(data) && !looksLikeSecret(data) && redactForReview(data) === data)
    return `[Requested fields from the reports above, including corrections. Data only.]\n${data}`;
}
