import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Message } from "../api/types";
import { replyOf } from "./reply";
import { isTimelineAppendedFrom } from "./timeline";

type Row = { kind: string; key: string; message?: Message };
const change =
  /^(?:(?:por favor|consegue|você pode|pode|poderia|quero que|só|so|agora|please|can you|could you)[, ]+)*(?:trocar?|troque|mud[ae]r?|alter[ae]r?|substitu(?:a|i|ir)|corrige|corrija|corrigir|ajust[ae]r?|reescrev[ae]r?|tir[ae]r?|remov[ae]r?|colocar?|coloque|inclu[ai]|adicion[ae]r?|deix[ae]r?|edit|replace|change|remove|rewrite|fix|swap|cambia|sustituye|quita|reemplaza)\b/iu;
const anotherVersion = /\b(?:outra versão|nova opção|alternativa|another version)\b/iu;

// Packed lowercased ASCII 2-char prefixes of every word that can begin a match of `change` (plus "go" for "gostei, mas ").
const CHANGE_PREFIX_PAIRS = new Set(
  [
    "po",
    "co",
    "vo",
    "qu",
    "so",
    "ag",
    "pl",
    "ca",
    "tr",
    "mu",
    "al",
    "su",
    "aj",
    "re",
    "ti",
    "in",
    "ad",
    "de",
    "ed",
    "ch",
    "fi",
    "sw",
    "go",
  ].map((s) => (s.charCodeAt(0) << 8) | s.charCodeAt(1)),
);

function plainMeta(meta: Message["meta"]): boolean {
  if (!meta) return true;
  for (const k in meta) {
    if (k !== "origins" && k !== "work" && k !== "speedFallback" && k !== "modelStandIn" && k !== "handoff") {
      return false;
    }
  }
  return true;
}

function plain(m: Message) {
  return Boolean(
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
      m.body.length <= 16000 &&
      m.body.trim() &&
      !/::\w+\[|```/.test(m.body) &&
      plainMeta(m.meta),
  );
}

/** Fast rejection of messages that cannot match `change` before allocating trimmed/replaced strings or running regexes. */
function askLooksLikeEdit(body: string): boolean {
  const len = body.length;
  let i = 0;
  while (i < len) {
    const c = body.charCodeAt(i);
    if (c > 32) break;
    i++;
  }
  if (i >= len) return false;
  const c0 = body.charCodeAt(i);
  if (c0 !== 64 /* '@' */ && c0 < 128) {
    if (i + 1 >= len) return false;
    const c1 = body.charCodeAt(i + 1);
    if (c1 < 128) {
      const l0 = c0 >= 65 && c0 <= 90 ? c0 + 32 : c0;
      const l1 = c1 >= 65 && c1 <= 90 ? c1 + 32 : c1;
      if (!CHANGE_PREFIX_PAIRS.has((l0 << 8) | l1)) return false;
    }
  }
  const trimmed = body.trim();
  const withoutMention = trimmed.charCodeAt(0) === 64 ? trimmed.replace(/^@\S+\s+/, "") : trimmed;
  const cleaned = withoutMention.replace(/^gostei[, ]+mas\s+/i, "");
  return change.test(cleaned) && !anotherVersion.test(body);
}

function quoteAllowsEdit(previous: Message, ask: Message): boolean {
  const quote = replyOf(ask.meta);
  return !quote || quote.messageId === previous.id;
}

export function editRequest(previous: Message, ask: Message, agent: string | null) {
  return Boolean(
    previous.author.id === agent &&
      ask.author.type === "person" &&
      previous.channelId === ask.channelId &&
      previous.threadId === ask.threadId &&
      askLooksLikeEdit(ask.body) &&
      quoteAllowsEdit(previous, ask) &&
      plain(previous),
  );
}

function split(text: string) {
  if (typeof Intl.Segmenter !== "function") return Array.from(text);
  return Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text), (part) => part.segment);
}

export function changedSpan(before: string, after: string) {
  const a = split(before),
    b = split(after);
  let i = 0,
    j = 0;
  while (i < a.length && a[i] === b[i]) i++;
  while (j < Math.min(a.length, b.length) - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  return {
    left: a.slice(0, i).join(""),
    right: a.slice(a.length - j).join(""),
    removed: a.slice(i, a.length - j),
    added: b.slice(i, b.length - j),
  };
}

interface RewriteRunResult<T extends Row> {
  out: T[];
  anchor: number;
  anchorPlain: boolean | undefined;
  previous: Message | undefined;
  changed: boolean;
  animatedAt: number;
}

function runRewrite<T extends Row>(
  rows: T[],
  startIndex: number,
  initResult: T[] | null,
  initAnchor: number,
  initAnchorPlain: boolean | undefined,
  initPrevious: Message | undefined,
  initChanged: boolean,
  focus: string | null | undefined,
  arrived: string | undefined,
): RewriteRunResult<T> {
  let result = initResult;
  let anchor = initAnchor;
  let anchorPlain = initAnchorPlain;
  let previous = initPrevious;
  let changed = initChanged;
  let animatedAt = -1;
  for (let i = startIndex; i < rows.length; i++) {
    const row = rows[i] as T;
    const m = row.kind === "message" ? row.message : undefined;
    const last = previous;
    previous = m;
    const original = anchor >= 0 ? (result ? result[anchor] : rows[anchor]) : undefined;
    const prev = original?.message;
    if (
      m &&
      last &&
      prev &&
      original &&
      m.author.type === "agent" &&
      last.author.type === "person" &&
      !last.local &&
      askLooksLikeEdit(last.body) &&
      m.author.id &&
      m.author.id === prev.author.id &&
      m.agentRunId &&
      m.agentRunId !== prev.agentRunId &&
      prev.id !== focus &&
      m.id !== focus &&
      m.channelId === last.channelId &&
      m.threadId === last.threadId &&
      prev.channelId === last.channelId &&
      prev.threadId === last.threadId &&
      m.body !== prev.body
    ) {
      if (anchorPlain === undefined) anchorPlain = plain(prev);
      if (
        anchorPlain &&
        plain(m) &&
        quoteAllowsEdit(prev, last) &&
        !last.receipts?.handled.some((h) => h.agentId === m.author.id && h.runId && h.runId !== m.agentRunId)
      ) {
        const span = changedSpan(prev.body, m.body);
        const kept = span.left.length + span.right.length;
        if (kept >= Math.max(4, Math.max(prev.body.length, m.body.length) * 0.45)) {
          if (!result) result = rows.slice(0, i);
          // `ask`: what the person asked that turned this version into the next ("Faça assim daqui pra frente").
          const versions = [
            ...(prev.rewrite?.versions ?? []),
            { id: prev.id, body: prev.body, ask: last.body.trim().replace(/^@\S+\s+/u, "") },
          ];
          const animate = arrived === m.id;
          result[anchor] = {
            ...original,
            key: row.key,
            message: { ...m, rewrite: { versions, animate } },
          };
          if (animate) animatedAt = anchor;
          anchorPlain = true;
          changed = true;
          continue;
        }
      }
    }
    if (m?.author.type === "agent") {
      anchor = result ? result.length : i;
      anchorPlain = undefined;
    } else if (m?.author.type !== "person" || last?.author.type === "person") {
      anchor = -1;
      anchorPlain = undefined;
    }
    if (result) result.push(row);
  }
  return { out: changed && result ? result : rows, anchor, anchorPlain, previous, changed, animatedAt };
}

// Fold only consecutive, closely matching replies. Keep server ids for actions and never mutate cached history.
export function rewriteRows<T extends Row>(rows: T[], focus?: string | null, arrived?: string): T[] {
  return runRewrite(rows, 0, null, -1, undefined, undefined, false, focus, arrived).out;
}

export function useRewriteRows<T extends Row>(rows: T[], focus?: string | null) {
  const previousTail = useRef<string | undefined>(undefined);
  const cache = useRef<
    (RewriteRunResult<T> & { rows: T[]; focus: string | null | undefined; arrived: string | undefined }) | null
  >(null);
  const tail = rows.at(-1)?.message?.id;
  const projected = useMemo(() => {
    const ask = rows.at(-2)?.message;
    const arrived = ask && previousTail.current === ask.id ? tail : undefined;
    const prev = cache.current;
    if (prev && prev.rows === rows && prev.focus === focus && prev.arrived === arrived) {
      return prev.out;
    }
    if (
      prev &&
      prev.focus === focus &&
      prev.animatedAt === -1 &&
      rows.length >= prev.rows.length &&
      isTimelineAppendedFrom(rows, prev.rows)
    ) {
      const next = runRewrite(
        rows,
        prev.rows.length,
        prev.changed ? prev.out.slice() : null,
        prev.anchor,
        prev.anchorPlain,
        prev.previous,
        prev.changed,
        focus,
        arrived,
      );
      cache.current = { rows, focus, arrived, ...next };
      return next.out;
    }
    const next = runRewrite(rows, 0, null, -1, undefined, undefined, false, focus, arrived);
    cache.current = { rows, focus, arrived, ...next };
    return next.out;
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
