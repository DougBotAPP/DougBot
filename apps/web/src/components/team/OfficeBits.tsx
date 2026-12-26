import type { ManagedTask } from "@dougbot/client";
import { durationText } from "@dougbot/client/lib/computer-queue";
import { shownName } from "@dougbot/client/lib/shown-name";
import { taskWaitWords } from "@dougbot/client/lib/task-manager";
import { type Desk, elapsed, estimateText, type OfficeState } from "@dougbot/client/lib/team-office";
import { Chip, Icon } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { UsingNow } from "@/components/tasks/TaskBits";

export function OfficeAgent({ desk }: { desk: Desk }) {
  const a = desk.agent;
  return (
    <div className="office-agent ac-faceline">
      <AgentAvatar agentId={a.id} size="md" name={a.name} />
      <div>
        <b className="ac-captop">{shownName(a.name)}</b>
        <span>{a.role || `@${a.handle}`}</span>
      </div>
    </div>
  );
}

export function OfficeBadge({ state }: { state: OfficeState }) {
  const { t } = useTranslation();
  if (state === "running")
    return (
      <Chip className="office-running" icon="stageProgress">
        {t("teamOffice.running")}
      </Chip>
    );
  if (state === "queued") return <Chip icon="clock">{t("taskManager.state.queued")}</Chip>;
  if (state === "free") return <Chip icon="check">{t("taskManager.free")}</Chip>;
  if (state === "waiting")
    return (
      <Chip icon="waiting" tone="waiting">
        {t("teamOffice.waiting")}
      </Chip>
    );
  return <Chip icon={state === "offline" ? "power" : "lock"}>{t(`teamOffice.${state}`)}</Chip>;
}

export function OfficeAction({ task, now }: { task: ManagedTask; now: number }) {
  const { t, i18n } = useTranslation();
  const wait = taskWaitWords(t, i18n.language, task, now);
  if (task.status === "waiting_approval" && task.work?.state !== "you")
    return <span>{t("presence.agent.waiting_approval")}</span>;
  if (wait) return <span>{[wait.state, wait.next].filter(Boolean).join(" · ")}</span>;
  return task.status === "running" ? <UsingNow task={task} /> : null;
}

export function OfficeTime({ task, now }: { task: ManagedTask; now: number }) {
  const { t } = useTranslation();
  const eta = estimateText(t, task, now);
  return (
    <>
      <span className="office-time">
        <Icon name="clock" size={14} />
        {t("teamOffice.since", { time: durationText(t, elapsed(task, now)) })}
      </span>
      {eta && <span>{eta}</span>}
    </>
  );
}
