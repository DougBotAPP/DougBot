import { type AppNotification, useNotificationReply } from "@dougbot/client";
import { decisionNeedOf, isConversationOnlyQuestion } from "@dougbot/client/lib/decisions";
import { errorText } from "@dougbot/client/lib/errors";
import { replyTarget } from "@dougbot/client/lib/notifications";
import { usageLimitLine } from "@dougbot/client/lib/person-usage";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, StyleSheet, View } from "react-native";
import { Button, GroupedList, GroupedRow, IconButton, Text, useToast } from "@/ui";
import { router } from "@/ui/navigation";
import { isDeviceNotice } from "../devices/logic";
import { DeviceNoticeActions } from "../devices/notices";
import { type AppHref, chatHref } from "../links/logic";
import { openWebPath } from "../links/open-web";
import { ChangeRequestCard } from "../right-hand/SettingsCard";
import { AdminAskAdd } from "../shared/AdminAsk";
import { Face } from "../shared/Face";
import { useColors, useDirectory, useOrgId, useWhen } from "../shared/hooks";
import { useSheet } from "../shared/SheetHost";
import { TextArea } from "../shared/TextArea";
import { UsageLimitActions } from "../usage/people";
import { NoticeSnooze } from "./NoticeSnooze";

/**
 * Full decision detail sheet for non-approval waiting items on Android/iOS:
 * shows untruncated title and context, requesting agent/person, required action badge,
 * related task/conversation navigation, and contextual actions (reply, change request, admin ask, limit, device).
 */
export function DecisionDetailSheet({
  item: n,
  title,
  href,
  web,
  openLabel,
}: {
  item: AppNotification;
  title: string;
  href: AppHref | null;
  web: string | null;
  openLabel: string;
}) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const dir = useDirectory();
  const when = useWhen();
  const c = useColors();
  const sheet = useSheet();
  const toast = useToast();
  const reply = useNotificationReply(orgId);
  const [draft, setDraft] = useState("");

  const actor = n.actors[0];
  const who = actor ? { type: actor.type === "agent" ? ("agent" as const) : ("person" as const), id: actor.id } : null;
  const requesterName = dir.nameOf(who);
  const need = decisionNeedOf(n);
  const needLabel = t(`decisionsPage.need.${need}`);
  const contextLines = [
    n.kind === "usage_limit" ? usageLimitLine(t, n) : null,
    n.latest.text && n.latest.text !== title ? n.latest.text : null,
    n.latest.detail && n.latest.detail !== title && n.latest.detail !== n.latest.text ? n.latest.detail : null,
    n.latest.quote && n.latest.quote !== title && n.latest.quote !== n.latest.text ? n.latest.quote : null,
  ].filter((v): v is string => Boolean(v?.trim()));

  const target = !isConversationOnlyQuestion(n) ? replyTarget(n) : null;
  const canQuickReply = (n.kind === "agent_question" || n.kind === "routine_alert") && target !== null;
  const suggestions = canQuickReply && n.kind === "agent_question" ? (n.latest.suggestions ?? []) : [];

  const issueHref: AppHref | null = n.source.issueNumber != null ? `/issues/${n.source.issueNumber}` : null;
  const conversationChannelId = n.latest.reply?.channelId ?? n.source.dmId ?? n.source.channelId ?? null;
  const conversationHref: AppHref | null = conversationChannelId
    ? chatHref(
        conversationChannelId,
        n.source.threadId ?? null,
        n.latest.reply?.messageId ?? n.source.messageId ?? null,
      )
    : null;

  const navigateTo = (dest: AppHref) => {
    sheet.close(() => router.push(dest));
  };

  const openDestination = () => {
    if (href) navigateTo(href);
    else if (web) sheet.close(() => openWebPath(web));
  };

  const sendReply = (text: string, choice?: boolean) => {
    const clean = text.trim();
    if (!clean || !target || reply.isPending) return;
    reply.mutate(
      { target, text: clean, choice },
      {
        onSuccess: () => {
          setDraft("");
          sheet.close();
        },
        onError: (e) => toast({ title: errorText(t, e), icon: "x" }),
      },
    );
  };

  const hasInlineAction =
    n.kind === "change_request" ||
    (n.kind === "admin_ask" && n.latest.reason === "channel_agent") ||
    n.kind === "usage_limit" ||
    isDeviceNotice(n.kind) ||
    canQuickReply;

  return (
    <ScrollView
      style={styles.scroll}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
    >
      <View style={styles.head}>
        <View style={[styles.badge, { backgroundColor: c.raised, borderColor: c.line }]}>
          <Text variant="caption" style={styles.badgeText}>
            {needLabel}
          </Text>
        </View>
        <IconButton icon="x" plate label={t("mobile.common.close")} onPress={() => sheet.close()} />
      </View>

      <Text variant="title" accessibilityRole="header">
        {title || needLabel}
      </Text>

      {requesterName || n.createdAt ? (
        <View style={styles.meta}>
          {who ? <Face who={who} size={22} live={false} /> : null}
          <Text variant="small" tone="muted" style={styles.grow}>
            {[
              requesterName,
              n.source.label ? (n.kind === "routine_alert" ? n.source.label : `#${n.source.label}`) : null,
              when.short(n.createdAt),
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        </View>
      ) : null}

      {contextLines.length > 0 ? (
        <View style={[styles.contextBox, { backgroundColor: c.raised, borderColor: c.line }]}>
          {contextLines.map((line) => (
            <Text key={line} variant="body" tone="ink2">
              {line}
            </Text>
          ))}
        </View>
      ) : null}

      {n.kind === "change_request" ? <ChangeRequestCard n={n} /> : null}
      {n.kind === "admin_ask" && n.latest.reason === "channel_agent" ? <AdminAskAdd n={n} /> : null}
      {n.kind === "usage_limit" ? <UsageLimitActions n={n} /> : null}
      {isDeviceNotice(n.kind) ? <DeviceNoticeActions item={n} /> : null}

      {canQuickReply ? (
        <View style={styles.replyBox}>
          {suggestions.length > 0 ? (
            <View style={styles.suggestions}>
              {suggestions.map((s) => (
                <Button
                  key={s}
                  variant="secondary"
                  size="sm"
                  label={s}
                  disabled={reply.isPending}
                  onPress={() => sendReply(s, true)}
                />
              ))}
            </View>
          ) : null}
          <TextArea
            value={draft}
            onChangeText={setDraft}
            placeholder={t("notifications.composer.reply")}
            accessibilityLabel={t("notifications.composer.reply")}
          />
          <Button
            variant="primary"
            wide
            label={t("notifications.reply")}
            disabled={!draft.trim() || reply.isPending}
            loading={reply.isPending}
            onPress={() => sendReply(draft)}
          />
        </View>
      ) : null}

      {issueHref || conversationHref ? (
        <GroupedList>
          {issueHref && n.source.issueNumber != null ? (
            <GroupedRow
              key="issue"
              icon="issue"
              label={t("decisionsPage.act.openTask", { number: n.source.issueNumber })}
              chevron
              onPress={() => navigateTo(issueHref)}
            />
          ) : null}
          {conversationHref ? (
            <GroupedRow
              key="conversation"
              icon="chat"
              label={t("decisionsPage.act.openConversation")}
              chevron
              onPress={() => navigateTo(conversationHref)}
            />
          ) : null}
        </GroupedList>
      ) : null}

      {href || web ? (
        href !== conversationHref && href !== issueHref ? (
          <Button
            variant={hasInlineAction ? "secondary" : "primary"}
            wide
            label={openLabel}
            onPress={openDestination}
          />
        ) : null
      ) : !hasInlineAction ? (
        <Text variant="footnote" tone="muted">
          {t("decisionsPage.detail.noDestination")}
        </Text>
      ) : null}
      {!n.doneAt && (
        <Button
          variant="secondary"
          wide
          label={t("notifications.snooze")}
          onPress={() => sheet.open(<NoticeSnooze item={n} />)}
        />
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { maxHeight: 540 },
  content: { gap: 12, paddingBottom: 8 },
  head: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  badge: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  badgeText: { fontWeight: "600" },
  meta: { flexDirection: "row", alignItems: "center", gap: 8 },
  grow: { flex: 1, minWidth: 0 },
  contextBox: {
    padding: 12,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  replyBox: { gap: 8 },
  suggestions: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
});
