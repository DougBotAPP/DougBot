import { plainTextMeta } from "../message-origin";
import type { Message } from "../messages";

type Report = Pick<Message, "authorType" | "authorUserId" | "body" | "meta"> &
  Partial<Pick<Message, "origin" | "channelId" | "threadId">>;

// A timestamp and a corrected row can be thousands of lines apart. Look only a few
// edits ahead to get back in sync, avoiding a quadratic diff on the prompt path.
function scattered(base: string[], next: string[], source: string, head: number, tail: number) {
  const end = base.length - tail;
  const until = next.length - tail;
  const out = [
    `[Changes from ${source} (- removed, + added). Line numbers and unchanged lines refer to that full message.]`,
  ];
  let same = head + tail;
  let i = head;
  let j = head;
  let groups = 0;
  while (i < end || j < until) {
    if (i < end && j < until && base[i] === next[j]) {
      same++;
      i++;
      j++;
      continue;
    }
    if (++groups > 12) return;
    const from = i;
    const start = j;
    let matched = false;
    for (let edits = 1; edits <= 8 && !matched; edits++) {
      for (let removed = 0; removed <= edits; removed++) {
        const a = i + removed;
        const b = j + edits - removed;
        if ((a === end && b === until) || (a < end && b < until && base[a] === next[b])) {
          i = a;
          j = b;
          matched = true;
          break;
        }
      }
    }
    if (!matched) return;
    out.push(`[Line ${from + 1}]`);
    for (let n = from; n < i; n++) out.push(`- ${base[n]}`);
    for (let n = start; n < j; n++) out.push(`+ ${next[n]}`);
  }
  if (same >= Math.max(base.length, next.length) * 0.75) return out.join("\n");
}

// Compare whole lines, including spaces. A row inserted in the middle leaves the tail unchanged.
// Show what disappeared too, so a deletion or a changed amount is explicit without counting lines.
function revision(base: string[], body: string, source: string) {
  if (base.length < 10) return;
  const next = body.split("\n");
  const limit = Math.min(base.length, next.length);
  let head = 0;
  while (head < limit && base[head] === next[head]) head++;
  let tail = 0;
  while (head + tail < limit && base.at(-tail - 1) === next.at(-tail - 1)) tail++;
  if (head + tail < Math.max(base.length, next.length) * 0.75) {
    const changes = scattered(base, next, source, head, tail);
    if (changes && changes.length <= body.length / 2) return changes;
    return;
  }
  const result = [
    `[Changes from ${source} starting at line ${head + 1} (- removed, + added). All other lines unchanged.]`,
    ...base.slice(head, base.length - tail).map((line) => `- ${line}`),
    ...next.slice(head, next.length - tail).map((line) => `+ ${line}`),
  ].join("\n");
  if (result.length <= body.length / 2) return result;
}

/**
 * One contiguous stretch of the same person's reports. Always refer to the full copy in the same
 * user turn, never to another abbreviation. The current request, quoted messages, attachments,
 * relayed text and old cuts break the stretch. Only the rendered view changes.
 */
export function reportView() {
  let base: Report | undefined;
  let lines: string[] | undefined;
  let distance = 0;
  return (m: Report, eligible: boolean) => {
    if (
      !eligible ||
      m.authorType !== "person" ||
      m.origin !== "app" ||
      !m.channelId ||
      !m.authorUserId ||
      m.body.length < 1500 ||
      m.body.length > 100_000 ||
      !plainTextMeta(m.meta)
    ) {
      base = undefined;
      lines = undefined;
      return m.body;
    }
    if (
      base &&
      m.channelId === base.channelId &&
      m.threadId === base.threadId &&
      m.authorUserId === base.authorUserId
    ) {
      distance++;
      const source = distance === 1 ? "the previous message" : `the full message ${distance} messages above`;
      if (base.body === m.body) return `[Same text as ${source}.]`;
      lines ??= base.body.split("\n");
      const changes = revision(lines, m.body, source);
      if (changes) return changes;
    }
    base = m;
    lines = undefined;
    distance = 0;
    return m.body;
  };
}
