import {
  filterReviews,
  firstTab,
  mixedIn,
  type ReviewFeedFilter,
  type ReviewWho,
  reviewTabsByWho,
  teamPeople,
  useApi,
  useVideoReviews,
  type VideoReviewSummary,
} from "@dougbot/client";
import { Image } from "expo-image";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, RefreshControl, StyleSheet, View } from "react-native";
import {
  Button,
  Chip,
  Count,
  EmptyState,
  Filters,
  GroupedList,
  GroupedRow,
  type HeaderAction,
  IconButton,
  PersonAvatar,
  PULL_TINT,
  Segmented,
  SkeletonList,
  Text,
} from "@/ui";
import { router } from "@/ui/navigation";
import { SCREEN_X, TOUCH } from "@/ui/rhythm";
import { ActivityScreen } from "../activity/ActivityScreen";
import { useDecisions } from "../activity/useDecisions";
import { AgentFace, Face } from "../shared/Face";
import { useColors, useDirectory, useMeId, useOrgId, usePullRefresh, useWhen } from "../shared/hooks";
import { PushedLargeTitle } from "../shared/PushedLargeTitle";
import { RetryLine } from "../shared/TeamSkyEmpty";

import { TabScreen } from "../shell/TabScreen";
import { DESIGN_THUMB_WIDTH, designCoverUrl, reviewThumbnailKind } from "./design-logic";
import { reviewFeed } from "./feed";
import { statusIcon, statusTone } from "./logic";
import { ownSource, useReviewWords } from "./media";
import { openReview } from "./open";
import { ReviewCards } from "./ReviewCards";
import { ReviewTabIcon } from "./ReviewTabIcon";
import { openSendWork } from "./SendWorkScreen";
import { filterRow, pickInRow, type RowState } from "./team-logic";

const EMPTY_REVIEWS: VideoReviewSummary[] = [];

export function ReviewsScreen({ tab = false }: { tab?: boolean }) {
  return tab ? <ReviewTab /> : <FullList />;
}

function ReviewTab() {
  const w = useReviewWords();
  const { t } = useTranslation();
  const meId = useMeId() ?? "";
  const reviews = useVideoReviews(useOrgId());
  const decisions = useDecisions();
  const pull = usePullRefresh(reviews.refetch);
  const [deciding, setDeciding] = useState(false);
  const [history, setHistory] = useState(false);
  const [filter, setFilter] = useState<ReviewFeedFilter>("all");
  const [query, setQuery] = useState("");
  const rows = reviews.data ?? EMPTY_REVIEWS;
  const feed = useMemo(() => reviewFeed(rows, meId, filter, history, query), [rows, meId, filter, history, query]);
  const mine = useMemo(() => reviewTabsByWho(rows, meId).find((tab) => tab.key === "mine")?.waiting ?? 0, [rows, meId]);
  const tabs = (
    <ReviewTabs
      deciding={deciding}
      onChange={setDeciding}
      materials={history ? t("lab.review.materials") : w.filters.open}
      reviews={reviews.data && meId ? feed.total : null}
      decisions={decisions.state === "ready" ? decisions.count : null}
    />
  );
  const send: HeaderAction = { icon: "plus", sf: "plus", label: w.team.send, onPress: () => openSendWork() };
  if (deciding)
    return (
      <ActivityScreen
        renderTab={({ actions, ...props }) => (
          <TabScreen title={w.title} below={tabs} actions={[...(actions ?? []), send]} {...props} />
        )}
      />
    );
  const toggleHistory = () => {
    setHistory(!history);
    setFilter("all");
    setQuery("");
  };
  const fullList = () => router.push("/review");
  const labels = {
    ...w.feed,
    approved: t("mobile.vidro.board.review.approved"),
    changes: w.status.changes,
  };
  const loading = reviews.isLoading || (!meId && !reviews.isError);
  const filters = feed.filters.map(({ key, count }) => ({
    key,
    label: labels[key],
    ...(key === "all" ? {} : { count }),
  }));
  return (
    <TabScreen
      title={history ? w.feed.history : w.title}
      actions={[
        { icon: "sliders", sf: "slider.horizontal.3", label: w.feed.list, onPress: fullList },
        {
          icon: history ? "back" : "clock",
          sf: history ? "chevron.left" : "clock",
          label: history ? w.back : w.feed.history,
          onPress: toggleHistory,
        },
        send,
      ]}
      find={{ query, onQuery: setQuery }}
      refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} tintColor={PULL_TINT} />}
      below={
        <>
          {tabs}
          {reviews.data && meId ? (
            <Filters
              items={
                mine && !history
                  ? [...filters, { key: "mine", label: w.team.tabs.mine, count: mine, divider: true }]
                  : filters
              }
              value={filter}
              onChange={(key) => (key === "mine" ? fullList() : setFilter(key as ReviewFeedFilter))}
            />
          ) : null}
        </>
      }
    >
      <View style={styles.feed}>
        {reviews.isError ? <RetryLine onRetry={() => void reviews.refetch()} /> : null}
        {loading ? (
          <SkeletonList rows={4} />
        ) : !reviews.data && reviews.isError ? null : feed.shown.length ? (
          <ReviewCards key={`${history}:${filter}:${query}`} rows={feed.shown} meId={meId} />
        ) : query.trim() ? (
          <EmptyState size="inline" title={t("mobile.find.nothing", { q: query.trim() })} />
        ) : (
          <EmptyState
            size="page"
            agent
            title={history ? w.feed.emptyHistory : w.empty}
            action={
              filter !== "all" ? (
                <Button variant="secondary" label={w.feed.all} onPress={() => setFilter("all")} />
              ) : history ? (
                <Button variant="secondary" label={w.back} onPress={toggleHistory} />
              ) : (
                <Button variant="primary" label={w.team.send} onPress={send.onPress} />
              )
            }
          />
        )}
      </View>
    </TabScreen>
  );
}

function ReviewTabs({
  deciding,
  onChange,
  materials,
  reviews,
  decisions,
}: {
  deciding: boolean;
  onChange: (value: boolean) => void;
  materials: string;
  reviews: number | null;
  decisions: number | null;
}) {
  const { t } = useTranslation();
  const c = useColors();
  const options = [
    { label: materials, count: reviews, decisions: false },
    { label: t("mobile.vidro.place.decisions"), count: decisions, decisions: true },
  ];
  return (
    <View accessibilityRole="tablist" style={[styles.tabs, { borderBottomColor: c.line }]}>
      {options.map((option) => {
        const selected = deciding === option.decisions;
        const tint = selected ? c.greenText : c.muted;
        return (
          <Pressable
            key={option.label}
            onPress={() => onChange(option.decisions)}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            style={[styles.tab, { borderBottomColor: selected ? tint : "transparent" }]}
          >
            <ReviewTabIcon decisions={option.decisions} color={tint} />
            <Text variant="title" tone={selected ? "ink" : "muted"} style={styles.tabLabel}>
              {option.label}
            </Text>
            {option.count !== null ? (
              <Count
                value={option.count}
                size={12}
                inverted
                fill={selected ? c.chosen : c.plate}
                color={tint}
                max={99}
              />
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
}

/**
 * Revisão on the phone, by who made the work (docs/adr/doug-0015-team-work-review.md, the web's tabs): Meus ajustes
 * (once I sent work: the changes asked of me), Agentes and Equipe, each with what waits. Under them one sideways row:
 * Equipe's people, Vídeos or Peças where the tab holds both, and Para revisar or Todos. "Mandar para revisão" sends
 * one's own work. A row opens the work's Revisor.
 */
function FullList() {
  const w = useReviewWords();
  const orgId = useOrgId();
  const meId = useMeId() ?? "";
  const reviews = useVideoReviews(orgId);
  const pull = usePullRefresh(reviews.refetch);
  const everything = reviews.data ?? EMPTY_REVIEWS;
  const tabs = useMemo(() => reviewTabsByWho(everything, meId), [everything, meId]);
  const [who, setWho] = useState<ReviewWho>("agents");
  // It opens on the tab with work waiting once the list is in, and then stays where the person puts it.
  const picked = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the list (and who I am) first arrive
  useEffect(() => {
    if (picked.current || !reviews.isSuccess || !meId) return;
    picked.current = true;
    setWho(firstTab(tabs));
  }, [reviews.isSuccess, meId]);
  const shownWho = tabs.some((x) => x.key === who) ? who : "agents";
  const [row, setRow] = useState<RowState>({ person: null, medium: "all", status: "open" });
  const people = useMemo(() => teamPeople(everything, meId), [everything, meId]);
  const person = shownWho === "team" && people.some((p) => p.id === row.person) ? row.person : null;
  const mixed = useMemo(() => mixedIn(everything, shownWho, meId), [everything, shownWho, meId]);
  const medium = mixed ? row.medium : "all";
  const { list, open } = useMemo(() => {
    const filtered = filterReviews(everything, { who: shownWho, person, medium, status: row.status }, meId);
    if (row.status === "open") return { list: filtered, open: filtered.length };
    const openStatus = shownWho === "mine" ? "changes" : "in_review";
    let openCount = 0;
    for (let i = 0; i < filtered.length; i++) {
      if (filtered[i]?.status === openStatus) openCount++;
    }
    return { list: filtered, open: openCount };
  }, [everything, shownWho, person, medium, row.status, meId]);
  const filters = filterRow(
    { who: shownWho, people, mixed, open, person, medium, status: row.status },
    {
      everyone: w.team.everyone,
      video: w.team.medium.video,
      design: w.team.medium.design,
      open: shownWho === "mine" ? w.editor.toDo : w.filters.open,
      all: w.filters.all,
    },
  );
  const send = () => openSendWork();
  const empty =
    shownWho === "mine"
      ? { title: w.team.emptyMine, text: w.team.emptyMineText }
      : shownWho === "team"
        ? { title: w.team.emptyTeam, text: w.team.emptyTeamText }
        : { title: w.team.emptyAgents, text: w.team.emptyAgentsText };
  const body = (
    <View style={styles.in}>
      <Segmented
        wide
        value={shownWho}
        onChange={(v) => setWho(v as ReviewWho)}
        items={tabs.map((x) => ({
          key: x.key,
          label: w.team.tabs[x.key],
          ...(x.waiting > 0 ? { count: x.waiting } : {}),
        }))}
      />
      <View style={styles.row}>
        <Filters items={filters.items} value={filters.value} onChange={(key) => setRow((r) => pickInRow(r, key))} />
      </View>
      {reviews.isLoading ? (
        <SkeletonList rows={4} />
      ) : reviews.isError && !reviews.data ? (
        // The same line as every tab's failed load (Decisões, Portal): what happened and "Tentar de novo".
        <RetryLine onRetry={() => void reviews.refetch()} />
      ) : list.length === 0 ? (
        <EmptyState
          size="page"
          agent
          title={empty.title}
          subtitle={empty.text}
          action={
            shownWho === "team" ? (
              <Button variant="primary" icon="plus" label={w.team.send} onPress={send} />
            ) : undefined
          }
        />
      ) : (
        <GroupedList>
          {list.map((r) => (
            <ReviewRow key={r.id} review={r} mine={r.sender?.id === meId} />
          ))}
        </GroupedList>
      )}
    </View>
  );
  return (
    <PushedLargeTitle
      title={w.title}
      grouped
      right={<IconButton icon="plus" label={w.team.send} onPress={send} />}
      refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} />}
    >
      {body}
    </PushedLargeTitle>
  );
}

const ReviewRow = memo(function ReviewRow({ review: r, mine }: { review: VideoReviewSummary; mine: boolean }) {
  const w = useReviewWords();
  const when = useWhen();
  const api = useApi();
  const orgId = useOrgId();
  const c = useColors();
  const dir = useDirectory();
  const thumb = reviewThumbnailKind(r);
  const coverUri = designCoverUrl(api.videoReviews?.pageUrl, orgId, r, DESIGN_THUMB_WIDTH);
  const [coverFailed, setCoverFailed] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset error state when another cover arrives
  useEffect(() => {
    setCoverFailed(false);
  }, [coverUri]);
  // A design piece stands for itself with its first slide's light preview (docs/adr/doug-0010-design-review.md).
  const cover =
    thumb.kind === "design-image" && coverUri && !coverFailed ? (
      <Image
        source={ownSource(coverUri, coverUri)}
        cachePolicy="memory-disk"
        recyclingKey={coverUri}
        style={[styles.cover, { backgroundColor: c.sunken }]}
        contentFit="cover"
        onError={() => setCoverFailed(true)}
      />
    ) : null;
  const facts = [
    r.client,
    w.version(r.version),
    r.agent ? w.by(r.agent.name) : r.sender ? w.editor.sentBy(r.sender.name) : "",
    r.openNotes > 0 ? w.notesOpen(r.openNotes) : "",
    when.short(r.updatedAt),
  ].filter(Boolean);
  return (
    <GroupedRow
      label={r.title}
      labelLines={2}
      sub={facts.join(" · ")}
      subLines={2}
      media
      leading={
        cover ??
        (r.agent ? (
          <AgentFace agentId={r.agent.id} size={36} live={false} />
        ) : r.sender ? (
          // An editor's own delivery: their face, as the web's list.
          dir.memberById.has(r.sender.id) ? (
            <Face who={{ type: "person", id: r.sender.id }} size={36} live={false} />
          ) : (
            // Someone the directory doesn't know (yet): their initials, never a question mark.
            <PersonAvatar name={r.sender.name} size={36} />
          )
        ) : undefined)
      }
      icon={cover || r.agent || r.sender ? undefined : r.medium === "design" ? "image" : "play"}
      below={
        <View style={styles.chip}>
          {mine && r.status === "changes" ? (
            // Changes asked of me: mine to make (the web's "Ajuste para fazer").
            <Chip tone="wait" icon="pen" label={w.editor.toDo} />
          ) : (
            <Chip tone={statusTone(r.status)} icon={statusIcon(r.status)} label={w.status[r.status]} />
          )}
        </View>
      }
      chevron
      onPress={() => openReview(r.id)}
    />
  );
});

const styles = StyleSheet.create({
  // The pills reach the screen's edges (they scroll sideways), past the list's side margin.
  row: { marginHorizontal: -16 },
  feed: { paddingHorizontal: SCREEN_X, paddingTop: 8, gap: 12 },
  tabs: {
    flexDirection: "row",
    marginHorizontal: SCREEN_X,
    marginBottom: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  tab: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    minHeight: TOUCH,
    gap: 6,
    paddingVertical: 8,
    borderBottomWidth: 2,
  },
  tabLabel: { flexShrink: 1, textAlign: "center" },
  in: { paddingHorizontal: 16, gap: 16 },
  chip: { marginTop: 6 },
  cover: { width: 36, height: 45, borderRadius: 6 },
});
