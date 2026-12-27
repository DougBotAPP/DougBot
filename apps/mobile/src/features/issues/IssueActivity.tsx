import { type Issue, type IssueActivity, useIssueActivity, useIssueConsultations, useIssueLive } from "@dougbot/client";
import { whenAt } from "@dougbot/client/lib/format";
import { issueEventText } from "@dougbot/client/lib/issues";
import type { TFunction } from "i18next";
import { memo, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import Animated, { FadeIn, LayoutAnimationConfig, LinearTransition } from "react-native-reanimated";
import { Chip, Icon, type IconName, SCREEN_X, SectionHeader, Text, useReducedMotion } from "@/ui";
import { MobileConsultTree } from "../chat/ConsultGroup";
import { MessageText } from "../chat/MessageText";
import { MessageFiles } from "../files/MessageFiles";
import { Face, FaceDirectoryProvider } from "../shared/Face";
import { type Directory, useColors, useConnection, useDirectory, useOrgId } from "../shared/hooks";

const eventIcon = (a: IssueActivity): IconName => (a.event === "agent_asked" ? "agent" : "clock");
const ACTIVITY_FADE = { entering: FadeIn.duration(160), layout: LinearTransition.duration(220) };
const NO_FADE = {};

/** "Atividade": what happened to the task, in order, with the comments between the events. */
export function IssueActivityFeed({ issue }: { issue: Issue }) {
  const { t, i18n } = useTranslation();
  const c = useColors();
  const dir = useDirectory();
  const orgId = useOrgId();
  const activity = useIssueActivity(orgId, issue.id);
  const handoffs = useIssueConsultations(orgId, issue.id);
  // A comment or a change from someone else (a person, an agent) shows up while the task is open.
  useIssueLive(orgId, useConnection(), issue);
  const list = activity.data ?? [];
  const handoffList = handoffs.data ?? [];
  // A comment or a change that arrives while the task is open fades in; what was there when it loaded doesn't.
  const reduced = useReducedMotion();
  const fade = reduced ? NO_FADE : ACTIVITY_FADE;
  return (
    <>
      {handoffList.length > 0 ? (
        <View style={styles.handoffs}>
          <SectionHeader title={t("chat.consultTree.taskTitle")} count={handoffList.length} />
          <View style={styles.handoffPad}>
            <MobileConsultTree items={handoffList} channelId={issue.conversation?.channelId ?? null} />
          </View>
        </View>
      ) : null}
      <SectionHeader title={t("issues.activity")} count={list.length} />
      {activity.isSuccess && list.length === 0 ? (
        <Text variant="subhead" tone="faint" style={styles.none}>
          {t("issues.noActivity")}
        </Text>
      ) : null}
      <FaceDirectoryProvider dir={dir}>
        <LayoutAnimationConfig skipEntering>
          {list.map((a) => (
            <ActivityRow
              key={a.id}
              item={a}
              dir={dir}
              fade={fade}
              faintColor={c.faint}
              language={i18n.language}
              t={t}
            />
          ))}
        </LayoutAnimationConfig>
      </FaceDirectoryProvider>
    </>
  );
}

const ActivityRow = memo(function ActivityRow({
  item: a,
  dir,
  fade,
  faintColor,
  language,
  t,
}: {
  item: IssueActivity;
  dir: Directory;
  fade: typeof ACTIVITY_FADE | typeof NO_FADE;
  faintColor: string;
  language: string;
  t: TFunction;
}) {
  const when = whenAt(t, language, a.createdAt);
  if (a.kind === "event") {
    return (
      <Animated.View {...fade} style={styles.event}>
        <Icon name={eventIcon(a)} size={15} color={faintColor} />
        <Text variant="small" tone="muted" style={styles.grow}>
          <Text variant="small" tone="ink2" style={styles.bold}>
            {dir.nameOf(a.author)}
          </Text>
          {` ${issueEventText(t, a, (who) => dir.nameOf(who))} · ${when}`}
        </Text>
        {a.auto ? <Chip label={t("issues.auto")} /> : null}
      </Animated.View>
    );
  }
  return (
    <Animated.View {...fade} style={styles.comment}>
      <Face who={a.author} size={34} live={false} />
      <View style={styles.grow}>
        <Text variant="callout" style={styles.bold}>
          {dir.nameOf(a.author)}{" "}
          <Text variant="footnote" tone="faint">
            {when}
          </Text>
        </Text>
        {a.text ? <MessageText body={a.text} /> : null}
        {a.attachments?.length ? (
          // The chat's files: a print at its own shape (tap opens the viewer), other files as a card.
          <CommentFiles attachments={a.attachments} />
        ) : null}
      </View>
    </Animated.View>
  );
});

/**
 * A comment's files, drawn again only when they change: the task refetches every 10 s while an agent works, and a new
 * list each time redrew every picture and video of the feed.
 */
const CommentFiles = memo(function CommentFiles({ attachments }: { attachments: { id: string; title: string }[] }) {
  const files = useMemo(() => attachments.map((f) => ({ id: f.id, title: f.title, deleted: false })), [attachments]);
  return (
    <View style={styles.files}>
      <MessageFiles files={files} />
    </View>
  );
});

const styles = StyleSheet.create({
  handoffs: { marginBottom: 8 },
  handoffPad: { paddingHorizontal: SCREEN_X },
  files: { marginTop: 8 },
  grow: { flex: 1, minWidth: 0 },
  bold: { fontWeight: "600" },
  none: { paddingHorizontal: SCREEN_X },
  event: { flexDirection: "row", alignItems: "flex-start", gap: 10, paddingHorizontal: SCREEN_X, paddingVertical: 6 },
  comment: { flexDirection: "row", gap: 10, paddingHorizontal: SCREEN_X, paddingVertical: 10 },
});
