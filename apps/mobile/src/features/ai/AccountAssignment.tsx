import type { AiAccounts } from "@dougbot/client";
import { useAccountAssignment } from "@dougbot/client/lib/account-assignment";
import { accountLogin, accountTitle } from "@dougbot/client/lib/ai-accounts";
import { errorText } from "@dougbot/client/lib/errors";
import { namesText } from "@dougbot/client/lib/format";
import { shownName } from "@dougbot/client/lib/shown-name";
import { usePreventRemove } from "expo-router";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useOrg } from "@/providers/org";
import { Button, GroupedList, GroupedRow, ProviderLogo, SearchField, Text, useToast } from "@/ui";
import { AgentFace } from "../shared/Face";
import { useColors } from "../shared/hooks";
import { PushedHeader } from "../shared/parts";
import { Note } from "./parts";

export function AccountAssignment({
  account: login,
  justConnected,
  onClose,
}: {
  account: AiAccounts["accounts"][number];
  justConnected: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { orgId } = useOrg();
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const toast = useToast();
  const leaving = useRef(false);
  const assignment = useAccountAssignment(orgId, login, (count) => {
    toast({ title: t("aiCockpit.assignment.assigned", { count }), icon: "check" });
    leaving.current = true;
    onClose();
  });
  const { account, canPick, many, ids, saving, limit, loading, unavailable } = assignment;
  usePreventRemove(saving, ({ repeat }) => {
    if (leaving.current) repeat();
  });
  return (
    <View style={[styles.screen, { backgroundColor: colors.grouped }]}>
      <PushedHeader
        title={t(justConnected ? "aiCockpit.assignment.connected" : "aiCockpit.assignment.assignAccount")}
        solid={false}
        grouped
      />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        contentContainerStyle={styles.body}
      >
        <GroupedList>
          <GroupedRow
            leading={<ProviderLogo id={account.provider ?? account.kind} size="sm" />}
            label={accountTitle(account)}
            labelLines={0}
            sub={[accountLogin(t, account), account.computer].filter(Boolean).join(" · ")}
          />
        </GroupedList>
        {loading ? (
          <ActivityIndicator color={colors.faint} />
        ) : unavailable ? (
          <>
            <Note icon="x" live>
              {t("aiCockpit.assignment.cannotAssign")}
            </Note>
            <Button variant="secondary" label={t("common.retry")} onPress={assignment.retry} />
          </>
        ) : !canPick ? (
          <Note icon="info" live>
            {t("aiCockpit.assignment.noAgentsHere")}
          </Note>
        ) : (
          <>
            <Text variant="title2" accessibilityRole="header">
              {t(many ? "aiCockpit.assignment.assignMany" : "aiCockpit.assignment.assignOne")}
            </Text>
            {assignment.searchable && !assignment.reviewing ? (
              <SearchField
                value={assignment.search}
                onChangeText={assignment.setSearch}
                placeholder={t("aiCockpit.assignment.searchAgents")}
                accessibilityLabel={t("aiCockpit.assignment.searchAgents")}
                raised
              />
            ) : null}
            {assignment.canReview || assignment.showAll ? (
              <View style={styles.actions}>
                {assignment.canReview ? (
                  <Button
                    variant="secondary"
                    disabled={saving}
                    label={assignment.reviewing ? t("common.back") : t("drive.selected", { count: ids.length })}
                    onPress={assignment.toggleReview}
                  />
                ) : null}
                {assignment.showAll ? (
                  <Button
                    variant="ghost"
                    disabled={saving}
                    label={
                      assignment.filteredCount
                        ? t("drive.selectAll", { count: assignment.filteredCount })
                        : t(assignment.clear ? "aiCockpit.assignment.clearAgents" : "aiCockpit.assignment.pickAll")
                    }
                    onPress={assignment.toggleAll}
                  />
                ) : null}
              </View>
            ) : null}
            {assignment.visible.length ? (
              <GroupedList>
                {assignment.visible.map((agent) => {
                  const checked = ids.includes(agent.agentId);
                  return (
                    <GroupedRow
                      key={agent.agentId}
                      leading={<AgentFace agentId={agent.agentId} size={30} live={false} />}
                      label={shownName(agent.name)}
                      labelLines={0}
                      sub={[`@${agent.handle}`, agent.role].filter(Boolean).join(" · ")}
                      checked={checked}
                      disabled={saving || (!checked && many && ids.length === limit)}
                      onPress={() => assignment.toggle(agent.agentId)}
                    />
                  );
                })}
              </GroupedList>
            ) : (
              <Note icon="info" live>
                {t("aiCockpit.assignment.noMatches")}
              </Note>
            )}
            {many && ids.length === limit ? (
              <Note icon="info" live>
                {t("aiCockpit.assignment.assignLimit", { count: limit })}
              </Note>
            ) : null}
          </>
        )}
      </ScrollView>
      <View style={[styles.foot, { paddingBottom: Math.max(insets.bottom, 12) }]}>
        {assignment.error ? (
          <Note icon="x" live danger>
            {errorText(t, assignment.error)}
          </Note>
        ) : assignment.failed.length ? (
          <Note icon="x" live danger>
            {assignment.saved > 0 ? `${t("aiCockpit.assignment.assigned", { count: assignment.saved })} ` : null}
            {t("aiCockpit.assignment.assignFailed", { names: namesText(t, assignment.failed.map(shownName)) })}
          </Note>
        ) : canPick ? (
          <Text variant="small" tone="muted" accessibilityLiveRegion="polite">
            {t(ids.length ? "aiCockpit.assignment.replaceChat" : "aiCockpit.assignment.assignLater")}
            {assignment.narrowsAudience ? ` ${t("aiCockpit.assignment.privatePlan")}` : null}
          </Text>
        ) : null}
        {canPick ? (
          <Button
            wide
            variant="primary"
            disabled={saving || !ids.length}
            loading={saving}
            onPress={assignment.submit}
            label={
              ids.length
                ? t("aiCockpit.assignment.assignCount", { count: ids.length })
                : t("aiCockpit.assignment.assign")
            }
          />
        ) : null}
        <Button
          wide
          variant={canPick ? "ghost" : "primary"}
          disabled={saving}
          onPress={onClose}
          label={t(canPick ? "aiCockpit.assignment.notNow" : "common.close")}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  body: { padding: 16, gap: 12 },
  actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  foot: { paddingTop: 12, paddingHorizontal: 16, gap: 8 },
});
