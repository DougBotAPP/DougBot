import { useUpdateAgent } from "@dougbot/client";
import { FIELD_LIMITS } from "@dougbot/client/lib/field-limits";
import { can } from "@dougbot/client/lib/permissions";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import { usePreventRemove } from "expo-router";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import { EmptyState, GroupedFooter, GroupedHeader } from "@/ui";
import { router } from "@/ui/navigation";
import { SettingsPage } from "../settings/parts";
import { useColors, useDirectory, useErrorToast } from "../shared/hooks";
import { goBack, PushedHeader, successHaptic } from "../shared/parts";
import { overLimit, TextArea } from "../shared/TextArea";

/** "O que faz" › Editar on an agent's page in simple mode (docs/adr/doug-0045-simple-mode.md). */
export const openAgentInstructions = (agentId: string) =>
  router.push({ pathname: "/agent-instructions/[id]", params: { id: agentId } });

/** "Pode usar" › Conectar: the agents' access with this one alone, where a tap moves a level on. */
export const openAgentAccess = (agentId: string) =>
  router.push({ pathname: "/settings/access", params: { agent: agentId } });

const LIMIT = { max: FIELD_LIMITS.instructions };

/**
 * An agent's instructions, as one text, for who manages agents (the web's "O que faz", saved in place there): "Salvar"
 * in the bar saves and goes back, a back swipe with changes asks first. The right hand's are the product's: not here.
 */
export function InstructionsScreen({ agentId }: { agentId: string }) {
  const { t } = useTranslation();
  const c = useColors();
  const { orgId, org } = useOrg();
  const failed = useErrorToast();
  const agent = useDirectory().agentById.get(agentId);
  const update = useUpdateAgent(orgId, agentId);
  const [text, setText] = useState<string | null>(null);
  const done = useRef(false);
  const value = text ?? agent?.instructions ?? "";
  const changed = agent !== undefined && text !== null && text !== agent.instructions;
  usePreventRemove(changed, ({ repeat }) => {
    if (done.current) return repeat();
    Alert.alert(t("edit.unsaved"), undefined, [
      { text: t("edit.keepEditing"), style: "cancel" },
      { text: t("edit.discard"), style: "destructive", onPress: repeat },
    ]);
  });
  if (!agent || isRightHand(agent) || !can(org, "manage_agents")) {
    return (
      <View style={[styles.fill, { backgroundColor: c.bg }]}>
        <PushedHeader title={t("simpleMode.agent.does")} solid={false} />
        <EmptyState icon="agent" title={t("mobile.agentEdit.missing")} />
      </View>
    );
  }
  const save = () => {
    if (!changed) return goBack();
    update.mutate(
      { instructions: value },
      {
        onSuccess: () => {
          done.current = true;
          successHaptic();
          goBack();
        },
        onError: failed,
      },
    );
  };
  return (
    <SettingsPage
      title={t("simpleMode.agent.does")}
      busy={update.isPending}
      action={{ label: t("common.save"), onPress: save, disabled: update.isPending || overLimit(value, LIMIT) }}
    >
      <GroupedHeader>{t("agentSetup.how.instructions")}</GroupedHeader>
      <TextArea
        value={value}
        onChangeText={setText}
        placeholder={t("newAgent.instructionsPlaceholder")}
        accessibilityLabel={t("simpleMode.agent.does")}
        limit={LIMIT}
        minHeight={220}
        scrollEnabled={false}
        editable={!update.isPending}
      />
      {/* A Doug template's text stays on the server (docs/adr/doug-0065-protected-house-material.md). */}
      {agent?.houseInstructions ? <GroupedFooter>{t("agent.houseInstructions")}</GroupedFooter> : null}
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
});
