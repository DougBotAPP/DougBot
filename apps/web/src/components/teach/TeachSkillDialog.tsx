import { lazy, Suspense } from "react";
import type { TeachSkillDialogProps } from "./TeachSkillDialogBody";

const LazyTeachSkillDialogBody = lazy(() =>
  import("./TeachSkillDialogBody").then((m) => ({ default: m.TeachSkillDialogBody })),
);

/**
 * Lazy facade over `TeachSkillDialogBody` so screen-capture, `PrintReview` and `teach-skill.css` stay off `AgentPage`
 * and `SettingsPage` until Teach Skill is opened.
 */
export function TeachSkillDialog(props: TeachSkillDialogProps) {
  return (
    <Suspense fallback={null}>
      <LazyTeachSkillDialogBody {...props} />
    </Suspense>
  );
}
