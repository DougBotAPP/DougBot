/**
 * Proof on delivery (docs/adr/doug-0040-proof-on-delivery.md): what an agent's run really delivered, as its reply
 * carries it (`meta.proof`), read by the server from its steps: files, screenshots, tasks, pages and outside actions.
 * The apps draw it as one quiet line of chips under the reply.
 */

export type ProofKind = "file" | "image" | "task" | "link" | "action";

export interface ProofItem {
  kind: ProofKind;
  /** A file's title, a task's `#N`, a page's address without the scheme, an action's target; "" for a screenshot. */
  label: string;
  /** What it opens: a file's id, a task's number, a page's https address; null for an action. */
  ref: string | null;
}

const DIGITS = /^\d+$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function listed(meta: Record<string, unknown>, key: string, field: string): Set<string> {
  const out = new Set<string>();
  const raw = meta[key];
  if (!Array.isArray(raw)) return out;
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (isObject(item)) {
      const value = item[field];
      if (typeof value === "string" || typeof value === "number") out.add(String(value));
    }
  }
  return out;
}

function collectProof(meta: unknown, onlyDeliverable: boolean): ProofItem[] {
  if (!isObject(meta)) return [];
  const list = meta.proof;
  if (!Array.isArray(list) || list.length === 0) return [];
  // Files shown as cards (`meta.artifacts`) and tasks shown as chips (`meta.tasks`) are right above the line.
  // Build each exclusion set lazily only when a matching item actually appears in `meta.proof`.
  let carded: Set<string> | undefined;
  let chipped: Set<string> | undefined;
  const out: ProofItem[] = [];
  for (let i = 0; i < list.length; i++) {
    const raw = list[i];
    if (!isObject(raw)) continue;
    const kind = raw.kind;
    if (kind === "file" || kind === "image") {
      const ref = typeof raw.ref === "string" && raw.ref ? raw.ref : null;
      if (!ref) continue;
      carded ??= listed(meta, "artifacts", "id");
      if (!carded.has(ref)) {
        out.push({ kind, label: typeof raw.label === "string" ? raw.label : "", ref });
      }
    } else if (kind === "link") {
      const ref = typeof raw.ref === "string" && raw.ref ? raw.ref : null;
      if (ref?.startsWith("https://")) {
        const label = typeof raw.label === "string" ? raw.label : "";
        out.push({ kind, label: label || ref.slice(8), ref });
      }
    } else if (!onlyDeliverable && kind === "task") {
      const ref = typeof raw.ref === "string" && raw.ref ? raw.ref : null;
      if (!ref || !DIGITS.test(ref)) continue;
      chipped ??= listed(meta, "tasks", "number");
      if (!chipped.has(ref)) {
        const label = typeof raw.label === "string" ? raw.label : "";
        out.push({ kind, label: label || `#${ref}`, ref });
      }
    } else if (!onlyDeliverable && kind === "action") {
      const label = typeof raw.label === "string" ? raw.label : "";
      if (label) out.push({ kind, label, ref: null });
    }
  }
  return out;
}

/**
 * The proof on a message, checked: a page only over https, a task only by a number. What the message already shows
 * above the line is left out: the line never says it twice.
 */
export function proofOf(meta: unknown): ProofItem[] {
  return collectProof(meta, false);
}

/**
 * The proof calm chat shows (docs/adr/doug-0046-conversation-without-technique.md, addendum 2026-12-04): only what the
 * person can open and keep (a file, a picture, a page), never a task number or an outside action's target.
 */
export const calmProofOf = (meta: unknown): ProofItem[] => collectProof(meta, true);

/** How many chips the line shows before "+N" (one line at a phone's width). */
export const PROOF_SHOWN = 3;

/** The chips shown and how many wait behind "+N" (all of them once opened). */
export function proofLine(items: ProofItem[], open = false): { shown: ProofItem[]; more: number } {
  if (open || items.length <= PROOF_SHOWN) return { shown: items, more: 0 };
  return { shown: items.slice(0, PROOF_SHOWN), more: items.length - PROOF_SHOWN };
}
