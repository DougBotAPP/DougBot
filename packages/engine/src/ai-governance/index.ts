/**
 * The AI system in view (docs/adr/doug-0152-auditable-ai-governance.md, part 2): inventory, impact assessments,
 * access reviews, human oversight, data to providers and the incident register.
 */

import type { NotificationDeps } from "../notifications";
import { openDueAccessReviews } from "./access-reviews";
import { askForAssessmentsAll } from "./assessments";

export * from "./access";
export * from "./access-reviews";
export * from "./assessments";
export * from "./data-classes";
export * from "./data-flows";
export * from "./incidents";
export * from "./inventory";
export * from "./never-ask";
export * from "./oversight";
export * from "./twin-loop";

/**
 * The workers' `aiGovernance` tick: opens the access reviews that are due, then asks for the impact assessments
 * missing, outgrown or overdue in every workspace with a live agent. Each notice once (its group key).
 */
export async function aiGovernanceTick(deps: NotificationDeps, now = new Date()) {
  const opened = await openDueAccessReviews(deps, now);
  const { asked, overdue } = await askForAssessmentsAll(deps, now);
  return { opened, asked, overdue };
}
