import type { IconName } from "@dougbot/ui";
import { lazy, type ReactNode, Suspense } from "react";
import type { PickOption } from "@/pages/agent/brain/pieces";
import type { RightHandBrainDialogProps } from "./RightHandBrainDialogBody";

/** The model of the account in use: its name on the first screen, and the list its line opens. */
export interface RightHandModel {
  label: string;
  lead?: ReactNode;
  value: string;
  options: readonly PickOption[];
  /** The search's words, for a long list (the API's models). */
  search?: string;
  onPick: (value: string) => void;
}

/** A line under the model that leads somewhere else: connecting another AI, going back to the workspace's. */
export interface RightHandLink {
  icon: IconName;
  label: string;
  onClick: () => void;
}

const LazyRightHandBrainDialogBody = lazy(() =>
  import("./RightHandBrainDialogBody").then((m) => ({ default: m.RightHandBrainDialogBody })),
);

/**
 * Who thinks for the right hand, drawn as any agent's "Quem pensa" (`BrainDialog`) and from its pieces.
 * Guarded while closed and lazy-split so `RightHandSettings` avoids bundling `TeamScene` / `ConnectHave` / `PlanModels`
 * and 38 KB of arrival/brain CSS on initial load.
 */
export function RightHandBrainDialog(props: RightHandBrainDialogProps) {
  if (!props.open) return null;
  return (
    <Suspense fallback={null}>
      <LazyRightHandBrainDialogBody {...props} />
    </Suspense>
  );
}
