import { cutWhole, splitWhole } from "@dougbot/ui/clip";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Message } from "../api/types";
import { replyOf } from "./reply";

type Row = { kind: string; key: string; message?: Message };
const change =
  /^(?:(?:por favor|consegue|você pode|pode|poderia|quero que|só|so|agora|please|can you|could you)[, ]+)*(?:trocar?|troque|mud[ae]r?|alter[ae]r?|substitu(?:a|i|ir)|corrige|corrija|corrigir|ajust[ae]r?|reescrev[ae]r?|tir[ae]r?|remov[ae]r?|colocar?|coloque|inclu[ai]|adicion[ae]r?|deix[ae]r?|edit|replace|change|remove|rewrite|fix|swap|cambia|sustituye|quita|reemplaza)\b/iu;

function plain(m: Message) {
  return (
    m.author.type === "agent" &&
    m.author.id &&
    m.agentRunId &&
    !m.local &&
    !m.longWork &&
    !m.liveRef &&
    !m.pinned &&
    !m.actions?.length &&
    !m.reactions?.length &&
    !m.mentionedAgentIds.length &&
    m.body.trim() &&
    m.body.length <= 16000 &&
    !/::\w+\[|```/.test(m.body) &&
    Object.keys(m.meta ?? {}).every(
      (k) => k === "origins" || k === "work" || k === "speedFallback" || k === "modelStandIn" || k === "handoff",
    )
  );
}

export function editRequest(previous: Message, ask: Message, agent: string | null) {
  const quote = replyOf(ask.meta);
  return Boolean(
    ask.author.type === "person" &&
      previous.author.id === agent &&
      previous.channelId === ask.channelId &&
      previous.threadId === ask.threadId &&
      (!quote || quote.messageId === previous.id) &&
      change.test(
        ask.body
          .trim()
          .replace(/^@\S+\s+/, "")
          .replace(/^gostei[, ]+mas\s+/i, ""),
      ) &&
      !/\b(?:outra versão|nova opção|alternativa|another version)\b/iu.test(ask.body) &&
      plain(previous),
  );
}

function commonEnds(a: string | string[], b: string | string[]) {
  let i = 0,
    j = 0;
  while (i < a.length && a[i] === b[i]) i++;
  while (j < Math.min(a.length, b.length) - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  return { i, j };
}

export function changedSpan(before: string, after: string) {
  const a = splitWhole(before),
    b = splitWhole(after);
  const { i, j } = commonEnds(a, b);
  return {
    left: a.slice(0, i).join(""),
    right: a.slice(a.length - j).join(""),
    removed: a.slice(i, a.length - j),
    added: b.slice(i, b.length - j),
  };
}

// An unchanged prefix ending at a grapheme boundary in both replies suffices. Otherwise
// the sum of matching code units bounds how many units whole graphemes can keep.
function similar(a: string, b: string) {
  const minimum = Math.max(4, Math.ceil(Math.max(a.length, b.length) * 0.45));
  if (Math.min(a.length, b.length) < minimum) return false;
  const prefix = a.slice(0, minimum);
  if (b.startsWith(prefix) && cutWhole(a, minimum) === prefix && cutWhole(b, minimum) === prefix) return true;
  const { i, j } = commonEnds(a, b);
  if (i + j < minimum) return false;
  const complex = /[\r\u0100-\uffff]/;
  if (!complex.test(a) && !complex.test(b)) return true;
  const span = changedSpan(a, b);
  return span.left.length + span.right.length >= minimum;
}

// Fold only consecutive, closely matching replies. Keep server ids for actions and never mutate cached history.
export function rewriteRows<T extends Row>(rows: T[], focus?: string | null, arrived?: string): T[] {
  let result: T[] | undefined;
  let anchor = -1;
  let versions: NonNullable<Message["rewrite"]>["versions"] | undefined;
  let previous: Message | undefined;
  for (let at = 0; at < rows.length; at++) {
    const row = rows[at] as T;
    const m = row.kind === "message" ? row.message : undefined;
    const last = previous;
    previous = m;
    if (m?.author.type === "agent") {
      const original = (result ?? rows)[anchor];
      const prev = original?.message;
      if (
        last?.author.type === "person" &&
        !last.local &&
        prev &&
        original &&
        prev.id !== focus &&
        m.id !== focus &&
        m.agentRunId !== prev.agentRunId &&
        m.channelId === last.channelId &&
        m.threadId === last.threadId &&
        editRequest(prev, last, m.author.id) &&
        plain(m) &&
        m.body !== prev.body &&
        !last.receipts?.handled.some((h) => h.agentId === m.author.id && h.runId && h.runId !== m.agentRunId) &&
        similar(prev.body, m.body)
      ) {
        result ??= rows.slice(0, at);
        // Copy existing history only once. Subsequent corrections append to this projection's own list.
        versions ??= prev.rewrite?.versions.slice() ?? [];
        versions.push({ id: prev.id, body: prev.body, ask: last.body.trim().replace(/^@\S+\s+/u, "") });
        result[anchor] = {
          ...original,
          key: row.key,
          message: { ...m, rewrite: { versions, animate: arrived === m.id } },
        };
        continue;
      }
      anchor = result?.length ?? at;
      versions = undefined;
    } else if (m?.author.type !== "person" || last?.author.type === "person") anchor = -1;
    result?.push(row);
  }
  return result ?? rows;
}

export function useRewriteRows<T extends Row>(rows: T[], focus?: string | null) {
  const previousTail = useRef<string | undefined>(undefined);
  const tail = rows.at(-1)?.message?.id;
  const projected = useMemo(() => {
    const ask = rows.at(-2)?.message;
    return rewriteRows(rows, focus, ask && previousTail.current === ask.id ? tail : undefined);
  }, [rows, focus, tail]);
  useLayoutEffect(() => {
    previousTail.current = tail;
  }, [tail]);
  return projected;
}

export function rewriteFrame(span: ReturnType<typeof changedSpan>, progress: number) {
  const { left, right, removed, added } = span;
  const n = Math.floor(progress * (removed.length + added.length));
  return {
    left,
    right,
    marked:
      n < removed.length ? removed.slice(0, removed.length - n).join("") : added.slice(0, n - removed.length).join(""),
  };
}

export function useRewriteFrame(m: Message, reduced: boolean) {
  const before = m.rewrite?.versions.at(-1)?.body;
  const [active, setActive] = useState(() => (!reduced && m.rewrite?.animate ? m.id : null));
  const [progress, setProgress] = useState(0);
  const span = useMemo(
    () => (!reduced && before && active === m.id ? changedSpan(before, m.body) : null),
    [active, before, m.body, m.id, reduced],
  );
  useEffect(() => {
    if (!span) return;
    const start = Date.now();
    const duration = Math.min(1450, Math.max(440, (span.added.length + span.removed.length) * 65));
    const timer = setInterval(() => {
      const p = (Date.now() - start - 160) / duration;
      if (p >= 1) {
        clearInterval(timer);
        setActive(null);
      } else if (p > 0) setProgress(p);
    }, 32);
    return () => clearInterval(timer);
  }, [span]);
  return span ? rewriteFrame(span, progress) : null;
}

export function editing(messages: readonly Message[], agent: string | null, trigger?: string | null) {
  const ask = messages.at(-1),
    previous = messages.findLast((m) => m.author.type === "agent");
  return Boolean(ask && previous && (!trigger || trigger === ask.id) && editRequest(previous, ask, agent));
}
