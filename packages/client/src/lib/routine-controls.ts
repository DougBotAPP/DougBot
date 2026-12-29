import type { TFunction } from "i18next";
import type { Routine } from "../api/types";
import type { useRoutineAction } from "../api/work-queries";
import { isRunning, type RoutineFix, routineChannelOf } from "./routine-view";

type Feedback = {
  say: (text: string) => void;
  name: () => string;
  ran?: () => void;
  failed?: (error: unknown) => void;
  continueFailed?: (error: unknown) => void;
};

/** The two clients share mutation and message semantics. They supply their own feedback and switch behavior. */
export function routineControls(
  r: Routine,
  action: ReturnType<typeof useRoutineAction>,
  t: TFunction,
  { say, name, ran, failed, continueFailed = failed }: Feedback,
) {
  const { id, agentId } = r;
  const setActive = (active: boolean, { done, undo }: { done?: () => void; undo?: () => void } = {}) =>
    action.mutate(
      { type: "active", id, active },
      {
        onSuccess: () => {
          say(
            t(active ? "routines.resumedToast" : isRunning(r) ? "routines.pausedRunningToast" : "routines.pausedToast"),
          );
          done?.();
        },
        onError: (error) => {
          undo?.();
          failed?.(error);
        },
      },
    );
  return {
    action,
    setActive,
    run: () => action.mutate({ type: "run", id }, { onSuccess: ran, onError: failed }),
    stop: () =>
      action.mutate(
        { type: "stop", id },
        {
          onSuccess: () =>
            say(t(r.state === "usage_paused" ? "routines.usagePause.canceledToast" : "routines.stoppedToast")),
          onError: failed,
        },
      ),
    continueUsage: () =>
      action.mutate(
        { type: "continueUsage", id },
        {
          onSuccess: (saved) => {
            if ((saved as Routine).state !== "usage_paused") say(t("routines.usagePause.continuedToast"));
          },
          onError: continueFailed,
        },
      ),
    fix: (fix: RoutineFix) => {
      const channelId = routineChannelOf(r.target);
      if (fix === "add_agent" && channelId)
        action.mutate(
          { type: "addAgent", id, agentId, channelId },
          { onSuccess: () => say(t("routines.fix.addedToast", { name: name() })), onError: failed },
        );
      else if (fix === "take_over")
        action.mutate(
          { type: "takeOver", id },
          { onSuccess: () => say(t("routines.fix.takenToast")), onError: failed },
        );
      else setActive(true);
    },
  };
}
