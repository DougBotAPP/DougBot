import type { MachineAccountKind } from "@dougbot/client";
import { accountCardTitle } from "@dougbot/client/lib/ai-panel";
import { type StuckAgent, stuckLine, useQuotaSwitch, useStuckAgents } from "@dougbot/client/lib/no-quota";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import { Button, GroupedFooter, GroupedList, GroupedRow, ProviderLogo, useToast } from "@/ui";
import { AgentFace } from "../shared/Face";
import { useDirectory, useMeId } from "../shared/hooks";
import { PanelHeading } from "./AiPanel";
import { openConnectAi } from "./NoAiCard";
import { Note } from "./parts";

export function NoQuotaSection() {
  const { orgId } = useOrg();
  const dir = useDirectory();
  const meId = useMeId();
  const stuck = useStuckAgents(orgId, dir.agents, meId);
  if (dir.loading || stuck.length === 0) return null;
  return <Section stuck={stuck} />;
}

function Section({ stuck }: { stuck: StuckAgent[] }) {
  const { t, i18n } = useTranslation();
  const { orgId, org } = useOrg();
  const toast = useToast();
  const dir = useDirectory();
  const quota = useQuotaSwitch(orgId, stuck, {
    t,
    org,
    memberById: dir.memberById,
    ownTitle: (kind, plan) => accountCardTitle({ label: t(`aiAccounts.connect.${kind as MachineAccountKind}`), plan }),
    onDone: (title) => toast({ title, icon: "check" }),
    onError: (title) => toast({ title, icon: "x" }),
  });

  return (
    <View style={styles.section}>
      <PanelHeading>{t("aiPanel.noQuota.title")}</PanelHeading>
      <GroupedList>
        {stuck.map((s) => {
          const picked = !quota.off.has(s.agent.id);
          const line = quota.outcome(s)?.text;
          return (
            <GroupedRow
              key={s.agent.id}
              media
              leading={<AgentFace agentId={s.agent.id} size={32} live={false} />}
              label={s.agent.name}
              sub={stuckLine(t, i18n.language, s)}
              subLines={0}
              {...(line ? { belowText: line } : {})}
              checked={picked}
              disabled={quota.busy}
              onPress={() => quota.toggle(s.agent.id)}
            />
          );
        })}
      </GroupedList>
      <GroupedFooter>{t("aiPanel.noQuota.sub")}</GroupedFooter>
      <View style={styles.gap}>
        <PanelHeading>{t("aiPanel.noQuota.to")}</PanelHeading>
        {quota.targets.length === 0 ? (
          <>
            <Note icon="pause">{t("aiPanel.dialog.noneLimited")}</Note>
            <View style={styles.gap}>
              <Button variant="secondary" wide label={t("aiPanel.dialog.connect")} onPress={() => openConnectAi()} />
            </View>
          </>
        ) : (
          <GroupedList>
            {quota.targets.map((p) => (
              <GroupedRow
                key={p.key}
                {...(p.mark ? { leading: <ProviderLogo id={p.mark} size="sm" /> } : { icon: "key" as const })}
                label={p.title}
                sub={p.description}
                subLines={2}
                {...(p.usage === undefined ? {} : { value: p.usage })}
                checked={p.key === quota.targetKey}
                disabled={quota.busy}
                onPress={() => quota.setChosenKey(p.key)}
              />
            ))}
          </GroupedList>
        )}
      </View>
      {quota.targets.length > 0 ? (
        <View style={styles.gap}>
          <Button
            variant="primary"
            wide
            loading={quota.busy}
            label={quota.checking ? t("aiPanel.noQuota.checking") : quota.action}
            disabled={quota.busy || quota.disabled}
            onPress={() => void quota.run()}
          />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { marginBottom: 8 },
  gap: { marginTop: 12 },
});
