import type { TFunction } from "i18next";
import type { Agent, BusyMessageMode } from "../api/types";
import type { LiveRun } from "../realtime/streams";
import { canTalk } from "./audience";

export type BusyTarget = { agentId: string; mode: BusyMessageMode; canStop: boolean };

/** Only actual work in this conversation. A queued job reads the whole inbox when it starts. */
export function busyTargets<R extends Pick<LiveRun, "agentId" | "status" | "provisional" | "stopping">>(
  runs: readonly R[],
  agents: ReadonlyMap<string, Pick<Agent, "busyMessageMode" | "canTalk">>,
  workspace: BusyMessageMode | undefined,
  canStop: (run: R) => boolean,
): BusyTarget[] {
  return runs.flatMap((run) => {
    const agent = agents.get(run.agentId);
    if (
      !agent ||
      !canTalk(agent) ||
      run.provisional ||
      run.stopping ||
      (run.status !== "running" && run.status !== "thinking")
    )
      return [];
    return [{ agentId: run.agentId, mode: agent.busyMessageMode ?? workspace ?? "steer", canStop: canStop(run) }];
  });
}

/** Mentions take precedence over a quoted agent. This only describes delivery, never changes who is addressed. */
export function busySend(t: TFunction, targets: readonly BusyTarget[], mentions: string[], quoted?: string | null) {
  const addressed = mentions.length ? mentions : quoted ? [quoted] : [];
  const recipients = addressed.length ? targets.filter((r) => addressed.includes(r.agentId)) : targets;
  const first = recipients[0];
  if (!first) return undefined;
  const mode = recipients.every((r) => r.mode === first.mode) ? first.mode : "mixed";
  return {
    mode,
    label: mode === "mixed" ? t("channel.send") : t(`composer.delivery.${mode}`),
    caption: t(`composer.delivery.${mode}Caption`),
    options: t("composer.delivery.options"),
    steer: t("composer.delivery.steer"),
    steerHint: t("composer.delivery.steerHint"),
    queue: t("composer.delivery.queue"),
    queueHint: t("composer.delivery.queueHint"),
    now: recipients.every((r) => r.canStop) ? t("composer.delivery.now") : null,
  };
}
