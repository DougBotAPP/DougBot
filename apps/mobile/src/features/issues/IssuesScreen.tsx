import {
  type Issue,
  type IssueColumn,
  MISSIONS_WAITING_COUNT,
  useIssueColumns,
  useIssueProjects,
  useIssues,
  useMissionList,
  useTeamAgenda,
  useUnreadTasks,
} from "@dougbot/client";
import { dueLabel } from "@dougbot/client/lib/format";
import { liveProjectFilter, NO_PROJECT, projectFilterRows } from "@dougbot/client/lib/issue-projects";
import { assigneeNames } from "@dougbot/client/lib/issues";
import { can } from "@dougbot/client/lib/permissions";
import { localDay } from "@dougbot/client/lib/team-agenda";
import { memo, type ReactNode, useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  FlatList,
  Platform,
  RefreshControl,
  ScrollView,
  type ScrollViewInstance,
  StyleSheet,
  View,
} from "react-native";
import Animated, { LayoutAnimationConfig } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useOrg } from "@/providers/org";
import {
  Button,
  Filters,
  Icon,
  IconButton,
  ListRow,
  SCREEN_X,
  SearchField,
  SectionHeader,
  Segmented,
  SkeletonList,
  Text,
  textLineOf,
  useClearBarTop,
  useFontScale,
} from "@/ui";
import { mediaRowAxis } from "@/ui/media-row";
import { useOpenMotion } from "@/ui/motion/light";
import { router } from "@/ui/navigation";
import { usePane } from "@/ui/pane";
import { columnsIn } from "@/ui/pane-layout";
import { mayCreate } from "../new/logic";
import { Face } from "../shared/Face";
import { FirstUse } from "../shared/FirstUse";
import { useColors, useDirectory, useMeId, useOrgId, usePullRefresh } from "../shared/hooks";
import { PushedLargeTitle, PushedLargeTitleList } from "../shared/PushedLargeTitle";
import { ActionList, FocusLive, PushedHeader } from "../shared/parts";
import { SheetHostProvider, useSheet } from "../shared/SheetHost";
import { type BoardColumn, issueBoard, taskListSections } from "./logic";
import {
  AssigneeFace,
  BoardCard,
  ColumnHeader,
  ProjectDot,
  ProjectName,
  PropChip,
  StateWords,
  TaskTitle,
  useCardState,
  useColumnLabel,
} from "./parts";
import { LaneFilters, TeamLanes } from "./TeamLanes";
import {
  agendaInReviewTasks,
  agendaTasks,
  type LaneRange,
  type LaneTask,
  type LaneWho,
  myLaneTasks,
  myReviewTasks,
  teamLanes,
  WEEK_DAYS,
} from "./team-board";

/** Cards and rows whose agent moves (a long list stays light). */
const LIVE_CARDS = 8;
const COLUMN_GAP = 12;
/** How much of the next column shows at the edge. */
const PEEK = 41;
/** The narrowest a stage gets beside the others on a big screen. */
const COLUMN_MIN = 200;
/** The list's leading column: the check sits where a row's face would. */
const CHECK_BOX = 52;

type TaskView = "team" | "list" | "board";

/**
 * Tasks, pushed from Você, in three views on one segmented control under the title. Equipe (the default; Minhas
 * for who doesn't administer, see `TeamView`). Lista: the large
 * title and the search of the system, then one list by state, "Para você" first; each row the check in the face's
 * column of 52, the title, who has it (an agent alive while it works) and its state or due date in words; done is the
 * green check. Quadro: the stages side by side, swiped one at a time with the next one showing at the edge, the tabs
 * on top with their counts; custom board columns show as headers, each of A fazer's with "+" for a task in it. "+" in
 * the bar opens "Nova tarefa"; columns are edited on the web only. Switching views is a choice made often: it doesn't
 * animate beyond the control's own slide. Once the workspace has projects, a chip under the views picks one (or the
 * tasks with none): both views then show only its tasks, which the server filters, and a new task starts in it.
 */
export function IssuesScreen() {
  return (
    <SheetHostProvider>
      <Tasks />
    </SheetHostProvider>
  );
}

function Tasks() {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const sheet = useSheet();
  const issues = useIssues(orgId);
  const projects = useIssueProjects(orgId).data?.projects ?? [];
  const admin = can(useOrg().org, "administrator");
  // Equipe first (Minhas for who doesn't administer): who is doing what, and what comes next.
  const [view, setView] = useState<TaskView>("team");
  // "": every task. A project's id, or `none`.
  const [filter, setFilter] = useState("");
  // A project deleted while it was picked: every task again.
  const shown = liveProjectFilter(projects, filter);
  const project = projects.find((p) => p.id === shown);
  const openNew = () =>
    project && !project.archived
      ? router.push({ pathname: "/issues/new", params: { project: project.id } })
      : router.push("/issues/new");
  const pickProject = () => {
    const row = (key: string, label: string, leading: ReactNode, hint?: string) => ({
      key: key || "all",
      label,
      leading,
      ...(hint ? { hint } : {}),
      ...(key === shown ? { trailing: <Icon name="check" size={18} /> } : {}),
      onPress: () => {
        sheet.close();
        setFilter(key);
      },
    });
    sheet.open(
      <ActionList
        items={[
          row("", t("issues.projects.all"), <Icon name="issue" size={20} />),
          ...projectFilterRows(projects).map((p) =>
            p
              ? row(
                  p.id,
                  p.name,
                  <ProjectDot color={p.color} />,
                  p.archived ? t("issues.projects.archivedMark") : undefined,
                )
              : row(NO_PROJECT, t("issues.projects.none"), <ProjectDot />),
          ),
        ]}
      />,
    );
  };
  const mayNew = mayCreate(useOrg().org, "task");
  const empty = issues.isSuccess && (issues.data ?? []).length === 0;
  const right = mayNew ? <IconButton icon="plus" label={t("mobile.issues.new")} onPress={openNew} /> : undefined;
  const views = (
    <>
      <View style={styles.views}>
        <Segmented
          wide
          items={[
            { key: "team", label: t(admin ? "mobile.issues.viewTeam" : "mobile.issues.viewMine") },
            { key: "list", label: t("mobile.issues.viewList") },
            { key: "board", label: t("mobile.issues.viewBoard") },
          ]}
          value={view}
          onChange={(k) => setView(k as TaskView)}
        />
        {projects.length > 0 && view !== "team" ? (
          <View style={styles.project}>
            <PropChip
              label={t("issues.projects.label")}
              value={project?.name ?? t(shown === NO_PROJECT ? "issues.projects.none" : "issues.projects.all")}
              {...(shown ? { leading: <ProjectDot color={project?.color} /> } : { icon: "issue" as const })}
              onPress={pickProject}
            />
          </View>
        ) : null}
      </View>
      <MissionsRow />
    </>
  );
  if (view === "team" && !empty) return <TeamView right={right} views={views} admin={admin} />;
  if (view === "board" && !empty) return <Board right={right} views={views} mayNew={mayNew} project={shown} />;
  return <TaskList right={right} views={views} empty={empty} mayNew={mayNew} onNew={openNew} project={shown} />;
}

/**
 * While missions run: "2 missões em andamento · 1 esperando você", opening them. A mission is a task an agent runs
 * with a plan, so it lives with the tasks (ADR doug-0018). Nothing when none runs, so a workspace that never used one
 * never sees the word.
 */
function MissionsRow() {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const c = useColors();
  const active = useMissionList(orgId, { status: "open", limit: 1 }).data?.counts.active ?? 0;
  const waiting = useMissionList(orgId, MISSIONS_WAITING_COUNT).data?.counts.waitingYou ?? 0;
  if (active === 0) return null;
  return (
    <ListRow
      leading={
        <View style={styles.check}>
          <Icon name="flag" size={24} color={waiting > 0 ? c.amber : c.faint} />
        </View>
      }
      title={t("mobile.missions.running", { count: active })}
      sub={waiting > 0 ? t("mobile.missions.waiting", { count: waiting }) : t("mobile.missions.open")}
      chevron
      accessibilityRole="button"
      onPress={() => router.push("/missions")}
    />
  );
}

type TaskListItem =
  | { kind: "header"; key: string; sectionKey: string; count: number }
  | { kind: "issue"; key: string; issue: Issue; divider: boolean; live: boolean };

const taskListKey = (item: TaskListItem) => item.key;

/** Lista: the search, the views, then the sections ("Para você", Em andamento, Em revisão, A fazer, Feitas hoje). */
function TaskList({
  right,
  views,
  empty,
  mayNew,
  onNew,
  project,
}: {
  right: ReactNode;
  views: ReactNode;
  empty: boolean;
  mayNew: boolean;
  onNew: () => void;
  /** The project filter: "" for every task. */
  project: string;
}) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const meId = useMeId();
  const issues = useIssues(orgId, "", project);
  const pull = usePullRefresh(issues.refetch);
  const [q, setQ] = useState("");
  const query = q.trim().toLowerCase();
  const sections = useMemo(() => {
    const all = issues.data ?? [];
    const shown = query ? all.filter((i) => `${i.title} #${i.number}`.toLowerCase().includes(query)) : all;
    return taskListSections(shown, meId);
  }, [issues.data, query, meId]);
  const showList = !issues.isLoading && !(issues.isError && !issues.data) && !empty;
  const items = useMemo<TaskListItem[]>(() => {
    if (!showList) return [];
    const out: TaskListItem[] = [];
    let row = 0;
    for (const s of sections) {
      out.push({ kind: "header", key: `h:${s.key}`, sectionKey: s.key, count: s.items.length });
      for (let n = 0; n < s.items.length; n++) {
        const i = s.items[n];
        if (!i) continue;
        row += 1;
        const divider = n > 0;
        const live = row <= LIVE_CARDS;
        out.push({ kind: "issue", key: i.id, issue: i, divider, live });
      }
    }
    return out;
  }, [showList, sections]);
  const showProject = project === "";
  const renderItem = useCallback(
    ({ item }: { item: TaskListItem }) =>
      item.kind === "header" ? (
        <SectionHeader title={t(`mobile.issues.list.${item.sectionKey}`)} count={item.count} />
      ) : (
        <TaskRow issue={item.issue} divider={item.divider} live={item.live} project={showProject} />
      ),
    [t, showProject],
  );
  const header = issues.isLoading ? (
    // Loading: the rows' own shape, never a spinner.
    <SkeletonList rows={4} />
  ) : issues.isError && !issues.data ? (
    <View style={styles.center}>
      <Text tone="muted" style={styles.centerText}>
        {t("mobile.issues.loadFailed")}
      </Text>
      <View>
        <Button variant="secondary" size="sm" label={t("mobile.common.retry")} onPress={() => void issues.refetch()} />
      </View>
    </View>
  ) : empty ? (
    <FirstUse place="tasks" acts={mayNew} label={t("mobile.issues.new")} onPress={onNew} />
  ) : (
    <>
      <View style={styles.search}>
        <SearchField
          value={q}
          onChangeText={setQ}
          placeholder={t("mobile.issues.search")}
          accessibilityLabel={t("mobile.issues.search")}
          returnKeyType="search"
        />
      </View>
      {views}
      {sections.length === 0 ? (
        <Text variant="subhead" tone="faint" style={styles.none}>
          {query ? t("mobile.issues.noMatch") : t("mobile.issues.columnEmpty")}
        </Text>
      ) : null}
    </>
  );
  return (
    <PushedLargeTitleList
      title={t("mobile.issues.title")}
      {...(right ? { right } : {})}
      refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} />}
      header={header}
      data={items}
      keyExtractor={taskListKey}
      renderItem={renderItem}
    />
  );
}

/**
 * A task in the list: the check (green once done, faint before), its title whole, then who has it (the agent's face,
 * moving while it works) and its one state in the board card's words ("Pergunta algo" in the attention color), else
 * its due date in words. A long name wraps beside its face, and a state that doesn't fit goes under it, whole.
 */
/** Drawn again only when its own data changes: a long list stays light. */
const TaskRow = memo(function TaskRow({
  issue: i,
  divider,
  live,
  project,
}: {
  issue: Issue;
  divider: boolean;
  live: boolean;
  /** Its project after who has it. A project's own list leaves it out. */
  project: boolean;
}) {
  const { t, i18n } = useTranslation();
  const c = useColors();
  const dir = useDirectory();
  const { state, words } = useCardState(i);
  const done = i.status === "done";
  const running = state?.kind === "running";
  const who =
    i.assignees.length > 0
      ? assigneeNames(
          t,
          i.assignees.map((a) => dir.nameOf(a)),
        )
      : t("mobile.issues.nobody");
  const due = i.dueDate && !done ? dueLabel(t, i18n.language, i.dueDate) : null;
  const axis = mediaRowAxis(16, textLineOf("subhead", useFontScale()));
  return (
    <ListRow
      divider={divider}
      leading={
        <View style={styles.check}>
          <Icon name={done ? "checkc" : "circle"} size={24} color={done ? c.ok : c.faint} />
        </View>
      }
      title={<TaskTitle title={i.title} variant="title" />}
      sub={
        <View style={styles.subLine}>
          <View style={styles.person}>
            {i.assignees.length > 1 ? (
              <View style={{ marginTop: axis.face }}>
                <AssigneeFace issue={i} size={20} live={live} ring={c.bg} />
              </View>
            ) : i.assignees[0] ? (
              <View style={{ marginTop: axis.face }}>
                <Face who={i.assignees[0]} size={16} live={live} mode={running ? "run" : "idle"} />
              </View>
            ) : null}
            <Text variant="subhead" tone="muted" style={[styles.shrink, { paddingTop: axis.words }]}>
              {who}
              {!state && due ? ` · ${due}` : ""}
            </Text>
          </View>
          {project && i.project ? <ProjectName project={i.project} /> : null}
          {state && words ? <StateWords issue={i} state={state} words={words} /> : null}
        </View>
      }
      accessibilityLabel={[i.title, who, project ? i.project?.name : null, words ?? due].filter(Boolean).join(", ")}
      onPress={() => router.push(`/issues/${i.number}`)}
    />
  );
});

type UnreadCounts = { unread: number; mentions: number };

/** Quadro: the stages side by side, as before, under the title and the views. */
function Board({
  right,
  views,
  mayNew,
  project,
}: {
  right: ReactNode;
  views: ReactNode;
  mayNew: boolean;
  project: string;
}) {
  const { t } = useTranslation();
  const c = useColors();
  const orgId = useOrgId();
  const barTop = useClearBarTop();
  const { width, form } = usePane();
  const issues = useIssues(orgId, "", project);
  const columns = useIssueColumns(orgId);
  const unreadTasks = useUnreadTasks(orgId).data;
  const unreadMap = useMemo(() => {
    const map = new Map<string, UnreadCounts>();
    for (const u of unreadTasks ?? []) map.set(u.issueId, { unread: u.unread, mentions: u.mentions });
    return map;
  }, [unreadTasks]);
  const pull = usePullRefresh(issues.refetch);
  const pager = useRef<ScrollViewInstance>(null);
  const [tab, setTab] = useState(0);
  // A tab tapped: where the pager is going, so the columns it passes on the way don't light up.
  const going = useRef<number | null>(null);
  const board = useMemo(() => issueBoard(issues.data ?? [], columns.data ?? []), [issues.data, columns.data]);
  // A phone shows one stage and the next one's edge. A big screen shows as many as fit, all of them when they do.
  const fit = form === "phone" ? 1 : columnsIn(width - SCREEN_X * 2, COLUMN_MIN, COLUMN_GAP);
  const columnWidth =
    fit > 1
      ? Math.floor((width - SCREEN_X * 2 - (fit < board.length ? PEEK : 0) - COLUMN_GAP * (fit - 1)) / fit)
      : width - PEEK - SCREEN_X;
  const step = columnWidth + COLUMN_GAP;
  const columnAt = (x: number) => Math.max(0, Math.min(board.length - 1, Math.round(x / step)));
  const onPagerScroll = (x: number) => {
    const at = columnAt(x);
    if (going.current === null) setTab(at);
    else if (at === going.current && Math.abs(x - at * step) < 1) going.current = null;
  };
  const go = (index: number) => {
    going.current = index === tab ? null : index;
    setTab(index);
    pager.current?.scrollTo({ x: index * step, animated: true });
  };
  return (
    <View style={[styles.screen, { backgroundColor: c.bg, paddingTop: barTop }]}>
      <PushedHeader solid={false} {...(right ? { right } : {})} />
      <Text variant="display" accessibilityRole="header" numberOfLines={1} style={styles.title}>
        {t("mobile.issues.title")}
      </Text>
      {views}
      <Filters
        items={board.map((b) => ({
          key: b.stage,
          label: t(`mobile.issues.section.${b.stage}`),
          count: b.count,
        }))}
        value={board[tab]?.stage ?? ""}
        onChange={(k) => go(board.findIndex((b) => b.stage === k))}
      />
      <FocusLive>
        <ScrollView
          ref={pager}
          horizontal
          showsHorizontalScrollIndicator={false}
          snapToInterval={step}
          decelerationRate="fast"
          disableIntervalMomentum
          contentContainerStyle={styles.pager}
          scrollEventThrottle={32}
          onScrollBeginDrag={() => {
            going.current = null;
          }}
          onScroll={(e) => onPagerScroll(e.nativeEvent.contentOffset.x)}
        >
          {board.map((b) => (
            <Column
              key={b.stage}
              column={b}
              width={columnWidth}
              pull={pull}
              mayNew={mayNew}
              project={project}
              unreadMap={unreadMap}
            />
          ))}
        </ScrollView>
      </FocusLive>
    </View>
  );
}

type ColumnItem =
  | { kind: "header"; key: string; column: IssueColumn; count: number }
  | { kind: "card"; key: string; issue: Issue; live: boolean };

const columnItemKey = (item: ColumnItem) => item.key;

function Column({
  column: b,
  width,
  pull,
  mayNew,
  project,
  unreadMap,
}: {
  column: BoardColumn;
  width: number;
  pull: ReturnType<typeof usePullRefresh>;
  mayNew: boolean;
  project: string;
  unreadMap: ReadonlyMap<string, UnreadCounts>;
}) {
  const { t } = useTranslation();
  const c = useColors();
  const insets = useSafeAreaInsets();
  const columnLabel = useColumnLabel();
  // A task that moves to another stage while the person watches leaves this column and fades into its new one;
  // the rest slide into place. The cards there when the board loads don't each fade.
  const moves = useOpenMotion();
  const fade = useMemo(() => ({ entering: moves.in, exiting: moves.out }), [moves.in, moves.out]);
  const layout = moves.slide;
  const newIn = useCallback(
    (column: string) => () =>
      router.push({
        pathname: "/issues/new",
        params: { column, ...(project && project !== NO_PROJECT ? { project } : {}) },
      }),
    [project],
  );
  const items = useMemo<ColumnItem[]>(() => {
    const out: ColumnItem[] = [];
    let card = 0;
    for (const g of b.groups) {
      if (b.showColumns && g.column) {
        out.push({ kind: "header", key: `h:${g.key}`, column: g.column, count: g.items.length });
      }
      for (const i of g.items) {
        card += 1;
        out.push({ kind: "card", key: i.id, issue: i, live: card <= LIVE_CARDS });
      }
    }
    return out;
  }, [b.groups, b.showColumns]);
  const showProject = project === "";
  const renderItem = useCallback(
    ({ item }: { item: ColumnItem }) => {
      if (item.kind === "header") {
        const g = item;
        return (
          <ColumnHeader
            label={columnLabel(g.column)}
            count={g.count}
            {...(mayNew && g.column.stage === "todo" ? { onNew: newIn(g.column.id) } : {})}
          />
        );
      }
      const counts = unreadMap.get(item.issue.id);
      return (
        <Animated.View {...fade} layout={layout}>
          <BoardCard
            issue={item.issue}
            live={item.live}
            project={showProject}
            mentions={counts?.mentions ?? 0}
            unread={counts?.unread ?? 0}
          />
        </Animated.View>
      );
    },
    [columnLabel, mayNew, newIn, unreadMap, fade, layout, showProject],
  );
  return (
    <LayoutAnimationConfig skipEntering>
      <FlatList
        data={items}
        keyExtractor={columnItemKey}
        renderItem={renderItem}
        style={[styles.column, { width, backgroundColor: c.sunken }]}
        contentContainerStyle={[styles.columnBody, { paddingBottom: insets.bottom + 24 }]}
        showsVerticalScrollIndicator={false}
        initialNumToRender={8}
        maxToRenderPerBatch={8}
        windowSize={5}
        removeClippedSubviews={Platform.OS === "android"}
        refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} />}
        ListEmptyComponent={
          <Animated.View {...fade}>
            <Text variant="subhead" tone="faint" style={styles.none}>
              {t("mobile.issues.columnEmpty")}
            </Text>
          </Animated.View>
        }
      />
    </LayoutAnimationConfig>
  );
}

/**
 * Equipe (owners and admins): a lane per person and agent from the team agenda, what each is doing now and the next
 * ones in their queue, in the order the server sends (the queue's), with who has something late or blocked first.
 * Minhas (everyone else, who can't read the agenda): their own lane from their tasks, in the same look. Hoje or Semana
 * pick the range; the agenda is read once for the week and cut here, so switching is instant.
 */
function TeamView({ right, views, admin }: { right: ReactNode; views: ReactNode; admin: boolean }) {
  return admin ? (
    <AdminTeamView right={right} views={views} admin={admin} />
  ) : (
    <MemberTeamView right={right} views={views} />
  );
}

function AdminTeamView({ right, views, admin }: { right: ReactNode; views: ReactNode; admin: boolean }) {
  const orgId = useOrgId();
  const today = localDay(new Date());
  const [range, setRange] = useState<LaneRange>("week");
  const [who, setWho] = useState<LaneWho>("all");
  // Only owners and admins ask for the agenda (the server refuses anyone else), and admins skip subscribing to useIssues here.
  const agenda = useTeamAgenda(orgId, today, WEEK_DAYS, admin);
  const tasks = useMemo(() => agendaTasks(agenda.data), [agenda.data]);
  const inReview = useMemo(() => agendaInReviewTasks(agenda.data, who), [agenda.data, who]);
  return (
    <TeamViewBody
      right={right}
      views={views}
      admin
      today={today}
      range={range}
      onRange={setRange}
      who={who}
      onWho={setWho}
      source={agenda}
      tasks={tasks}
      inReview={inReview}
    />
  );
}

function MemberTeamView({ right, views }: { right: ReactNode; views: ReactNode }) {
  const orgId = useOrgId();
  const meId = useMeId();
  const today = localDay(new Date());
  const [range, setRange] = useState<LaneRange>("week");
  const issues = useIssues(orgId);
  const tasks = useMemo(() => myLaneTasks(issues.data, meId), [issues.data, meId]);
  const inReview = useMemo(() => myReviewTasks(issues.data, meId), [issues.data, meId]);
  return (
    <TeamViewBody
      right={right}
      views={views}
      admin={false}
      today={today}
      range={range}
      onRange={setRange}
      who="all"
      source={issues}
      tasks={tasks}
      inReview={inReview}
    />
  );
}

function TeamViewBody({
  right,
  views,
  admin,
  today,
  range,
  onRange,
  who,
  onWho,
  source,
  tasks,
  inReview,
}: {
  right: ReactNode;
  views: ReactNode;
  admin: boolean;
  today: string;
  range: LaneRange;
  onRange: (range: LaneRange) => void;
  who: LaneWho;
  onWho?: (who: LaneWho) => void;
  source: { data: unknown; isLoading: boolean; isError: boolean; refetch: () => Promise<unknown> };
  tasks: LaneTask[];
  inReview: ReturnType<typeof agendaInReviewTasks>;
}) {
  const { t } = useTranslation();
  const dir = useDirectory();
  const pull = usePullRefresh(source.refetch);
  const lanes = useMemo(
    () => teamLanes(tasks, { today, range, who: admin ? who : "all", name: (a) => dir.nameOf(a) ?? "" }),
    [tasks, today, range, who, admin, dir],
  );
  const open = useCallback((task: LaneTask) => router.push(`/issues/${task.number}`), []);
  return (
    <PushedLargeTitle
      title={t("mobile.issues.title")}
      {...(right ? { right } : {})}
      refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} />}
    >
      {views}
      <LaneFilters range={range} onRange={onRange} {...(admin && onWho ? { who, onWho } : {})} />
      {source.isLoading || (!source.data && !source.isError) ? (
        <SkeletonList rows={4} />
      ) : source.isError && !source.data ? (
        <View style={styles.center}>
          <Text tone="muted" style={styles.centerText}>
            {t("mobile.issues.loadFailed")}
          </Text>
          <View>
            <Button
              variant="secondary"
              size="sm"
              label={t("mobile.common.retry")}
              onPress={() => void source.refetch()}
            />
          </View>
        </View>
      ) : (
        <TeamLanes lanes={lanes} inReview={inReview} today={today} range={range} mine={!admin} onOpen={open} />
      )}
    </PushedLargeTitle>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  title: { paddingHorizontal: SCREEN_X, paddingTop: 4 },
  center: { alignItems: "center", gap: 12, paddingVertical: 48, paddingHorizontal: 24 },
  centerText: { textAlign: "center" },
  search: { paddingHorizontal: SCREEN_X, paddingBottom: 8 },
  views: { paddingHorizontal: SCREEN_X, paddingTop: 8, paddingBottom: 8, gap: 8 },
  project: { flexDirection: "row" },
  check: { width: CHECK_BOX, height: CHECK_BOX, alignItems: "center", justifyContent: "center" },
  // Who has it with the date, then the state, wrapping between them, never the face alone on a line.
  subLine: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 8, rowGap: 2, minWidth: 0 },
  person: { flexDirection: "row", alignItems: "flex-start", gap: 4, flexShrink: 1 },
  shrink: { flexShrink: 1, minWidth: 0 },
  // Edge to edge: the columns slide under the screen's sides, the first one on the title's line.
  pager: { paddingLeft: SCREEN_X, paddingRight: PEEK - COLUMN_GAP, paddingTop: 8, gap: COLUMN_GAP },
  column: { borderTopLeftRadius: 20, borderTopRightRadius: 20 },
  columnBody: { padding: 10, gap: 10 },
  none: { padding: 16, textAlign: "center" },
});
