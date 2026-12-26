import { type Routine, useRoutines } from "@dougbot/client";
import { createsRoutinesFor } from "@dougbot/client/lib/audience";
import { routineRunPreview, routineStateTime, routineStateWords } from "@dougbot/client/lib/routine-view";
import { isOnceTask } from "@dougbot/client/lib/routines";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, RefreshControl, StyleSheet, View } from "react-native";
import Animated, { LayoutAnimationConfig } from "react-native-reanimated";
import { useOrg } from "@/providers/org";
import {
  Button,
  EmptyState,
  Filters,
  Icon,
  IconButton,
  LineIcon,
  ListRow,
  SCREEN_X,
  SearchField,
  SectionHeader,
  SkeletonList,
  Text,
} from "@/ui";
import { useOpenMotion } from "@/ui/motion/light";
import { router } from "@/ui/navigation";
import { routineHref, widgetHref } from "../links/logic";
import { mayCreate } from "../new/logic";
import { AgentFace } from "../shared/Face";
import { FirstUse } from "../shared/FirstUse";
import { useColors, useDirectory, useNamesComputers, useNow, useOrgId, usePullRefresh } from "../shared/hooks";
import { PushedLargeTitleList } from "../shared/PushedLargeTitle";
import { SheetHostProvider } from "../shared/SheetHost";
import { useRoutineMenuOpener, useSay, useWhenText } from "./hooks";
import {
  isAtWork,
  isDoneOnce,
  isPaused,
  isRunning,
  KIND_FILTERS,
  type KindFilter,
  mailTrouble,
  routineSections,
  routineTitle,
  STATUS_FILTERS,
  type StatusFilter,
  whenIcon,
} from "./logic";
import { RoutineHorizon } from "./RoutineHorizon";

/** Rows whose agent moves (a long list stays light). */
const LIVE_ROWS = 8;
/** While a run works (or waits), the list is asked again this often: its state and its strip move on. */
const WORKING_POLL_MS = 15_000;

/**
 * Rotinas, pushed from Você (the web's page on the phone), as Tarefas and Wiki: the large title, "Nova rotina" as the
 * bar's "+" (with none yet, the empty state's own button), the search of the system, one row of filters (Todas,
 * Ativas, Pausadas, Por evento; the sections count, not the chips), the next hours as a horizon, then "No ar" and
 * "Pausadas" in the server's order, the one-offs that already ran folded under "Concluídos". Each row is the agent's
 * face at 52, the routine's name and when it runs with its clock; what needs a look says so in the waiting color.
 * A row opens its routine; a long press its actions.
 */
export function RoutinesScreen({ agentId = null }: { agentId?: string | null }) {
  return (
    <SheetHostProvider>
      <RoutineList agentId={agentId} />
    </SheetHostProvider>
  );
}

type RoutineFlatItem =
  | { kind: "header"; key: string; title: string; count: number }
  | { kind: "row"; key: string; routine: Routine; divider: boolean; live: boolean }
  | { kind: "empty"; key: "empty" }
  | { kind: "doneToggle"; key: "done-toggle"; count: number };

const routineFlatKey = (item: RoutineFlatItem) => item.key;

function RoutineList({ agentId }: { agentId: string | null }) {
  const { t } = useTranslation();
  const c = useColors();
  const orgId = useOrgId();
  const dir = useDirectory();
  const routines = useRoutines(orgId);
  const pull = usePullRefresh(routines.refetch);
  const now = useNow(60_000);
  const namesComputers = useNamesComputers();
  const openMenu = useRoutineMenuOpener("list");
  const whenText = useWhenText(routines.data?.some((routine) => routine.trigger.type === "email") ?? false);
  const [q, setQ] = useState("");
  const [status, setStatus] = useState<StatusFilter>("all");
  const [kind, setKind] = useState<KindFilter>("all");
  const [showDone, setShowDone] = useState(false);
  const list = useMemo(() => routines.data ?? [], [routines.data]);
  const scopedList = useMemo(() => (agentId ? list.filter((r) => r.agentId === agentId) : list), [list, agentId]);
  const sections = useMemo(
    () => routineSections(list, { status, kind, agentId, query: q }, whenText),
    [list, status, kind, agentId, q, whenText],
  );
  const working = list.some(isAtWork);
  const { refetch } = routines;
  useEffect(() => {
    if (!working) return;
    const timer = setInterval(() => void refetch(), WORKING_POLL_MS);
    return () => clearInterval(timer);
  }, [working, refetch]);
  const openNew = () =>
    router.push(agentId ? { pathname: "/routines/new", params: { agent: agentId } } : "/routines/new");
  const clear = useCallback(() => {
    setQ("");
    setStatus("all");
    setKind("all");
  }, []);
  // Some agent this person may make a routine for (`createsRoutinesFor`: they set up its routines and it answers them).
  const createsRoutines = dir.agents.some((a) => createsRoutinesFor(a));
  const mayNew = mayCreate(useOrg().org, "routine", { createsRoutines });
  // A routine paused, resumed, deleted or filtered out while the person watches fades, and the rest slide into place.
  const moves = useOpenMotion();
  const fade = useMemo(() => ({ entering: moves.in, exiting: moves.out }), [moves.in, moves.out]);
  const layout = moves.slide;
  const loaded = !routines.isLoading && !(routines.isError && !routines.data) && scopedList.length > 0;
  const flatItems = useMemo<RoutineFlatItem[]>(() => {
    if (!loaded) return [];
    const out: RoutineFlatItem[] = [];
    let row = 0;
    const pushRows = (items: Routine[]) => {
      for (let i = 0; i < items.length; i++) {
        const r = items[i];
        if (!r) continue;
        row += 1;
        const divider = i > 0;
        const live = row <= LIVE_ROWS;
        out.push({ kind: "row", key: r.id, routine: r, divider, live });
      }
    };
    if (sections.live.length > 0) {
      out.push({
        kind: "header",
        key: "h:live",
        title: status === "paused" ? t("routines.groupPaused") : t("routines.groupLive"),
        count: sections.live.length,
      });
      pushRows(sections.live);
    }
    if (sections.paused.length > 0) {
      out.push({ kind: "header", key: "h:paused", title: t("routines.groupPaused"), count: sections.paused.length });
      pushRows(sections.paused);
    }
    if (
      sections.live.length === 0 &&
      sections.paused.length === 0 &&
      sections.filtered &&
      !(status === "all" && sections.done.length > 0)
    ) {
      out.push({ kind: "empty", key: "empty" });
    }
    if (sections.done.length > 0 && kind === "done") {
      out.push({ kind: "header", key: "h:done", title: t("routines.done"), count: sections.done.length });
      pushRows(sections.done);
    }
    if (sections.done.length > 0 && status === "all" && kind !== "done") {
      out.push({ kind: "doneToggle", key: "done-toggle", count: sections.done.length });
      if (showDone) pushRows(sections.done);
    }
    return out;
  }, [loaded, sections, status, kind, showDone, t]);

  const renderItem = useCallback(
    ({ item }: { item: RoutineFlatItem }) => {
      switch (item.kind) {
        case "header":
          return <SectionHeader title={item.title} count={item.count} />;
        case "row":
          return (
            <Animated.View {...fade} layout={layout}>
              <RoutineListRow
                routine={item.routine}
                whenText={whenText}
                divider={item.divider}
                live={item.live}
                namesComputers={namesComputers}
                onOpenMenu={openMenu}
              />
            </Animated.View>
          );
        case "empty":
          return (
            <Animated.View {...fade} layout={layout}>
              <EmptyState
                size="inline"
                title={t("routines.noResults")}
                action={<Button variant="secondary" size="sm" label={t("filters.clearAll")} onPress={clear} />}
              />
            </Animated.View>
          );
        case "doneToggle":
          return (
            <Pressable
              onPress={() => setShowDone((v) => !v)}
              accessibilityRole="button"
              accessibilityState={{ expanded: showDone }}
              hitSlop={4}
              style={({ pressed }) => [styles.doneToggle, pressed && styles.pressed]}
            >
              <Icon name={showDone ? "chev" : "right"} size={15} color={c.muted} />
              <Text variant="small" tone="muted" style={styles.bold}>
                {t("routines.doneToggle", { count: item.count })}
              </Text>
            </Pressable>
          );
      }
    },
    [fade, layout, whenText, namesComputers, openMenu, t, clear, showDone, c.muted],
  );

  const header = routines.isLoading ? (
    // Loading: the rows' own shape, never a spinner.
    <SkeletonList rows={4} />
  ) : routines.isError && !routines.data ? (
    <View style={styles.center}>
      <Text tone="muted" style={styles.centerText}>
        {t("mobile.routines.loadFailed")}
      </Text>
      <Button variant="secondary" size="sm" label={t("mobile.common.retry")} onPress={() => void refetch()} />
    </View>
  ) : scopedList.length === 0 ? (
    <FirstUse place="routines" acts={mayNew} label={t("routines.new")} onPress={openNew} />
  ) : (
    <>
      <View style={styles.search}>
        <SearchField
          value={q}
          onChangeText={setQ}
          placeholder={t("routines.search")}
          accessibilityLabel={t("routines.search")}
          returnKeyType="search"
        />
      </View>
      {/* What kind: routines that repeat apart from one-off tasks (docs/adr/doug-0153-one-off-scheduled-tasks.md). */}
      <Filters
        items={KIND_FILTERS.map((k) => ({ key: k, label: t(`routines.kind.${k}`) }))}
        value={kind}
        onChange={(choice) => {
          setKind(choice as KindFilter);
          if (choice === "done") setStatus("all");
        }}
      />
      {/* One row of filters, words only: the sections below say how many. */}
      {kind === "done" ? null : (
        <Filters
          items={STATUS_FILTERS.map((s) => ({ key: s, label: t(`routines.status.${s}`) }))}
          value={status}
          onChange={(k) => setStatus(k as StatusFilter)}
        />
      )}
      <RoutineHorizon routines={scopedList} now={now} />
    </>
  );

  return (
    <LayoutAnimationConfig skipEntering>
      <PushedLargeTitleList
        title={t("routines.title")}
        {...(mayNew ? { right: <IconButton icon="plus" label={t("routines.new")} onPress={openNew} /> } : {})}
        refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} />}
        header={header}
        data={flatItems}
        keyExtractor={routineFlatKey}
        renderItem={renderItem}
      />
    </LayoutAnimationConfig>
  );
}

/**
 * A routine in the list: the agent's face at 52 (asleep while paused, at work while it runs), the routine's name, and
 * when it runs with its clock (faint while paused); what needs a look (a reason it paused, failures, waiting for a
 * computer or a person) takes that line, in the waiting color. A tap opens it (a widget's routine, its widget); a
 * long press its actions.
 */
const RoutineListRow = memo(function RoutineListRow({
  routine: r,
  whenText,
  divider,
  live,
  namesComputers,
  onOpenMenu,
}: {
  routine: Routine;
  whenText: (routine: Routine) => string;
  divider: boolean;
  live: boolean;
  namesComputers: boolean;
  onOpenMenu: (routine: Routine) => void;
}) {
  const { t, i18n } = useTranslation();
  const c = useColors();
  const say = useSay();
  const paused = isPaused(r);
  const done = isDoneOnce(r);
  const running = isRunning(r);
  const state = routineStateWords(r, routineStateTime(t, i18n.language, r), namesComputers);
  const trouble = mailTrouble(r);
  const needsLook = !done && (state.tone === "waiting" || Boolean(trouble));
  // A one-off task says so before its moment ("Tarefa única · Uma vez · …").
  const line = trouble
    ? t(trouble === "error" ? "mail.routine.error" : "mail.routine.needsReconnect")
    : needsLook
      ? say(state)
      : isOnceTask(r)
        ? r.target.type === "conversation" && r.target.cancelIf
          ? `${t("routines.onceChip")} · ${t("promiseCheck.selfCancel.chip")} · ${whenText(r)}`
          : `${t("routines.onceChip")} · ${whenText(r)}`
        : whenText(r);
  const href = r.target.type === "widget" ? widgetHref(r.target.widgetId, r.target.dashboardId) : routineHref(r.id);
  const tint = needsLook ? c.amber : paused || done ? c.faint : c.muted;
  const preview = routineRunPreview(r, say);
  const title = routineTitle(r);
  const menuLabel = t("routines.more", { name: title });
  const openRowMenu = useCallback(() => onOpenMenu(r), [onOpenMenu, r]);
  return (
    <ListRow
      divider={divider}
      leading={
        <AgentFace agentId={r.agentId} size={52} live={live} mode={running ? "run" : paused ? "rest" : "idle"} />
      }
      title={title}
      sub={
        <View style={styles.result}>
          <View style={styles.when}>
            <LineIcon variant="subhead" name={needsLook ? "wait" : whenIcon(r)} size={14} color={tint} />
            <Text variant="subhead" numberOfLines={1} style={[styles.shrink, { color: tint }]}>
              {line}
            </Text>
          </View>
          {preview ? (
            <Text variant="subhead" numberOfLines={2}>
              {preview}
            </Text>
          ) : null}
        </View>
      }
      accessibilityLabel={[title, line, preview].filter(Boolean).join(", ")}
      accessibilityActions={[{ name: "menu", label: menuLabel }]}
      onAccessibilityAction={(e) => {
        if (e.nativeEvent.actionName === "menu") openRowMenu();
      }}
      onLongPress={openRowMenu}
      delayLongPress={380}
      onPress={() => router.push(href)}
    />
  );
});

const styles = StyleSheet.create({
  result: { gap: 4, minWidth: 0 },
  when: { flexDirection: "row", alignItems: "flex-start", gap: 6, minWidth: 0 },
  shrink: { flexShrink: 1, minWidth: 0 },
  center: { alignItems: "center", gap: 12, paddingVertical: 48, paddingHorizontal: 24 },
  centerText: { textAlign: "center" },
  search: { paddingHorizontal: SCREEN_X, paddingTop: 8, paddingBottom: 10 },
  doneToggle: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: SCREEN_X, paddingVertical: 14 },
  pressed: { opacity: 0.6 },
  bold: { fontWeight: "600" },
});
