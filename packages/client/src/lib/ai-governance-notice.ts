import type { TFunction } from "i18next";
import type { AppNotification } from "../api/types";

const AI_GOVERNANCE_WORDS = {
  assessment_new: "assessmentNew",
  assessment_new_many: "assessmentNewMany",
  assessment_reach: "assessmentReach",
  assessment_overdue: "assessmentOverdue",
  access_review_open: "accessReviewOpen",
} as const;

/**
 * An `ai_governance` notice's headline in the reader's language (docs/adr/doug-0152-auditable-ai-governance.md, part
 * 2): "Ana ainda não tem avaliação de impacto", "Agentes sem avaliação de impacto: 12", a review opened. The same in
 * every app. Null for any other notice.
 */
export function aiGovernanceLine(t: TFunction, n: Pick<AppNotification, "kind" | "latest" | "source">): string | null {
  if (n.kind !== "ai_governance") return null;
  const reason = n.latest.reason as keyof typeof AI_GOVERNANCE_WORDS | undefined;
  const word = (reason && Object.hasOwn(AI_GOVERNANCE_WORDS, reason) && AI_GOVERNANCE_WORDS[reason]) || "assessmentNew";
  // `aiGov` is a loose tree to the type checker (packages/i18n/src/ai-gov.ts): the key is checked by the locales' test.
  const say = t as unknown as (key: string, values: Record<string, unknown>) => string;
  return say(`aiGov.notice.${word}`, {
    name: n.source.label ?? n.latest.title ?? "",
    count: n.latest.names?.length ?? n.latest.agentIds?.length ?? 1,
    period: n.latest.title ?? "",
  });
}
