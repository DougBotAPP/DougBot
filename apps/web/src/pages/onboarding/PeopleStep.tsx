import { lazy, Suspense } from "react";
import type { PeopleStepProps } from "./PeopleStepBody";

const LazyPeopleStepBody = lazy(() => import("./PeopleStepBody").then((m) => ({ default: m.PeopleStepBody })));

/**
 * The last step of a team's rail (ADR 0162): lazy-split so Steps 1–2 and personal workspaces never load `EmailChips`,
 * `InviteLinkPanel`, or `invite.css`.
 */
export function PeopleStep(props: PeopleStepProps) {
  return (
    <Suspense fallback={null}>
      <LazyPeopleStepBody {...props} />
    </Suspense>
  );
}
