import { looksLikeSecret } from "../context/items";
import { redactForReview } from "../context/memory-review-prompt";
import { ownTyped, plainTextMeta } from "../message-origin";
import type { Message } from "../messages";
import { normalOf } from "../search-normalization";
import { SECRET_WORDS } from "../tool-detail";
import { asksForAnswer, comparesRecords } from "../tool-loading";

type Report = Pick<Message, "id" | "body" | "meta" | "authorType"> &
  Partial<Pick<Message, "origin" | "channelId" | "threadId">>;

// biome-ignore lint/suspicious/noControlCharactersInRegex: rejects C0/C1 control characters except tab, LF and CR without copying body
const DISALLOWED_CTRL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;

// Only the first differing integer can be the counter. Rebuild each following
// line verbatim to check every character, including leading zeroes and spaces.
function counter(a: string, b: string) {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  while (i && /[0-9]/.test(a[i - 1] as string)) i--;
  const first = /^\d{1,12}(?!\d)/.exec(a.slice(i))?.[0];
  const next = /^\d{1,12}(?!\d)/.exec(b.slice(i))?.[0];
  if (!first || !next) return;
  const step = Number(next) - Number(first);
  if (Math.abs(step) !== 1) return;
  const width = first.startsWith("0") || next.startsWith("0") ? Math.max(first.length, next.length) : 0;
  const prefix = a.slice(0, i);
  const suffix = a.slice(i + first.length);
  if (prefix + first.padStart(width, "0") + suffix !== a) return;
  return { first, step, prefix, suffix, width };
}

function ranges(body: string, asked: Set<number>) {
  const eol = body.includes("\r") ? "\r\n" : "\n";
  const lines = body.split(eol);
  if (lines.length < 8) return;
  const out: string[] = [];
  for (let i = 0; i < lines.length; ) {
    const first = lines[i] as string;
    const second = lines[i + 1];
    let end = i + 1;
    if (first.length >= 8 && first.length <= 512 && second !== undefined) {
      if (first === second && first.trim()) {
        while (lines[end] === first) end++;
        if (end - i >= 5) {
          out.push(first, `[Previous line occurs ${end - i} times in total.]`);
          i = end;
          continue;
        }
      } else {
        const c = counter(first, second);
        if (c) {
          let last = c.first;
          for (; end < lines.length; end++) {
            const n = Number(c.first) + (end - i) * c.step;
            if (n < 0 || asked.has(n)) break;
            const digits = String(n).padStart(c.width, "0");
            if (c.prefix + digits + c.suffix !== lines[end]) break;
            last = digits;
          }
          if (end - i >= 6) {
            out.push(
              first,
              `[Consecutive lines. Only ${c.first} changes, by ${c.step > 0 ? "+1" : "-1"} per line through ${last}.]`,
              lines[end - 1] as string,
            );
            i = end;
            continue;
          }
        }
      }
    }
    out.push(first);
    i++;
  }
  const compact = out.join(eol);
  if (compact.length * 3 <= body.length && compact.length <= 5000) return compact;
}

// A draft about named records can keep their rows verbatim. Tasks about
// a whole list or a range may require every row in the output.
function recordDraft(message: string) {
  if (message.length > 360 || /[\r\n`<>]|https?:\/\//i.test(message)) return false;
  const text = normalOf(message.trim().replace(/^@\S+\s+/, ""));
  return (
    /^(?:crie|monte|prepare|gere|escreva|redija|create|make|write|draft|crea|prepara|escribe) (?:um |uma |un |una |a |an |the )?(?:tabela|documento|relatorio|resumo|rascunho|nota|table|document|report|summary|note|tabla|informe|resumen)\b/.test(
      text,
    ) &&
    /\b[a-z]{2,16}-\d{3,12}\b/.test(text) &&
    !/\d\s*(?:a|to|[-–—…]|\.{2,})\s*(?:[a-z]{2,16}-)?\d/.test(text) &&
    !/\b(?:todos?|todas?|tudo|entre|ate|cada|inteir[ao]|complet[ao]|integral|copie|reproduza|all|every|each|entire|full|between|through|copy|verbatim|hasta|completo)\b/.test(
      text,
    )
  );
}

/** A run-local view under the same authorization as a table excerpt. Keep each
 * exception and every explicitly requested record. The original stays readable. */
export function reportRanges(question: string, triggerId: string, channel: string, thread: string | null) {
  if (!asksForAnswer(question) && !comparesRecords(question) && !recordDraft(question)) return;
  const asked = new Set((question.match(/\d+/g) ?? []).map(Number));

  let budget = 250_000;
  return (m: Report) => {
    if (
      m.id === triggerId ||
      m.channelId !== channel ||
      m.threadId !== thread ||
      m.body.length < 1500 ||
      m.body.length > Math.min(budget, 100_000) ||
      !ownTyped({ authorType: m.authorType, origin: m.origin ?? null, meta: m.meta }) ||
      !plainTextMeta(m.meta)
    )
      return;
    budget -= m.body.length;
    if (
      !m.body.includes("\n") ||
      /[`<>\p{Cf}\p{Zl}\p{Zp}]|\[(?:Consecutive lines|Previous line occurs)/iu.test(m.body) ||
      (m.body.includes("\r") && /\r(?!\n)|(?<!\r)\n/.test(m.body)) ||
      DISALLOWED_CTRL.test(m.body) ||
      SECRET_WORDS.test(m.body)
    )
      return;
    const short = ranges(m.body, asked);
    if (short && !looksLikeSecret(m.body) && redactForReview(m.body) === m.body) return short;
  };
}
