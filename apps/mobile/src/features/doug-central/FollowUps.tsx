import type { CentralFollowUpGroup } from "@dougbot/client/lib/doug-central-view";
import { initiativeStatus } from "@dougbot/client/lib/proactivity-view";
import { shownName } from "@dougbot/client/lib/shown-name";
import type { Href } from "expo-router";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { Button, Text } from "@/ui";
import { router } from "@/ui/navigation";
import { useFollowUp } from "../chat/InitiativeActions";
import { SheetHostProvider } from "../shared/SheetHost";
import { initiativeHref } from "./logic";
import { ToolList } from "./ToolList";

export function FollowUps({ groups }: { groups: CentralFollowUpGroup[] }) {
  const { t } = useTranslation();
  return (
    <SheetHostProvider>
      <View style={styles.groups}>
        <Text variant="title" accessibilityRole="header">
          {t("proactivity.follow")}
        </Text>
        {groups.map((group) => (
          <WorkspaceFollowUps key={group.orgId} group={group} />
        ))}
      </View>
    </SheetHostProvider>
  );
}

function WorkspaceFollowUps({ group: { orgId, name, items } }: { group: CentralFollowUpGroup }) {
  const { t, i18n } = useTranslation();
  const { open, send, pending } = useFollowUp(orgId);
  return (
    <ToolList title={name} rows={items} rowKey={(item) => item.id}>
      {(item) => {
        const href = initiativeHref(orgId, item);
        return (
          <View style={styles.row}>
            <View style={styles.line}>
              <Text variant="callout" style={styles.name}>
                {shownName(item.agentName)}
              </Text>
              <Text variant="footnote" tone="ink2">
                {initiativeStatus(t, i18n.language, item)}
              </Text>
            </View>
            <Text selectable>{item.text}</Text>
            <View style={styles.actions}>
              <Button
                size="sm"
                variant="secondary"
                disabled={pending}
                label={t("proactivity.resolve")}
                onPress={() => send(item, "resolve")}
              />
              <Button
                size="sm"
                variant="secondary"
                disabled={pending}
                label={t("blocks.app.dismiss")}
                onPress={() => send(item, "dismiss")}
              />
              {/* Keep the sheet's local chat shortcut off. Only /link can switch workspaces here. */}
              <Button
                size="sm"
                variant="ghost"
                disabled={pending}
                label={t("dougCentral.triage.more")}
                onPress={() => open(item, true)}
              />
              {href && (
                <Button
                  size="sm"
                  variant="text"
                  label={t("dougCentral.triage.openPlace.conversation")}
                  onPress={() => router.push(href as Href)}
                />
              )}
            </View>
          </View>
        );
      }}
    </ToolList>
  );
}

const styles = StyleSheet.create({
  groups: { gap: 16 },
  row: { gap: 8, paddingVertical: 12 },
  name: { fontWeight: "700" },
  line: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 },
  actions: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: 8, rowGap: 12 },
});
