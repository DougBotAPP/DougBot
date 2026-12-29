import type { TFunction } from "i18next";
import { useSyncExternalStore } from "react";
import type { Approval, ApprovalDraft, ApprovalDraftEdits, ApprovalEmail } from "../api/types";
import { revisionHunks } from "./copy-craft";
import { createSignal } from "./keyed-listeners";

/**
 * An outbound message edited before approving it (docs/adr/doug-0131-editable-approval-drafts.md). The server says
 * what can change (`Approval.editableDraft`); this keeps what the person is typing, by request, so every place that
 * approves it (its card, the dialog over it, "Aprovar tudo") sends the words on screen, and checks them as the server
 * will. Kept in memory only: it goes with the page.
 */

/** The fields as typed: `bcc` is the addresses in one line. */
export interface DraftValues {
  from: string;
  subject: string;
  body: string;
  bcc: string;
}

export type DraftProblem =
  | "body_required"
  | "body_long"
  | "subject_required"
  | "subject_long"
  | "bcc_invalid"
  | "bcc_many";

export interface DraftEntry {
  editable: ApprovalDraft;
  values: DraftValues;
  /** "Salvar": the fields closed, the words kept to go with the approval. */
  saved?: boolean;
}

/** What may be edited of a request by the one reading it: only while it waits on them. */
export const editableOf = (a: Pick<Approval, "status" | "canDecide" | "editableDraft">): ApprovalDraft | null =>
  a.status === "pending" && a.canDecide ? (a.editableDraft ?? null) : null;

export const draftValues = (editable: ApprovalDraft): DraftValues => ({
  from: editable.from?.value ?? "",
  subject: editable.subject?.value ?? "",
  body: editable.body.value,
  bcc: editable.bcc?.value.join(", ") ?? "",
});

export const draftAddresses = (text: string) => [
  ...new Set(
    text
      .split(/[,;\n]+/)
      .map((a) => a.trim().toLowerCase())
      .filter(Boolean),
  ),
];

const lines = (v: string) => v.replace(/\r\n?/g, "\n");
/** The server's own rule for an address (`mail/text.ts`). */
const EMAIL = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;
export const isDraftAddress = (address: string) => EMAIL.test(address);

/** Only the fields that changed, as `approve` takes them; undefined: nothing did. */
export function draftEdits(editable: ApprovalDraft, values: DraftValues): ApprovalDraftEdits | undefined {
  const out: ApprovalDraftEdits = {};
  if (editable.from && values.from !== editable.from.value) out.from = values.from;
  if (editable.subject && values.subject !== editable.subject.value) out.subject = values.subject;
  if (values.body !== editable.body.value) {
    const body = lines(values.body);
    if (body !== lines(editable.body.value)) out.body = body;
  }
  if (editable.bcc) {
    const bcc = draftAddresses(values.bcc);
    if (bcc.join("\n") !== editable.bcc.value.join("\n")) out.bcc = bcc;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The card's email may have a shortened body. Keep its recipients and files, and apply only what approval sends. */
export function draftEmail(email: ApprovalEmail, { editable, values }: DraftEntry): ApprovalEmail {
  return { ...email, body: editable.body.value, ...draftEdits(editable, values) };
}

/** A long unchanged passage would hide the next edit. Keep the words beside the change, never cut a change. */
function context(text: string, first: boolean, last: boolean) {
  if (text.length <= 120) return text;
  const start = first ? "" : text.slice(0, 48).replace(/\S+$/u, "");
  const end = last ? "" : text.slice(-48).replace(/^\S+/u, "");
  return `${start}…${end}`;
}

/** Compare only the fields going with the approval. Addresses stay whole, including an emptied Bcc list. */
export function draftComparison({ editable, values }: DraftEntry) {
  const edits = draftEdits(editable, values) ?? {};
  const original = draftValues(editable);
  let count = 0;
  const fields = (["from", "bcc", "subject", "body"] as const).flatMap((field) => {
    const edit = edits[field];
    if (edit === undefined) return [];
    const before = field === "body" ? lines(original.body) : original[field];
    const now = Array.isArray(edit) ? edit.join(", ") : edit;
    const changes = field === "body" || field === "subject" ? revisionHunks(before, now) : [{ before, now, at: 0 }];
    count += changes.length;
    const sides = (["before", "now"] as const).map((side) => {
      const parts: { text: string; marked: boolean }[] = [];
      let at = 0;
      for (const change of changes) {
        if (at < change.at) parts.push({ text: context(now.slice(at, change.at), at === 0, false), marked: false });
        const text = change[side];
        if (text)
          parts.push({
            text: text.trim() ? text : text.replace(/\s/gu, (s) => (s === "\n" ? "↵" : "␣")),
            marked: true,
          });
        at = change.at + change.now.length;
      }
      if (at < now.length) parts.push({ text: context(now.slice(at), false, true), marked: false });
      return { side, parts };
    });
    return [{ field, sides }];
  });
  return { fields, count };
}

/** What the server would refuse, by field. An untouched field is never a problem. */
export function draftProblems(editable: ApprovalDraft, values: DraftValues) {
  return problemsFor(editable, draftEdits(editable, values));
}

function problemsFor(editable: ApprovalDraft, changed: ApprovalDraftEdits = {}) {
  const out: { subject?: DraftProblem; body?: DraftProblem; bcc?: DraftProblem } = {};
  if (changed.body !== undefined) {
    if (editable.body.required && !changed.body.trim()) out.body = "body_required";
    else if (changed.body.length > editable.body.maxLength) out.body = "body_long";
  }
  if (changed.subject !== undefined && editable.subject) {
    if (editable.subject.required && !changed.subject.trim()) out.subject = "subject_required";
    else if (changed.subject.length > editable.subject.maxLength) out.subject = "subject_long";
  }
  if (changed.bcc && editable.bcc) {
    if (changed.bcc.length > editable.bcc.max) out.bcc = "bcc_many";
    else if (changed.bcc.some((a) => !isDraftAddress(a))) out.bcc = "bcc_invalid";
  }
  return out;
}

export function draftProblemText(t: TFunction, problem: DraftProblem | undefined, entry: DraftEntry) {
  if (!problem) return undefined;
  const { editable, values } = entry;
  switch (problem) {
    case "body_required":
      return t("errors.approval.bodyRequired");
    case "body_long":
      return t("errors.approval.textTooLong", { max: editable.body.maxLength });
    case "subject_required":
      return t("errors.approval.subjectRequired");
    case "subject_long":
      return t("errors.approval.textTooLong", { max: editable.subject?.maxLength ?? 0 });
    case "bcc_many":
      return t("errors.approval.bccTooMany", { max: editable.bcc?.max ?? 0 });
    case "bcc_invalid":
      return t("errors.approval.bccInvalid", {
        value: draftAddresses(values.bcc).find((a) => !isDraftAddress(a)) ?? "",
      });
  }
}

// ── What is being edited ───────────────────────────────────────────────────────

const entries = new Map<string, DraftEntry>();
const listeners = createSignal();
const changed = listeners.notify;

export const approvalDrafts = {
  get: (id: string) => entries.get(id),
  /** "Editar": the fields open with the request's own words (what was already typed, or saved, stays). */
  open(id: string, editable: ApprovalDraft) {
    const entry = entries.get(id);
    if (entry && !entry.saved) return;
    entries.set(id, entry ? { ...entry, saved: false } : { editable, values: draftValues(editable) });
    changed();
  },
  /** "Salvar": the fields close and what was typed waits for the approval; nothing changed, nothing is kept. */
  save(id: string) {
    const entry = entries.get(id);
    if (!entry) return;
    if (draftEdits(entry.editable, entry.values) === undefined) entries.delete(id);
    else entries.set(id, { ...entry, saved: true });
    changed();
  },
  set(id: string, patch: Partial<DraftValues>) {
    const entry = entries.get(id);
    if (!entry) return;
    entries.set(id, { ...entry, values: { ...entry.values, ...patch } });
    changed();
  },
  /** "Cancelar edição", or the request was decided. */
  discard(id: string) {
    if (entries.delete(id)) changed();
  },
  clear() {
    if (entries.size === 0) return;
    entries.clear();
    changed();
  },
};

/** The edits waiting to go with this request's approval; undefined: it goes as asked. */
export function pendingDraftEdits(id: string) {
  const entry = entries.get(id);
  return entry ? draftEdits(entry.editable, entry.values) : undefined;
}

/** Capture each payload before the first asynchronous decision. A later edit cannot change this approval. */
export function draftBatch(ids: readonly string[]) {
  const edited = new Map<string, ApprovalDraftEdits>();
  const rest: string[] = [];
  for (const id of new Set(ids)) {
    const edits = pendingDraftEdits(id);
    if (edits) edited.set(id, edits);
    else rest.push(id);
  }
  return { edited, rest };
}

// Every keystroke replaces its entry. Cache only the two flags, never the payload a caller can change.
const flags = new WeakMap<DraftEntry, { edited: boolean; blocked: boolean }>();
const untouched = { edited: false, blocked: false };
function draftState(entry: DraftEntry | undefined) {
  if (!entry) return untouched;
  const known = flags.get(entry);
  if (known) return known;
  const edits = draftEdits(entry.editable, entry.values);
  const state = edits
    ? { edited: true, blocked: Object.keys(problemsFor(entry.editable, edits)).length > 0 }
    : untouched;
  flags.set(entry, state);
  return state;
}

export const draftBlocked = (id: string) => draftState(entries.get(id)).blocked;

export function useDraftButton(approval: Pick<Approval, "id">) {
  return draftState(useApprovalDraft(approval.id));
}

/** What is being typed for one request; undefined while it isn't being edited. */
export const useApprovalDraft = (id: string) =>
  useSyncExternalStore(
    listeners.subscribe,
    () => entries.get(id),
    () => undefined,
  );

/** Of these requests, how many carry edits and how many can't be sent as typed: for a card's buttons over several. */
export function useApprovalDraftsState(ids: readonly string[]) {
  const key = useSyncExternalStore(
    listeners.subscribe,
    () => {
      let edited = 0;
      let blocked = 0;
      for (const id of ids) {
        const state = draftState(entries.get(id));
        if (state.edited) edited++;
        if (state.blocked) blocked++;
      }
      return `${edited}:${blocked}`;
    },
    () => "0:0",
  );
  const [edited = 0, blocked = 0] = key.split(":").map(Number);
  return { edited, blocked };
}
