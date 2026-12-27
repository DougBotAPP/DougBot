import { useApi, useDecideVideoReview, useDismissReview, type VideoReviewSummary } from "@dougbot/client";
import { Image } from "expo-image";
import { memo, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Alert, Pressable, StyleSheet, View } from "react-native";
import { Button, Icon, PressScale, Text, useTheme, useToast } from "@/ui";
import { slopOf } from "@/ui/Button";
import { GlassCard } from "@/ui/GlassCard";
import { glassBox, glassLook } from "@/ui/glass-look";
import { PaneGrid } from "@/ui/PaneGrid";
import { usePane } from "@/ui/pane";
import { columnsIn } from "@/ui/pane-layout";
import { CARD_PAD, SCREEN_X } from "@/ui/rhythm";
import { useSimpleMode } from "@/ui/simple-mode";
import { AgentFace, Face } from "../shared/Face";
import { useColors, useErrorToast, useOrgId, useWhen } from "../shared/hooks";
import { successHaptic } from "../shared/parts";
import { reviewCover } from "./feed";
import { ownSource, useReviewWords } from "./media";
import { openReview } from "./open";

// TabScreen owns the scroll view. Keep the first render small, including in a long history.
const PAGE = 16;
/** A piece beside another: its three actions whole. */
const REVIEW_MIN = 340;

export function ReviewCards({ rows, meId }: { rows: VideoReviewSummary[]; meId: string }) {
  const { t } = useTranslation();
  const [limit, setLimit] = useState(PAGE);
  const { width } = usePane();
  const shown = rows.slice(0, limit);
  const more =
    rows.length > limit ? (
      <View style={styles.more}>
        <Button wide variant="secondary" label={t("mobile.activity.more")} onPress={() => setLimit(limit + PAGE)} />
      </View>
    ) : null;
  // Where two fit side by side each piece is a card of its own.
  if (columnsIn(width - 2 * SCREEN_X, REVIEW_MIN, 12) > 1)
    return (
      <>
        <PaneGrid min={REVIEW_MIN} gap={12} inset={SCREEN_X}>
          {shown.map((review) => (
            <GlassCard key={`${review.id}:${review.version}`} style={styles.group}>
              <ReviewCard review={review} first mine={review.sender?.id === meId} />
            </GlassCard>
          ))}
        </PaneGrid>
        {more}
      </>
    );
  return (
    <GlassCard style={styles.group}>
      {shown.map((review, i) => (
        <ReviewCard
          key={`${review.id}:${review.version}`}
          review={review}
          first={i === 0}
          mine={review.sender?.id === meId}
        />
      ))}
      {more}
    </GlassCard>
  );
}

const ReviewCard = memo(function ReviewCard({
  review: r,
  first,
  mine,
}: {
  review: VideoReviewSummary;
  first: boolean;
  mine: boolean;
}) {
  const { t } = useTranslation();
  const w = useReviewWords();
  const when = useWhen();
  const c = useColors();
  const name = r.account?.name || r.client || r.sender?.name || r.agent?.name || w.team.folders.noClient;
  const time = [when.day(r.updatedAt), when.time(r.updatedAt)].join(" · ");
  const excerpt = r.excerpt?.trim() || (r.taskTitle !== r.title ? r.taskTitle : "");
  const status =
    r.status !== "in_review"
      ? mine && r.status === "changes"
        ? w.editor.toDo
        : w.status[r.status]
      : r.dismissed
        ? w.feed.hidden
        : "";
  return (
    <View style={[styles.row, !first && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.line }]}>
      <Pressable
        onPress={() => openReview(r.id)}
        accessibilityRole="button"
        accessibilityLabel={[
          t("mobile.vidro.board.review.open", { title: r.title }),
          w.version(r.version),
          name,
          time,
          excerpt,
          status,
        ]
          .filter(Boolean)
          .join(", ")}
        style={styles.content}
      >
        <Poster review={r} />
        <View style={styles.copy}>
          <View style={styles.meta}>
            <View style={styles.author}>
              {r.agent ? (
                <AgentFace agentId={r.agent.id} size={16} live={false} />
              ) : r.sender ? (
                <Face who={{ type: "person", id: r.sender.id }} size={16} live={false} />
              ) : null}
              <Text variant="label" tone="ink" style={styles.name}>
                {name}
              </Text>
            </View>
            <Text variant="caption" tone="muted" style={styles.time}>
              {time}
            </Text>
          </View>
          <Text variant="title2">
            {r.title}{" "}
            <Text variant="caption" tone="muted">
              {w.version(r.version)}
            </Text>
          </Text>
          {excerpt ? (
            <Text variant="small" numberOfLines={4}>
              {excerpt}
            </Text>
          ) : null}
          {status ? (
            <Text variant="label" tone="ink2">
              {status}
            </Text>
          ) : null}
          {r.openNotes > 0 ? <Text variant="footnote">{w.notesOpen(r.openNotes)}</Text> : null}
        </View>
      </Pressable>
      {r.status === "in_review" && !r.dismissed && !r.agent && !r.sender ? (
        <Text variant="footnote">{w.agentGone}</Text>
      ) : null}
      {r.status === "in_review" && !mine ? <Actions review={r} /> : null}
    </View>
  );
});

const Poster = memo(function Poster({ review }: { review: VideoReviewSummary }) {
  const c = useColors();
  const api = useApi();
  const orgId = useOrgId();
  const { t } = useTranslation();
  const uri = reviewCover(review, orgId, api.videoReviews?.pageUrl, api.artifacts.pictureUrl);
  const source = useMemo(() => (uri ? ownSource(uri, uri) : null), [uri]);
  const [failed, setFailed] = useState("");
  const video = review.medium === "video";
  return (
    <View style={[styles.poster, { backgroundColor: c.sunken }]}>
      {source && uri && failed !== uri ? (
        <Image
          source={source}
          cachePolicy="memory-disk"
          recyclingKey={uri}
          style={StyleSheet.absoluteFill}
          contentFit="cover"
          onError={() => setFailed(uri)}
        />
      ) : review.agent ? (
        <AgentFace agentId={review.agent.id} size={48} live={false} />
      ) : review.sender ? (
        <Face who={{ type: "person", id: review.sender.id }} size={48} live={false} />
      ) : (
        <Icon name={video ? "play" : "image"} size={32} color={c.muted} />
      )}
      {video ? (
        <View style={styles.play}>
          <Icon name="play" size={12} color="#fff" />
          <Text variant="caption" style={styles.playLabel}>
            {t("lab.review.video")}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

function Actions({ review }: { review: VideoReviewSummary }) {
  const w = useReviewWords();
  const orgId = useOrgId();
  const toast = useToast();
  const onError = useErrorToast();
  const decide = useDecideVideoReview(orgId, review.id);
  const dismiss = useDismissReview(orgId, review.id);
  const busy = decide.isPending || dismiss.isPending;
  const unavailable = !review.agent && !review.sender;
  const { id, title, version } = review;
  const setDismissed = async (dismissed: boolean) => {
    try {
      await dismiss.mutateAsync({ version, dismissed });
      successHaptic();
      toast({ title: dismissed ? w.feed.hidden : w.feed.undone });
    } catch (error) {
      onError(error);
    }
  };
  if (review.dismissed)
    return (
      <Button
        variant="secondary"
        wide
        label={w.feed.restore}
        onPress={() => void setDismissed(false)}
        loading={dismiss.isPending}
      />
    );
  const approve = () =>
    Alert.alert(title, w.feed.approveConfirm, [
      { text: w.cancel, style: "cancel" },
      {
        text: w.approve,
        onPress: async () => {
          try {
            await decide.mutateAsync({ decision: "approve", version });
            successHaptic();
          } catch (error) {
            onError(error);
          }
        },
      },
    ]);
  const discard = () =>
    Alert.alert(title, w.feed.dismissHint, [
      { text: w.cancel, style: "cancel" },
      { text: w.feed.dismiss, style: "destructive", onPress: () => void setDismissed(true) },
    ]);
  return (
    <View style={styles.actions}>
      <Action
        kind="green"
        label={w.approve}
        onPress={approve}
        disabled={busy || unavailable}
        loading={decide.isPending}
      />
      <Action
        kind="plate"
        label={w.feed.changes}
        onPress={() => openReview(id, version)}
        disabled={busy || unavailable}
      />
      <Action kind="danger" label={w.feed.dismiss} onPress={discard} disabled={busy} loading={dismiss.isPending} />
    </View>
  );
}

function Action({
  kind,
  label,
  onPress,
  disabled,
  loading,
}: {
  kind: "green" | "plate" | "danger";
  label: string;
  onPress: () => void;
  disabled: boolean;
  loading?: boolean;
}) {
  const { colors, scheme } = useTheme();
  const simple = useSimpleMode();
  const look = glassLook(scheme, kind === "danger" ? "plate" : kind, simple, colors);
  const danger = kind === "danger";
  const color = danger ? (scheme === "dark" ? "#FF999D" : colors.danger) : look.ink;
  return (
    <PressScale
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled, busy: !!loading }}
      hitSlop={slopOf(40)}
      onPress={onPress}
      disabled={disabled}
      style={styles.action}
      contentStyle={[styles.button, glassBox(look, 20), { backgroundColor: look.solid }, danger && styles.danger]}
    >
      {loading ? (
        <ActivityIndicator size="small" color={color} />
      ) : (
        <Text variant="label" style={[styles.buttonLabel, { color }]}>
          {label}
        </Text>
      )}
    </PressScale>
  );
}

const styles = StyleSheet.create({
  group: { paddingHorizontal: CARD_PAD },
  more: { paddingBottom: CARD_PAD },
  row: { paddingVertical: CARD_PAD, gap: 12 },
  content: { flexDirection: "row", alignItems: "flex-start", gap: 12 },
  poster: {
    width: "35%",
    maxWidth: 132,
    aspectRatio: 4 / 5,
    borderRadius: 12,
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  play: {
    position: "absolute",
    bottom: 4,
    left: 4,
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 10,
    backgroundColor: "rgba(0,0,0,0.74)",
  },
  playLabel: { color: "#fff", fontSize: 10, lineHeight: 13 },
  copy: { flex: 1, minWidth: 0, gap: 4 },
  meta: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4, justifyContent: "space-between" },
  author: { flexDirection: "row", alignItems: "center", gap: 4, maxWidth: "100%" },
  name: { flexShrink: 1 },
  time: { marginLeft: "auto" },
  actions: { flexDirection: "row", gap: 8 },
  action: { flex: 1, minWidth: 0 },
  button: { minHeight: 40, alignItems: "center", justifyContent: "center", paddingHorizontal: 4, paddingVertical: 4 },
  danger: { borderWidth: 0, backgroundColor: "rgba(225, 75, 90, 0.1)" },
  buttonLabel: { textAlign: "center" },
});
