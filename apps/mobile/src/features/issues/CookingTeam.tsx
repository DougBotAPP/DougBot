import { type CookingPolicy, type MissionEligibleAgent, useAgentGroups, useCookingChange } from "@dougbot/client";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { Button, Text } from "@/ui";
import { useOrgId } from "../shared/hooks";
import { useSheet } from "../shared/SheetHost";
import { Choice } from "./CookingChoice";

function toggle(ids: string[], id: string) {
  return ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id];
}

export function TeamEditor({
  projectId,
  policy,
  agents,
}: {
  projectId: string;
  policy?: CookingPolicy;
  agents: MissionEligibleAgent[];
}) {
  const org = useOrgId();
  const { t } = useTranslation();
  const sheet = useSheet();
  const groups = useAgentGroups(org);
  const save = useCookingChange(org);
  const [agentIds, people] = useState(policy?.agentIds ?? []);
  const [groupIds, teams] = useState(policy?.groupIds ?? []);
  const [order, sort] = useState<"manual" | "fifo">(policy?.order ?? "manual");
  const [concurrency, limit] = useState(policy?.concurrency ?? 1);
  const selected = new Set([
    ...agentIds,
    ...(groups.data ?? []).filter((g) => groupIds.includes(g.id)).flatMap((g) => g.agentIds),
  ]);
  const all = !agentIds.length && !groupIds.length;
  const missing =
    agentIds.some((id) => !agents.some((a) => a.agentId === id)) ||
    groupIds.some((id) => !groups.data?.some((g) => g.id === id));
  const count = agents.filter((a) => all || selected.has(a.agentId)).length;
  return (
    <>
      <Text variant="title">{t("mobile.cook.team")}</Text>
      <Text tone="muted">{t("mobile.cook.teamHint")}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {(groups.data ?? [])
          .filter((g) => groupIds.includes(g.id) || agents.some((a) => g.agentIds.includes(a.agentId)))
          .map((g) => (
            <Choice
              disabled={save.isPending}
              key={g.id}
              active={groupIds.includes(g.id)}
              label={g.name}
              choose={() => teams(toggle(groupIds, g.id))}
            />
          ))}
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Choice
          disabled={save.isPending}
          label={t("mobile.cook.all")}
          active={all}
          choose={() => {
            people([]);
            teams([]);
          }}
        />
        {agents.map((a) => (
          <Choice
            disabled={save.isPending}
            key={a.agentId}
            active={agentIds.includes(a.agentId)}
            label={a.name}
            choose={() => people(toggle(agentIds, a.agentId))}
          />
        ))}
      </View>
      <Text>{t("mobile.cook.eligible", { total: count })}</Text>
      <View style={{ flexDirection: "row", gap: 8 }}>
        {(["manual", "fifo"] as const).map((mode) => (
          <Choice
            disabled={save.isPending}
            key={mode}
            active={order === mode}
            label={t(`mobile.cook.${mode}`)}
            choose={() => sort(mode)}
          />
        ))}
      </View>
      <Text tone="muted">{t(order === "manual" ? "mobile.cook.manualHint" : "mobile.cook.fifoHint")}</Text>
      <Text>{t("mobile.cook.limit")}</Text>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 20 }}>
        <Button
          variant="secondary"
          label="−"
          hint={t("mobile.cook.less")}
          disabled={save.isPending || concurrency <= 1}
          onPress={() => limit((v) => Math.max(1, v - 1))}
        />
        <Text accessibilityLiveRegion="polite">{concurrency}</Text>
        <Button
          variant="secondary"
          label="+"
          hint={t("mobile.cook.more")}
          disabled={save.isPending || concurrency >= 16}
          onPress={() => limit((v) => Math.min(16, v + 1))}
        />
      </View>
      {missing && groups.isSuccess && <Text>{t("mobile.cook.missing")}</Text>}
      {(groups.isError || save.isError) && <Text>{t("mobile.cook.error")}</Text>}
      <Button
        variant="primary"
        wide
        label={t("mobile.cook.save")}
        disabled={groups.isPending || groups.isError || !count || missing || save.isPending}
        loading={save.isPending}
        onPress={() =>
          save.mutate(
            { action: "configure", projectId, agentIds, groupIds, order, concurrency },
            { onSuccess: () => sheet.close() },
          )
        }
      />
    </>
  );
}
