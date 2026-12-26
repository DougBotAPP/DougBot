import { type ManagedTask, useAgentStatuses, useAiStatus, useTeam } from "@dougbot/client";
import { activityVerb, toolActivity } from "@dougbot/client/lib/activity";
import { durationText } from "@dougbot/client/lib/computer-queue";
import { capitalize } from "@dougbot/client/lib/format";
import { shownName } from "@dougbot/client/lib/shown-name";
import { endedText, taskWaitWords } from "@dougbot/client/lib/task-manager";
import {
  type Desk,
  deskTitle,
  elapsed,
  estimateText,
  type OfficeFilter,
  officeDesks,
  officeList,
} from "@dougbot/client/lib/team-office";
import { useIsFocused } from "expo-router";
import { memo, useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { FlatList, Pressable, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAppActive } from "@/lib/useAppActive";
import {
  Button,
  Card,
  Chip,
  EmptyState,
  Filters,
  Icon,
  IconButton,
  SCREEN_X,
  SearchField,
  SkeletonList,
  Text,
  weights,
} from "@/ui";
import { router } from "@/ui/navigation";
import { AgentFace } from "../shared/Face";
import { LoadFailed } from "../shared/FirstUse";
import { useColors, useMeId, useNow, useOrgId, usePullRefresh } from "../shared/hooks";
import { PushedHeader } from "../shared/parts";
import { useTasksToday } from "../task-manager/hooks";
import { taskHref } from "../task-manager/logic";
import { OfficeMonitor } from "./OfficeMonitor";

const visibility = { itemVisiblePercentThreshold: 5 };
const EMPTY_ACTIVITY: Record<string, number[]> = {};
const deskKey = (d: Desk) => d.agent.id;

export function OfficeScreen() {
  const { t } = useTranslation();
  const c = useColors();
  const orgId = useOrgId();
  const focused = useIsFocused();
  const active = useAppActive() && focused;
  const team = useTeam(orgId);
  const statuses = useAgentStatuses(orgId, active);
  const ai = useAiStatus(orgId, active, 30_000);
  const tasks = useTasksToday({ enabled: active });
  const now = useNow(10_000);
  const { bottom } = useSafeAreaInsets();
  const pull = usePullRefresh(() =>
    Promise.allSettled([team.refetch(), tasks.refetch(), statuses.refetch(), ai.refetch()]),
  );
  const [query, setQuery] = useState("");
  const [compact, setCompact] = useState(false);
  const [filter, setFilter] = useState<OfficeFilter>("all");
  const [visible, setVisible] = useState(() => new Set<string>());
  const onViewableItemsChanged = useCallback(({ viewableItems }: { viewableItems: { item: Desk }[] }) => {
    setVisible((prev) => {
      if (prev.size === viewableItems.length && viewableItems.every((v) => prev.has(v.item.agent.id))) {
        return prev;
      }
      return new Set(viewableItems.map((v) => v.item.agent.id));
    });
  }, []);
  const desks = useMemo(
    () => (team.data && tasks.data ? officeDesks(team.data.agents, tasks.data, statuses.data ?? [], ai.data) : []),
    [team.data, tasks.data, statuses.data, ai.data],
  );
  const { shown, options } = useMemo(() => officeList(t, desks, query, filter), [t, desks, query, filter]);
  const stale = [team, tasks, statuses].some((q) => q.isPaused || q.isError);
  const ready = team.data && tasks.data && statuses.data;
  return (
    <View style={[styles.grow, { backgroundColor: c.grouped }]}>
      <PushedHeader
        grouped
        title={t("team.view.office")}
        right={
          <IconButton
            icon={compact ? "grid" : "list"}
            label={t(compact ? "teamOffice.grid" : "teamOffice.list")}
            onPress={() => setCompact(!compact)}
          />
        }
      />
      {!ready ? (
        stale ? (
          <LoadFailed onRetry={pull.onRefresh} />
        ) : (
          <SkeletonList />
        )
      ) : (
        <FlatList
          data={shown}
          keyExtractor={deskKey}
          onViewableItemsChanged={onViewableItemsChanged}
          viewabilityConfig={visibility}
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{ paddingBottom: bottom + 24 }}
          keyboardShouldPersistTaps="handled"
          refreshing={pull.refreshing}
          onRefresh={pull.onRefresh}
          ListHeaderComponent={
            <View style={styles.toolbar}>
              <View style={styles.inset}>
                <SearchField raised value={query} onChangeText={setQuery} placeholder={t("teamOffice.search")} />
              </View>
              <Filters items={options} value={filter} onChange={(k) => setFilter(k as OfficeFilter)} />
              {stale && (
                <Text variant="footnote" tone="muted" style={styles.inset}>
                  {t("teamOffice.stale")}
                </Text>
              )}
            </View>
          }
          ListEmptyComponent={
            <View style={styles.inset}>
              <EmptyState size="panel" title={t("teamOffice.noResults")} />
              {query || filter !== "all" ? (
                <Button
                  variant="secondary"
                  label={t("teamOffice.clear")}
                  onPress={() => {
                    setFilter("all");
                    setQuery("");
                  }}
                />
              ) : null}
            </View>
          }
          renderItem={({ item }) => (
            <Station
              desk={item}
              now={now}
              activity={tasks.data?.activity ?? EMPTY_ACTIVITY}
              compact={compact}
              visible={active && !stale && visible.has(item.agent.id)}
            />
          )}
        />
      )}
    </View>
  );
}

const marks = {
  running: "play",
  free: "check",
  waiting: "wait",
  queued: "clock",
  private: "lock",
  offline: "pause",
} as const;

const Station = memo(function Station({
  desk,
  now,
  activity,
  compact,
  visible,
}: {
  desk: Desk;
  now: number;
  activity: Record<string, number[]>;
  compact: boolean;
  visible: boolean;
}) {
  const { t } = useTranslation();
  const c = useColors();
  const me = useMeId();
  const { agent, state, lead, review } = desk;
  const name = shownName(agent.name);
  const label =
    state === "free"
      ? t("taskManager.free")
      : state === "queued"
        ? t("taskManager.state.queued")
        : t(`teamOffice.${state}`);
  const title = deskTitle(t, desk);
  const last = state === "free" ? desk.last : null;
  const runId = lead?.runId ?? last?.runId;
  const reviewLink = review && taskHref(review);
  const open = () => router.push(runId ? `/task-manager/${runId}` : `/agent/${agent.id}`);
  const profile = () => router.push(`/agent/${agent.id}`);
  const metrics = lead
    ? [
        t("teamOffice.since", { time: durationText(t, elapsed(lead, now)) }),
        estimateText(t, lead, now),
        lead.plan && lead.plan.total > 0 ? t("teamOffice.plan", lead.plan) : null,
      ]
        .filter(Boolean)
        .join("  ·  ")
    : null;
  return (
    <Card style={styles.card}>
      <View style={compact ? styles.compact : styles.station}>
        <Pressable
          onPress={profile}
          accessibilityRole="button"
          accessibilityLabel={[name, agent.role, label, t("teamOffice.profile")].filter(Boolean).join(", ")}
          style={({ pressed }) => [styles.row, pressed && styles.pressed]}
        >
          <AgentFace
            agentId={agent.id}
            size={compact ? 30 : 40}
            mode={state === "running" ? "run" : "idle"}
            live={visible}
          />
          <View style={styles.grow}>
            <Text variant="body" numberOfLines={1} style={styles.name}>
              {name}
            </Text>
            {!compact && (
              <Text variant="footnote" tone="muted" numberOfLines={1}>
                {agent.role || `@${agent.handle}`}
              </Text>
            )}
          </View>
          <Chip icon={marks[state]} label={label} tone={state === "waiting" ? "wait" : "neutral"} />
        </Pressable>
        {lead && !desk.hidden && (
          <OfficeMonitor
            agentId={agent.id}
            activity={activity}
            now={now}
            visible={visible}
            compact={compact || state !== "running"}
          />
        )}
        <Pressable
          onPress={open}
          accessibilityRole="button"
          accessibilityHint={t(runId ? "teamOffice.execution" : "teamOffice.profile")}
          style={({ pressed }) => [styles.row, pressed && styles.pressed]}
        >
          <View style={[styles.grow, styles.copy]}>
            <Text
              variant={compact ? "subhead" : "body"}
              tone={lead ? "ink" : "ink2"}
              numberOfLines={compact ? 1 : 3}
              style={lead ? styles.name : undefined}
            >
              {title}
            </Text>
            {lead && !compact && <Action task={lead} now={now} />}
            {last && (
              <Text variant="footnote" tone="muted">
                {t("teamOffice.last")} · {endedText(t, last, me)}
              </Text>
            )}
            {metrics && (
              <Text variant="footnote" tone="muted" style={styles.time}>
                {metrics}
              </Text>
            )}
          </View>
          <Icon name="right" size={16} color={c.faint} />
        </Pressable>
        {(reviewLink || desk.tasks.length > 1) && (
          <View style={styles.buttons}>
            {reviewLink && (
              <Button
                size="sm"
                variant="primary"
                label={t("teamOffice.review")}
                onPress={() => router.push(reviewLink)}
              />
            )}
            {desk.tasks.length > 1 && (
              <Button
                size="sm"
                variant="secondary"
                label={t("teamOffice.more", { count: desk.tasks.length - 1 })}
                onPress={() => router.push(`/agent-tasks/${agent.id}`)}
              />
            )}
          </View>
        )}
      </View>
    </Card>
  );
});

function Action({ task, now }: { task: ManagedTask; now: number }) {
  const { t, i18n } = useTranslation();
  const wait = taskWaitWords(t, i18n.language, task, now);
  const step = task.now;
  let words = "";
  if (task.status === "waiting_approval" && task.work?.state !== "you") words = t("presence.agent.waiting_approval");
  else if (wait) words = [wait.state, wait.next].filter(Boolean).join(" · ");
  else if (step && task.status === "running") {
    const verb = capitalize(activityVerb(t, toolActivity(step.tool, step.connector, step.detail, step)), i18n.language);
    words = [verb, step.detail].filter(Boolean).join(" · ");
  }
  return words ? (
    <Text variant="subhead" tone="ink2" numberOfLines={2}>
      {words}
    </Text>
  ) : null;
}

const styles = StyleSheet.create({
  grow: { flex: 1, minWidth: 0 },
  inset: { paddingHorizontal: SCREEN_X },
  toolbar: { paddingTop: 8, gap: 8, paddingBottom: 12 },
  card: { marginHorizontal: SCREEN_X, marginBottom: 12 },
  station: { padding: 16, gap: 14 },
  compact: { paddingHorizontal: 14, paddingVertical: 10, gap: 5 },
  row: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: 44 },
  buttons: { flexDirection: "row", flexWrap: "wrap", gap: 10 },
  name: { fontWeight: weights.semibold },
  copy: { gap: 4 },
  time: { fontVariant: ["tabular-nums"], marginTop: 3 },
  pressed: { opacity: 0.6 },
});
