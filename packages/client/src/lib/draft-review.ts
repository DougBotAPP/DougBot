import { type DiffLine, diffLines } from "@dougbot/ui/diff";
import type { Approval } from "../api/types";
import { type DraftEntry, draftEdits, draftValues } from "./approval-draft";

// Keep amounts like 1.200,50 together and preserve line breaks and punctuation exactly.
const tokens = (s: string) => s.match(/\s+|[\p{L}\p{M}\p{N}]+(?:[.,]\p{N}+)*|[^\s\p{L}\p{M}\p{N}]+/gu) ?? [];

export function changedWords(before: string, after: string): DiffLine[] {
  if (before === after) return [{ kind: "same", text: after }];
  const a = tokens(before);
  const b = tokens(after);
  let start = 0;
  let endA = a.length;
  let endB = b.length;
  while (start < endA && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const out: DiffLine[] = [];
  const append = (kind: DiffLine["kind"], text: string) => {
    if (!text) return;
    const last = out.at(-1);
    if (last?.kind === kind) last.text += text;
    else out.push({ kind, text });
  };
  append("same", a.slice(0, start).join(""));
  // Bound the LCS table on the phone, even for an entire letter replaced with a paste.
  const left = a.slice(start, endA);
  const right = b.slice(start, endB);
  if (!left.length || !right.length || left.length > 2000 || left.length * right.length > 150_000) {
    append("del", left.join(""));
    append("add", right.join(""));
  } else {
    for (const part of diffLines(left, right)) append(part.kind, part.text);
  }
  append("same", a.slice(endA).join(""));
  return out;
}

/** Review the actual payload, including normalized addresses. Never put comparison markup in the stored draft. */
export function draftReview(entry: DraftEntry, compare: boolean, email?: Approval["email"]) {
  const original = draftValues(entry.editable);
  const edits = draftEdits(entry.editable, entry.values);
  const field = (before: string, after?: string): DiffLine[] =>
    compare && after !== undefined ? changedWords(before, after) : [{ kind: "same", text: after ?? before }];
  const from = entry.editable.from ? original.from : email?.from;
  const bcc = entry.editable.bcc ? original.bcc : (email?.bcc.join(", ") ?? "");
  const finalBcc = edits?.bcc?.join(", ") ?? bcc;
  return {
    subject: field(entry.editable.subject ? original.subject : (email?.subject ?? ""), edits?.subject),
    body: field(original.body.replace(/\r\n?/g, "\n"), edits?.body),
    from: from || edits?.from ? field(from ?? "", edits?.from) : null,
    bcc: finalBcc || (compare && bcc) ? field(bcc, finalBcc) : null,
  };
}
