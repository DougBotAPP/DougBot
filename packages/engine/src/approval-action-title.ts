import { pgSafeText } from "@dougbot/tokens/text";
import {
  actionFromSentence,
  actionFromTitle,
  CODE_APPROVAL_TOOLS,
  firstSentence,
  HELD_TITLES,
  heldCommandKind,
  isCodeApprovalTitle,
  isDefaultFallbackTitle,
  isServerApprovalBoilerplate,
  normalizeSpace,
  stripEmphasis,
} from "@dougbot/ui/approval-title";

/**
 * Plain-language action titles for approvals that run on the computer (`run_code`, `run_skill_script`,
 * `run_as_admin`), used both when creating approvals and when reading/summarizing existing DB rows so no surface
 * (cards, Doug/right-hand summaries, rondas, voice, lock screen, or notifications) ever tells a person an agent
 * wants to "run bash/python code".
 */

export {
  CODE_APPROVAL_TOOLS,
  type HeldCommandKind,
  heldCommandKind,
  isCodeApprovalTitle,
  isServerApprovalBoilerplate,
  stripCodeRunnerPrefix,
} from "@dougbot/ui/approval-title";

const MAX_ACTION_CHARS = 90;
const MAX_EXPLICIT_ACTION_CHARS = 120;

const str = (value: unknown) => (typeof value === "string" ? pgSafeText(value).trim() : "");

/**
 * Extracts a short, concrete plain-language action from the opening sentence of `why`, ignoring server boilerplate,
 * inline backticks, code-runner prefixes, and bare code phrases.
 */
export function extractActionFromWhy(why: string | null | undefined, maxChars = MAX_ACTION_CHARS): string | null {
  if (isServerApprovalBoilerplate(why)) return null;
  const normalized = normalizeSpace(stripEmphasis(why ?? ""));
  return actionFromSentence(firstSentence(normalized), maxChars);
}

const keysOf = (params: Record<string, unknown> | null | undefined): string[] => {
  if (!params || !Array.isArray(params.keys)) return [];
  return params.keys.map(str).filter(Boolean);
};

/**
 * Resolves the person-facing action title for an approval request (either at creation time or when reading/normalizing
 * existing DB rows), guaranteeing code-tool approvals never surface as "Run bash/python/node code".
 */
export function approvalActionTitle(
  input: {
    tool?: string | null;
    title?: string | null;
    why?: string | null;
    params?: Record<string, unknown> | null;
  },
  lang: "en" | "pt" = "en",
): string {
  const existing = normalizeSpace(input.title ?? "");
  const isCodeTool = input.tool ? CODE_APPROVAL_TOOLS.has(input.tool) : false;
  if (!isCodeTool && !isCodeApprovalTitle(existing)) {
    return existing;
  }

  // 1. Explicit `action` param provided by the agent.
  const explicit = actionFromTitle(input.params?.action, MAX_EXPLICIT_ACTION_CHARS);
  if (explicit) return explicit;

  // 2. First sentence of the agent's plain-language `why`.
  const fromWhy = extractActionFromWhy(input.why);
  if (fromWhy) return fromWhy;

  // 3. Existing persisted concrete title (not a bare code phrase or generic fallback).
  if (existing && !isDefaultFallbackTitle(existing)) {
    const title = actionFromTitle(existing, MAX_EXPLICIT_ACTION_CHARS);
    if (title) return title;
  }

  // 4. Semantic held-command kind (merge, deploy, rollback, delete, publish, push, GitHub API).
  const held = heldCommandKind(input.why);
  if (held) return HELD_TITLES[lang][held];

  // 5. Vault keys used by `run_code`.
  const keys = keysOf(input.params);
  if (keys.length > 0) {
    return lang === "pt" ? `Usar a chave ${keys.join(", ")}` : `Use saved key ${keys.join(", ")}`;
  }

  // 6. Skill name on `run_skill_script`.
  const skill = str(input.params?.skill);
  if (input.tool === "run_skill_script" && skill) {
    return lang === "pt" ? `Usar a habilidade ${skill}` : `Use the ${skill} skill`;
  }

  // 7. Safe non-code fallback.
  if (input.tool === "run_as_admin") {
    return lang === "pt"
      ? "Executar uma ação de administrador no computador"
      : "Perform an administrator action on the computer";
  }
  return lang === "pt" ? "Executar uma ação no computador" : "Perform an action on the computer";
}
