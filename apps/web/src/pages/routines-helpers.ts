import type { Routine } from "@dougbot/client";
import { useMailAccounts, useRoutineAction } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { toYmd } from "@dougbot/client/lib/format";
import { routineControls } from "@dougbot/client/lib/routine-controls";
import { routineWhen } from "@dougbot/client/lib/routine-labels";
import { browserTimezone } from "@dougbot/client/lib/routines";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useActors } from "@/components/actors";
import { useOrg } from "@/components/org-context";

import { useToast } from "@/lib/toast";

export { hasFired, isDoneOnce, isRunning, routineTitle } from "@dougbot/client/lib/routine-view";

/** "Quando" in words, in the routine's zone (the zone shows only when it isn't mine). */
export function useWhen(hasEmail = true) {
  const { t, i18n } = useTranslation();
  const { me, org } = useOrg();
  const actors = useActors();
  const mailboxes = useMailAccounts(org.id, hasEmail).data;
  const myZone = actors.dir.memberById.get(me.user.id)?.timezone || browserTimezone() || "UTC";
  const language = i18n.language;
  const today = toYmd(new Date());
  return useMemo(() => routineWhen(t, language, myZone, today, mailboxes), [language, mailboxes, myZone, t, today]);
}

/** Pause, resume, run, stop, the one-tap fixes and delete: one place for the toasts they say. */
export function useRoutineControls(r: Routine) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const actors = useActors();
  const toast = useToast();
  const action = useRoutineAction(org.id);
  const controls = routineControls(r, action, t, {
    say: (text) => toast.show(text),
    name: () => actors.name({ type: "agent", id: r.agentId }),
    continueFailed: (error) => toast.show(errorText(t, error), "error"),
  });
  return { ...controls, setActive: (active: boolean, done?: () => void) => controls.setActive(active, { done }) };
}
