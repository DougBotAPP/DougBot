import {
  actionFromSentence,
  actionFromTitle,
  firstSentence,
  isDefaultFallbackTitle,
  isServerApprovalBoilerplate,
  normalizeSpace,
  stripCodeRunnerPrefix,
  stripEmphasis,
} from "@dougbot/ui/approval-title";
import type { Approval } from "../api/types";
import { approvalWords } from "./approval-origin";

export {
  CODE_APPROVAL_TOOLS,
  type HeldCommandKind,
  heldCommandKind,
  isCodeApprovalTitle,
  isServerApprovalBoilerplate,
  stripCodeRunnerPrefix,
} from "@dougbot/ui/approval-title";

/** A lead longer than this is a paragraph, not a title. */
const LEAD_MAX = 90;
const LEAD_MIN = 12;

/**
 * What the action will do, in the agent's own words, as a title: the first sentence of its `why` (the gateway asks
 * for one that says it plainly, `WHY_PROPERTY`), and the rest as the reason. Null when the why doesn't open with a
 * short sentence (an older request, a long first line) or carries code: the screen keeps the tool's title then.
 */
export function approvalLead(a: Pick<Approval, "why">): { title: string; rest: string | null } | null {
  const words = approvalWords(a);
  if (!words || isServerApprovalBoilerplate(words)) return null;
  const first = firstSentence(words);
  const title = leadTitle(first);
  if (!title) return null;
  return { title, rest: words.slice(first.length).trim() || null };
}

function leadTitle(first: string) {
  const raw = first.replace(/[.!?]+$/, "").trim();
  if (raw.length > LEAD_MAX || /[`{}<>]|https?:/.test(raw)) return null;
  const title = stripCodeRunnerPrefix(raw);
  return title.length >= LEAD_MIN && title.length <= LEAD_MAX ? title : null;
}

/**
 * Extracts a plain-language action title for code/command tools (`run_code`, `run_skill_script`, `run_as_admin`),
 * preferring explicit `params.action`, then `why`'s opening sentence (even if longer or lightly formatted), then any
 * non-technical persisted `approval.title`. Returns null if none is usable.
 */
export function codeApprovalAction(
  a: Pick<Approval, "tool" | "title" | "params"> & Partial<Pick<Approval, "why">>,
): string | null {
  const explicit = actionFromTitle(a.params?.action, LEAD_MAX);
  if (explicit) return explicit;
  const words = approvalWords({ why: a.why ?? null });
  if (words && !isServerApprovalBoilerplate(words)) {
    const first = firstSentence(words);
    const title = leadTitle(first) ?? actionFromSentence(first, LEAD_MAX);
    if (title) return title;
  }
  const existing = normalizeSpace(stripEmphasis(a.title ?? ""));
  return isDefaultFallbackTitle(existing) ? null : actionFromTitle(existing, LEAD_MAX);
}

/**
 * Returns the remaining explanation under an approval card's title, stripping the opening sentence when it already
 * forms (or matches) `shownTitle` so the UI never prints the exact same sentence twice.
 */
export function approvalLeadRest(
  a: Pick<Approval, "why">,
  shownTitle: string,
  baseText?: string | null,
): string | null {
  const words = normalizeSpace(baseText ?? a.why ?? "");
  if (!words) return null;
  const first = firstSentence(words);
  const rawFirst = first.replace(/[.!?]+$/, "").trim();
  const strippedFirst = stripCodeRunnerPrefix(first);
  const shownClean = normalizeSpace(shownTitle)
    .replace(/[.!?]+$/, "")
    .trim();
  if (!shownClean) return words;
  const lowerShown = shownClean.toLocaleLowerCase();
  const matches =
    rawFirst.toLocaleLowerCase() === lowerShown ||
    strippedFirst.toLocaleLowerCase() === lowerShown ||
    (shownClean.endsWith("…") &&
      (rawFirst.toLocaleLowerCase().startsWith(shownClean.slice(0, -1).trim().toLocaleLowerCase()) ||
        strippedFirst.toLocaleLowerCase().startsWith(shownClean.slice(0, -1).trim().toLocaleLowerCase())));
  if (!matches) return words;
  const rest = words.slice(first.length).trim();
  return rest || null;
}

/**
 * Normalizes a notification's stored `latest.title` for `approval` rows so legacy notifications that stored
 * "Run bash code" / "Run python code" surface the concrete action from `latest.text` (or null so callers can
 * render their localized fallback) instead of repeating technical code-runner words.
 */
export function cleanNotificationApprovalTitle(
  title: string | null | undefined,
  text: string | null | undefined,
): string | null {
  const cleanTitle = normalizeSpace(title ?? "");
  if (cleanTitle && !isDefaultFallbackTitle(cleanTitle)) return cleanTitle;
  return codeApprovalAction({ tool: "run_code", title: cleanTitle, why: text ?? null, params: {} });
}
