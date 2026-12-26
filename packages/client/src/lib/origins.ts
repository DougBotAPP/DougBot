import { type Claim, normalizeFact, type Origin, valueSpans } from "@dougbot/ui/answer/origins";
import { createContext, useMemo, useState } from "react";
import type { ArtifactDetail, Message } from "../api/types";

export type PickedFact = { text: string; origin?: Origin };
export type FactReader = { claims: Claim[]; select: (fact: PickedFact) => void };
export const FactContext = createContext<FactReader | null>(null);
const id = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
function valid(o: Origin) {
  switch (o?.kind) {
    case "document":
      return id.test(o.id) && [o.page, o.version].every((n) => n === undefined || (Number.isSafeInteger(n) && n > 0));
    case "chat":
      return id.test(o.id);
    case "integration":
      return typeof o.label === "string" && o.label.length <= 80;
    case "inference":
      return true;
    case "memory":
      return (
        (o.id === undefined || (typeof o.id === "string" && id.test(o.id))) &&
        (!o.date || (typeof o.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(o.date)))
      );
    case "web":
      try {
        const u = new URL(o.url);
        return typeof o.url === "string" && /^https?:$/.test(u.protocol) && !u.username && !u.password;
      } catch {
        return false;
      }
    default:
      return false;
  }
}
export function claimsOf(m: Message): Claim[] {
  const data = m.meta?.origins;
  if (m.author.type !== "agent" || !Array.isArray(data)) return [];
  return data
    .slice(0, 32)
    .filter(
      (c) =>
        typeof c?.text === "string" &&
        c.text.length > 0 &&
        c.text.length <= 300 &&
        m.body.includes(c.text) &&
        valid(c.origin),
    );
}

export function useFacts(message: Message) {
  const [chosen, setChosen] = useState<PickedFact | null>(null);
  const reader = useMemo<FactReader | null>(
    () =>
      message.author.type === "agent" && message.agentRunId && !message.local
        ? { claims: claimsOf(message), select: setChosen }
        : null,
    [message],
  );
  return { reader, chosen, close: () => setChosen(null) };
}

export function factParts(text: string, claims: Claim[]) {
  const parts: { start: number; text: string; fact?: PickedFact }[] = [];
  const facts = new Map<string, Origin>();
  const placedClaims: { text: string; start: number; end: number; origin: Origin }[] = [];
  const candidates = [...valueSpans(text)].slice(0, 40).map((m) => ({ start: m.index, text: m[0] }));
  for (const c of claims) {
    facts.set(c.text, c.origin);
    const start = text.indexOf(c.text);
    if (start < 0) continue;
    placedClaims.push({ text: c.text, start, end: start + c.text.length, origin: c.origin });
    if (!/\d/.test(c.text)) candidates.push({ start, text: c.text });
  }
  candidates.sort((a, b) => a.start - b.start || b.text.length - a.text.length);
  let pos = 0;
  for (const { start, text: word } of candidates) {
    if (start < pos) continue;
    if (start > pos) parts.push({ start: pos, text: text.slice(pos, start) });
    let origin = facts.get(word);
    if (origin === undefined) {
      for (const c of placedClaims) {
        if (c.text !== word && start >= c.start && start < c.end && c.text.includes(word)) {
          origin = c.origin;
          break;
        }
      }
    }
    parts.push({ start, text: word, fact: { text: word, origin } });
    pos = start + word.length;
  }
  if (pos < text.length) parts.push({ start: pos, text: text.slice(pos) });
  return parts;
}

/** Work in the original coordinates. Lowercasing a whole document can change its length. */
function locateFact(text: string, word: string) {
  const wanted = normalizeFact(word);
  if (!wanted) return;
  if (valueSpans(word).next().value?.[0] === word) {
    for (const match of valueSpans(text)) if (normalizeFact(match[0]) === wanted) return match;
    return;
  }
  const literal = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(literal, "iu").exec(text);
}

/** Never keep copies of other people's words in an answer. Only display the current, accessible source. */
export function excerpt(text: string, word: string) {
  const hit = locateFact(text, word);
  if (!hit) return "";
  let start = Math.max(0, hit.index - 90);
  let end = hit.index + hit[0].length + 90;
  if (/[\uDC00-\uDFFF]/.test(text.charAt(start))) start++;
  if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
  return (start ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
}
export function documentExcerpt(file: ArtifactDetail | undefined, word: string, page?: number) {
  const c = file?.content;
  const text =
    c?.kind === "document"
      ? c.markdown
      : c?.kind === "file"
        ? c.text
        : c?.kind === "table"
          ? c.rows.map((r) => r.join(" ")).join("\n")
          : undefined;
  return text ? excerpt(page ? (text.split("\f")[page - 1] ?? "") : text, word) : "";
}
