import type { PlanUsage } from "@dougbot/adapters";
import { isAutoModel } from "@dougbot/providers";
import { PLAN_NOTICE, planBinding } from "@dougbot/ui/plan-state";
import type { AutoEffort } from "../auto-model";
import { capabilitiesOf } from "./capabilities";
import type { BrainKind } from "./types";

export interface PlanTask {
  message: string;
  mission?: boolean;
  retry?: boolean;
  light?: boolean;
  usage?: PlanUsage;
  model?: string;
}

// Text signals come from the person’s request alone. Never inspect tool output or conversation history.
const careful =
  /\b(?:deploy(?:ment)?|rollback|production|producao|migrations?|migracao|migracoes|restore|restaurar|security|seguranca|vulnerabilit\w*|vulnerabilidade\w*|incidentes?|incidents?|root cause|causa raiz|race condition|deadlock|auditoria|architecture|arquitetura)\b/;
const steps = /(?:^|\n)\s*(?:[-*]|\d+[.)])\s+\S/g;

/** Keep the session model. Only CLIs with live per-turn effort can change it without a restart. */
export function taskEffort(
  kind: BrainKind,
  smallPlan: boolean,
  task?: PlanTask,
): { effort: AutoEffort; reason: string } {
  const caps = capabilitiesOf(kind);
  const ordinary: AutoEffort = caps.liveEffortSetter && caps.adaptiveThinking ? "medium" : "high";
  if (!task || !caps.liveEffortSetter) return { effort: ordinary, reason: "plan default" };
  const request = task.message.slice(0, 8000).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const reason = task.retry
    ? "retry after failure"
    : task.mission
      ? "mission"
      : careful.test(request)
        ? "requires verification"
        : (request.match(steps)?.length ?? 0) >= 3
          ? "multi-step request"
          : undefined;
  if (!reason && task.light) return { effort: "low", reason: "short answer" };
  const model = caps.adaptiveThinking && isAutoModel(task.model) ? (smallPlan ? "sonnet" : "opus") : task.model;
  const nearLimit = (planBinding(task.usage, { model })?.used ?? 0) >= PLAN_NOTICE;
  if (smallPlan || nearLimit) return { effort: "medium", reason: smallPlan ? "small plan" : "plan near limit" };
  return reason ? { effort: "high", reason } : { effort: ordinary, reason: "plan default" };
}
