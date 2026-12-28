import { type MissionEligibleAgent, useCreateMission, useEligibleAgents } from "@dougbot/client";
import type { TFunction } from "i18next";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator } from "react-native";
import { Button, Icon, Locked, Text, useToast } from "@/ui";
import { router } from "@/ui/navigation";
import { chatHref } from "../links/logic";
import { missionComputerText } from "../missions/logic";
import { useColors, useEdition, useNamesComputers, useOrgId } from "../shared/hooks";
import { SheetTitle } from "../shared/PromptForm";
import { ActionList, successHaptic, Tile } from "../shared/parts";
import { useSheet } from "../shared/SheetHost";
import { TextArea } from "../shared/TextArea";

export interface NewMissionFormProps {
  goal?: string;
  channelId: string;
  /** The thread that becomes its home (else a new thread in the channel). */
  threadId?: string | null;
  preferredAgentId?: string | null;
  /** The thread on screen: no navigation when the mission lives there. */
  currentThreadId?: string | null;
}

/**
 * Lazily loaded "Começar uma missão" / "Transformar em missão" form: the goal, who does it
 * (the agents that can run one for you) and where; the agent makes a plan and waits for "Começar".
 */
export function NewMissionSheet({
  goal: initialGoal = "",
  channelId,
  threadId,
  preferredAgentId,
  currentThreadId,
  waitCloud,
  renderAgentFace,
}: NewMissionFormProps & {
  waitCloud: string | null;
  renderAgentFace: (agentId: string) => ReactNode;
}) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const c = useColors();
  const toast = useToast();
  const sheet = useSheet();
  const eligible = useEligibleAgents(orgId);
  const cloud = useEdition() === "cloud";
  const names = useNamesComputers();
  const create = useCreateMission(orgId);
  const [goal, setGoal] = useState(initialGoal);
  const [picked, setPicked] = useState<string | null>(null);
  // With roles that call no agent there is nobody to pick, as on the web (docs/adr/doug-0201-agents-answer-the-whole-team.md).
  const list = (eligible.data ?? []).filter((a) => a.reason !== "not_in_audience");
  const usable = list.filter((a) => a.eligible !== false);
  const agentId =
    picked ??
    (preferredAgentId && usable.some((a) => a.agentId === preferredAgentId) ? preferredAgentId : null) ??
    usable[0]?.agentId ??
    null;
  const agent = list.find((a) => a.agentId === agentId);
  const submit = () => {
    if (!agentId || !goal.trim() || create.isPending) return;
    create.mutate(
      { agentId, goal: goal.trim(), ...(threadId ? { threadId } : { channelId }) },
      {
        onSuccess: (mission) => {
          sheet.close();
          successHaptic();
          toast({ title: t("mobile.newMission.created", { name: agent?.name ?? "" }), agentId: mission.agentId });
          if (mission.threadId !== currentThreadId) router.push(chatHref(mission.channelId, mission.threadId));
        },
        onError: () => toast({ title: t("mobile.app.failed"), icon: "x" }),
      },
    );
  };
  return (
    <>
      <SheetTitle leading={<Tile icon="target" />} title={t("mobile.newMission.title")} />
      <Text variant="body" tone="muted">
        {t("mobile.newMission.intro")}
      </Text>
      <Locked when={create.isPending}>
        <TextArea
          value={goal}
          onChangeText={setGoal}
          placeholder={t("mobile.newMission.placeholder")}
          accessibilityLabel={t("mobile.newMission.placeholder")}
          autoFocus={!initialGoal}
        />
      </Locked>
      {eligible.isLoading ? <ActivityIndicator color={c.muted} /> : null}
      {list.length > 0 ? (
        <Locked when={create.isPending}>
          <ActionList
            items={[
              ...list.map((a) => ({
                key: a.agentId,
                leading: renderAgentFace(a.agentId),
                label: a.name,
                hint: (waitCloud && !a.machine ? waitCloud : whereText(t, a, { cloud, names })) ?? undefined,
                disabled: a.eligible === false,
                trailing: a.agentId === agentId ? <Icon name="check" size={18} color={c.ink} /> : undefined,
                onPress: a.eligible === false ? undefined : () => setPicked(a.agentId),
              })),
            ]}
          />
        </Locked>
      ) : eligible.isSuccess ? (
        <Text variant="small" tone="muted">
          {waitCloud ?? t("mobile.newMission.noAgents")}
        </Text>
      ) : null}
      <Button
        variant="primary"
        wide
        icon="sparkle"
        label={t("mobile.newMission.submit")}
        loading={create.isPending}
        disabled={!agentId || !goal.trim()}
        onPress={submit}
      />
    </>
  );
}

/**
 * "MacBook do Walter · ligado" (`missionComputerText`: by name only where the workspace has more than one), or why
 * it can't do a mission for you; the Cloud's computer is never off.
 */
function whereText(t: TFunction, a: MissionEligibleAgent, where: { cloud: boolean; names: boolean }) {
  if (a.eligible === false && a.reason) return t(`mobile.newMission.reason.${a.reason}`);
  if (!a.machine) return t("mobile.newMission.reason.no_computer");
  return missionComputerText(t, a.machine, where);
}
