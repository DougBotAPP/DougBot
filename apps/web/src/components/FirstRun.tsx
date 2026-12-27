import type { Agent } from "@dougbot/client";
import { lazy, Suspense } from "react";
import { useFirstRun, useFirstRunSteps } from "@/components/useFirstRun";

export { useFirstRun, useFirstRunSteps };

const LazyFirstRunBody = lazy(() => import("./FirstRunBody").then((m) => ({ default: m.FirstRunBody })));

/*
 * The right hand's first run (ADR 0155 §6, ADR 0162): one checklist card inside its greeting, drawn by the app and
 * never stored, for the workspace's owners, with what the onboarding didn't do. The heavy checklist body and its five
 * setup queries only load and run while `run.state !== "none"`.
 */

/**
 * The card, under the right hand's greeting. `channelId`: its DM, where what the person already typed to it fills in a
 * personal workspace's row 1.
 */
export function FirstRunCard({ agent, channelId }: { agent: Agent; channelId: string }) {
  const run = useFirstRun(agent);
  if (run.state === "none") return null;
  return (
    <Suspense fallback={null}>
      <LazyFirstRunBody agent={agent} channelId={channelId} run={run} />
    </Suspense>
  );
}
