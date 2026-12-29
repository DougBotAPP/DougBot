import { useDecideDougCentral, useDougCentralActivity } from "@dougbot/client";
import type { DougCentralDecision, DougCentralTask, DougCentralWorkspace } from "@dougbot/client/lib/doug-central";
import {
  approveNeedsConfirm,
  type CentralFollowUpGroup,
  type DougCentralCounts,
  decisionPlace,
} from "@dougbot/client/lib/doug-central-view";
import type { Href } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { scheduleOnRN } from "react-native-worklets";
import { dateTimeFormat } from "@/lib/intl-cache";
import { openLink } from "@/lib/open-link";
import {
  Button,
  Filters,
  haptics,
  Icon,
  IconButton,
  type IconName,
  PressScale,
  SkeletonList,
  Text,
  useTheme,
  useToast,
} from "@/ui";
import { GlassCard } from "@/ui/GlassCard";
import { glassLook } from "@/ui/glass-look";
import { router } from "@/ui/navigation";
import { useErrorToast } from "../shared/hooks";
import { DougFace, DougId } from "./DougMark";
import { FollowUps } from "./FollowUps";
import type { CentralLayout } from "./layout";
import {
  delegableKeys,
  dougHex,
  heroIndex as heroAt,
  placeTarget,
  stepDecision,
  stillSelected,
  swipeStep,
  taskHref,
  toggled,
} from "./logic";
import { type DecideKind, DecideSheet, DelegateSheet, Notice } from "./Sheets";
import { dougName, dueText } from "./words";

export type TriageTab = "decisions" | "inProgress" | "done";

/** Each kind of decision's mark on the decision in front. */
const KIND_ICON: Record<DougCentralDecision["kind"], IconName> = {
  approval: "shield",
  proposal: "sliders",
  portal: "store",
};

/** Opens a place of the app (another workspace's, through `/link`) or the Portal's page on the web. */
function go(target: { href: string } | { web: string }) {
  if ("web" in target) openLink(target.web);
  else router.push(target.href as Href);
}

/**
 * The triage (docs/adr/doug-0212-doug-central.md §3, addendum of the phone): what waits on the person across every
 * workspace in one order. The first decision large with its actions a thumb's height (Aprovar, Pedir ajuste, Delegar),
 * a swipe left or right for the next or the one before, the rest in a queue under it, a press bringing one up. The
 * round ✓✓ selects several to hand to their Dougs at once, each workspace's Doug getting only its own. "Agora" and
 * "Feitas" are each workspace's task manager, every task in its Doug's color.
 */
export function Triage({
  followUps,
  decisions,
  workspaces,
  counts,
  tab,
  onTab,
  layout,
  onTalk,
}: {
  followUps: CentralFollowUpGroup[];
  decisions: DougCentralDecision[];
  workspaces: DougCentralWorkspace[];
  counts: DougCentralCounts;
  tab: TriageTab;
  onTab: (tab: TriageTab) => void;
  layout: CentralLayout;
  onTalk: (orgId: string) => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const failed = useErrorToast();
  const decide = useDecideDougCentral();
  const [heroKey, setHeroKey] = useState<string | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [decideSheet, setDecideSheet] = useState<{ kind: DecideKind; decision: DougCentralDecision } | null>(null);
  const [delegating, setDelegating] = useState<DougCentralDecision[] | null>(null);
  const index = heroAt(decisions, heroKey);
  const hero = decisions[index] ?? null;
  const queue = decisions.filter((d) => d !== hero);
  const byOrg = useMemo(() => new Map(workspaces.map((w) => [w.orgId, w])), [workspaces]);

  // A decided or delegated decision leaves the list: the selection keeps only what is still there.
  useEffect(() => {
    setSelected((s) => {
      const still = stillSelected(s, decisions);
      return still.size === s.size ? s : still;
    });
  }, [decisions]);

  // The press on Aprovar is the yes for a plain decision; a sensitive one, or one with a draft, asks once more.
  const act = (kind: DecideKind | "delegate", d: DougCentralDecision) => {
    if (kind === "delegate") setDelegating([d]);
    else if (kind === "approve" && !approveNeedsConfirm(d)) {
      haptics.light();
      decide.mutate(
        { orgId: d.orgId, kind: d.kind, targetId: d.targetId, decision: "approve" },
        {
          onSuccess: () => {
            haptics.success();
            toast({ title: t("dougCentral.triage.done.approve") });
          },
          onError: failed,
        },
      );
    } else setDecideSheet({ kind, decision: d });
  };
  const step = (by: number) => {
    const next = stepDecision(decisions, index, by);
    if (next && next.key !== hero?.key) {
      haptics.selection();
      setHeroKey(next.key);
    }
  };
  const chosen = decisions.filter((d) => selected.has(d.key));
  const delegable = chosen.filter((d) => d.actions.includes("delegate"));
  const stopSelecting = () => {
    setSelecting(false);
    setSelected(new Set());
  };

  return (
    <View style={styles.triage} accessibilityLabel={t("dougCentral.triage.label")}>
      <View style={styles.tabsRow}>
        <View style={styles.tabs}>
          <Filters
            items={[
              { key: "decisions", label: t("dougCentral.triage.tabs.decisions"), count: counts.decisions },
              { key: "inProgress", label: t("dougCentral.triage.tabs.inProgress"), count: counts.inProgress },
              { key: "done", label: t("dougCentral.triage.tabs.done"), count: counts.done },
            ]}
            value={tab}
            onChange={(key) => {
              if (key !== "decisions") stopSelecting();
              onTab(key as TriageTab);
            }}
          />
        </View>
        {tab === "decisions" && delegableKeys(decisions).length > 0 ? (
          <SelectToggle on={selecting} onPress={() => (selecting ? stopSelecting() : setSelecting(true))} />
        ) : null}
      </View>

      {counts.unavailable > 0 ? (
        <Notice icon="info" tone="amber" text={t("dougCentral.triage.unavailable", { count: counts.unavailable })} />
      ) : null}

      {tab !== "decisions" ? (
        <ActivityList tab={tab} workspaces={workspaces} />
      ) : decisions.length === 0 ? (
        followUps.length ? null : (
          <CaughtUp working={counts.inProgress} onTab={onTab} />
        )
      ) : selecting ? (
        <View style={styles.list}>
          {decisions.map((d) => (
            <QueueRow
              key={d.key}
              d={d}
              w={byOrg.get(d.orgId)}
              checked={selected.has(d.key)}
              disabled={!d.actions.includes("delegate")}
              onPress={() => {
                haptics.selection();
                setSelected((s) => toggled(s, d.key));
              }}
            />
          ))}
          <BatchBar
            count={chosen.length}
            allChosen={delegable.length > 0 && delegable.length === delegableKeys(decisions).length}
            onAll={() => setSelected(new Set(delegableKeys(decisions)))}
            onDelegate={() => delegable.length > 0 && setDelegating(delegable)}
            disabled={delegable.length === 0}
          />
        </View>
      ) : hero ? (
        <View style={styles.list}>
          <HeroDecision
            d={hero}
            w={byOrg.get(hero.orgId)}
            index={index}
            total={decisions.length}
            layout={layout}
            onAct={act}
            onTalk={onTalk}
            onStep={step}
          />
          {queue.length > 0 ? (
            <>
              <Text variant="eyebrow" tone="muted" style={styles.queueLabel}>
                {t("dougCentral.triage.queue")}
              </Text>
              {queue.map((d) => (
                <QueueRow
                  key={d.key}
                  d={d}
                  w={byOrg.get(d.orgId)}
                  onPress={() => {
                    haptics.selection();
                    setHeroKey(d.key);
                  }}
                />
              ))}
            </>
          ) : null}
        </View>
      ) : null}

      {tab === "decisions" && (!selecting || !decisions.length) && followUps.length > 0 ? (
        <FollowUps groups={followUps} />
      ) : null}
      <DecideSheet sheet={decideSheet} workspaces={workspaces} onClose={() => setDecideSheet(null)} />
      <DelegateSheet
        decisions={delegating}
        workspaces={workspaces}
        onClose={() => setDelegating(null)}
        onDone={stopSelecting}
      />
    </View>
  );
}

/** The round ✓✓ beside the tabs: select several decisions to delegate at once. */
function SelectToggle({ on, onPress }: { on: boolean; onPress: () => void }) {
  const { t } = useTranslation();
  const { colors, scheme } = useTheme();
  const look = glassLook(scheme, on ? "green" : "plate");
  return (
    <PressScale
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ selected: on }}
      accessibilityLabel={on ? t("dougCentral.triage.cancelSelect") : t("dougCentral.triage.select")}
      hitSlop={6}
      style={[styles.select, { backgroundColor: look.solid, borderColor: colors.line }]}
      contentStyle={styles.selectIn}
    >
      <Icon name={on ? "x" : "checks"} size={18} color={on ? colors.greenInk : colors.ink2} />
    </PressScale>
  );
}

function DueBadge({ dueAt }: { dueAt: string | null }) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const due = dueText(t, i18n.language, dueAt);
  if (!due) return null;
  const color = due.urgency === "overdue" ? colors.danger : due.urgency === "soon" ? colors.amber : colors.muted;
  return (
    <View style={styles.due}>
      <Icon name="clock" size={13} color={color} />
      <Text variant="caption" style={{ color }} numberOfLines={1}>
        {due.text}
      </Text>
    </View>
  );
}

/**
 * The decision in front: its Doug and workspace, what it is and from whom, its words (marked when written by someone
 * outside the team), sensitive or with a draft to read, where it lives, and its actions. Swiped sideways it gives way
 * to the next (left) or the one before (right). On a tablet its picture sits beside its words.
 */
function HeroDecision({
  d,
  w,
  index,
  total,
  layout,
  onAct,
  onTalk,
  onStep,
}: {
  d: DougCentralDecision;
  w: DougCentralWorkspace | undefined;
  index: number;
  total: number;
  layout: CentralLayout;
  onAct: (kind: DecideKind | "delegate", d: DougCentralDecision) => void;
  onTalk: (orgId: string) => void;
  onStep: (step: number) => void;
}) {
  const { t } = useTranslation();
  const { colors, scheme } = useTheme();
  const card = glassLook(scheme, "card").solid;
  const can = (a: DougCentralDecision["actions"][number]) => d.actions.includes(a);
  const sensitive = d.risk === "high";
  const name = dougName(w, t("dougCentral.dougFallback"));
  const split = layout.hero === "split";
  // The swipe's answer runs on the JavaScript thread with the latest list, whatever render made the gesture.
  const onSwipe = useRef((_dx: number, _vx: number) => {});
  onSwipe.current = (dx, vx) => {
    const by = swipeStep(dx, vx, layout.contentWidth);
    if (by !== 0 && total > 1) onStep(by);
  };
  const swipe = useMemo(() => {
    const swiped = (dx: number, vx: number) => onSwipe.current(dx, vx);
    return Gesture.Pan()
      .activeOffsetX([-14, 14])
      .failOffsetY([-12, 12])
      .onEnd((e, success) => {
        if (!success) return;
        scheduleOnRN(swiped, e.translationX, e.velocityX);
      });
  }, []);
  const preview = (
    <View style={[styles.art, split ? styles.artSplit : null, { backgroundColor: `${dougHex(w?.color)}1F` }]}>
      <View style={[styles.kind, { backgroundColor: card }]}>
        <Icon name={KIND_ICON[d.kind]} size={18} color={colors.ink2} />
      </View>
      <DougFace color={w?.color} size={split ? 64 : 44} />
      {d.client ? (
        <Text variant="caption" tone="muted" numberOfLines={1} style={styles.client}>
          {d.client}
        </Text>
      ) : null}
    </View>
  );
  const words = (
    <View style={styles.heroBody}>
      <View style={styles.heroTop}>
        <PressScale
          onPress={() => onTalk(d.orgId)}
          accessibilityRole="button"
          accessibilityLabel={t("dougCentral.roster.talk", { workspace: w?.name ?? "" })}
          style={styles.by}
          contentStyle={styles.byIn}
        >
          <DougId color={w?.color} name={name} workspace={w?.name ?? ""} size={22} />
          <Icon name="chev" size={14} color={colors.faint} />
        </PressScale>
        <DueBadge dueAt={d.dueAt} />
      </View>
      <Text variant="caption" tone="muted" numberOfLines={1}>
        {t(`dougCentral.triage.kinds.${d.kind}`)}
        {d.agent ? ` · ${t("dougCentral.triage.from", { agent: d.agent.name })}` : ""}
      </Text>
      <Text variant="title2" numberOfLines={4} accessibilityRole="header">
        {d.title}
      </Text>
      {d.detail ? (
        <View style={[styles.detail, { borderLeftColor: d.outside ? colors.amber : colors.line }]}>
          {d.outside ? (
            <Text variant="caption" style={{ color: colors.amber }}>
              {t("dougCentral.triage.outside")}
            </Text>
          ) : null}
          <Text variant="footnote" tone="ink2" numberOfLines={5}>
            {d.detail}
          </Text>
        </View>
      ) : null}
      {sensitive || d.review ? (
        <View style={styles.flags}>
          {sensitive ? <Notice icon="shield" tone="danger" text={t("dougCentral.triage.sensitive")} /> : null}
          {d.review ? <Notice icon="eye" text={t("dougCentral.triage.review")} /> : null}
        </View>
      ) : null}
      <PressScale
        onPress={() => go(placeTarget(decisionPlace(d)))}
        accessibilityRole="link"
        style={styles.place}
        contentStyle={styles.placeIn}
      >
        <Text variant="footnote" style={{ color: colors.greenText }}>
          {t(`dougCentral.triage.openPlace.${d.open.place}`)}
        </Text>
        <Icon name="out" size={13} color={colors.greenText} />
      </PressScale>
      <View style={styles.actions}>
        {can("approve") ? (
          <View style={styles.action}>
            <Button
              variant="primary"
              wide
              label={t("dougCentral.triage.approve")}
              hint={approveNeedsConfirm(d) ? t("dougCentral.confirm.approveTitle") : undefined}
              onPress={() => onAct("approve", d)}
            />
          </View>
        ) : null}
        {can("adjust") ? (
          <View style={styles.action}>
            <Button
              variant="secondary"
              wide
              label={t("dougCentral.triage.adjust")}
              onPress={() => onAct("adjust", d)}
            />
          </View>
        ) : null}
        {can("delegate") ? (
          <View style={styles.action}>
            <Button
              variant="secondary"
              wide
              label={t("dougCentral.triage.delegate")}
              onPress={() => onAct("delegate", d)}
            />
          </View>
        ) : null}
      </View>
      <View style={styles.foot}>
        {can("refuse") ? (
          <Button variant="text" size="sm" label={t("dougCentral.triage.refuse")} onPress={() => onAct("refuse", d)} />
        ) : (
          <View />
        )}
        {total > 1 ? (
          <View style={styles.steps}>
            <IconButton small icon="left" label={t("dougCentral.triage.previous")} onPress={() => onStep(-1)} />
            <Text variant="caption" tone="muted">
              {index + 1}/{total}
            </Text>
            <IconButton small icon="right" label={t("dougCentral.triage.next")} onPress={() => onStep(1)} />
          </View>
        ) : null}
      </View>
    </View>
  );
  return (
    <GestureDetector gesture={swipe}>
      <View accessibilityHint={total > 1 ? t("dougCentral.triage.keys") : undefined}>
        <GlassCard radius={22} style={[styles.hero, split ? styles.heroSplit : null]}>
          {preview}
          {words}
        </GlassCard>
      </View>
    </GestureDetector>
  );
}

function QueueRow({
  d,
  w,
  checked,
  disabled = false,
  onPress,
}: {
  d: DougCentralDecision;
  w: DougCentralWorkspace | undefined;
  checked?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const selecting = checked !== undefined;
  return (
    <PressScale
      onPress={onPress}
      disabled={disabled}
      accessibilityRole={selecting ? "checkbox" : "button"}
      accessibilityState={selecting ? { checked, disabled } : undefined}
      accessibilityLabel={`${d.title}, ${w?.name ?? ""}, ${t(`dougCentral.triage.kinds.${d.kind}`)}`}
    >
      <GlassCard radius={16} style={[styles.row, disabled ? styles.off : null]}>
        {selecting ? (
          <Icon name={checked ? "checkc" : "circle"} size={22} color={checked ? colors.greenText : colors.faint} />
        ) : (
          <DougFace color={w?.color} size={24} />
        )}
        <View style={styles.rowText}>
          <Text variant="callout" numberOfLines={2} style={styles.strong}>
            {d.title}
          </Text>
          <Text variant="caption" tone="muted" numberOfLines={1}>
            {`${w?.name ?? ""} · ${t(`dougCentral.triage.kinds.${d.kind}`)}`}
          </Text>
        </View>
        <View style={styles.rowEnd}>
          <DueBadge dueAt={d.dueAt} />
          {!selecting ? <Icon name="chev" size={14} color={colors.faint} /> : null}
        </View>
      </GlassCard>
    </PressScale>
  );
}

/** Selecting: how many, all at once, and Delegar aos Dougs. */
function BatchBar({
  count,
  allChosen,
  onAll,
  onDelegate,
  disabled,
}: {
  count: number;
  allChosen: boolean;
  onAll: () => void;
  onDelegate: () => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  return (
    <GlassCard radius={18} style={styles.batch}>
      <Text variant="callout" style={styles.batchCount} accessibilityLiveRegion="polite">
        {t("dougCentral.triage.selected", { count })}
      </Text>
      {!allChosen ? (
        <Button variant="text" size="sm" label={t("dougCentral.triage.selectAll")} onPress={onAll} />
      ) : null}
      <Button
        variant="primary"
        size="sm"
        disabled={disabled}
        label={t("dougCentral.triage.delegateSelected")}
        onPress={onDelegate}
      />
    </GlassCard>
  );
}

/** "Você está em dia.": the calm end of the triage, with the way to what the Dougs are doing. */
function CaughtUp({ working, onTab }: { working: number; onTab: (tab: TriageTab) => void }) {
  const { t } = useTranslation();
  return (
    <View style={styles.empty}>
      <DougFace color="green" size={48} />
      <Text variant="title2" style={styles.center}>
        {t("dougCentral.triage.empty.title")}
      </Text>
      <Text variant="footnote" tone="muted" style={styles.center}>
        {t("dougCentral.triage.empty.body")}
      </Text>
      <View style={styles.emptyActs}>
        {working > 0 ? (
          <Button
            variant="secondary"
            label={t("dougCentral.triage.empty.follow", { count: working })}
            onPress={() => onTab("inProgress")}
          />
        ) : null}
        <Button variant="text" label={t("dougCentral.triage.empty.history")} onPress={() => onTab("done")} />
      </View>
    </View>
  );
}

/**
 * "Agora" and "Feitas": each workspace's task manager as the person sees it (ADR 0128), every task with its Doug's
 * color and workspace, opening its conversation there. What they may not see is a count, never what.
 */
function ActivityList({ tab, workspaces }: { tab: "inProgress" | "done"; workspaces: DougCentralWorkspace[] }) {
  const { t, i18n } = useTranslation();
  const { colors, scheme } = useTheme();
  const card = glassLook(scheme, "card").solid;
  const activity = useDougCentralActivity(true);
  if (activity.isPending) return <SkeletonList rows={3} />;
  const byOrg = new Map(workspaces.map((w) => [w.orgId, w]));
  const all = activity.data?.workspaces ?? [];
  const rows = all
    .flatMap((a) => (tab === "inProgress" ? a.inProgress : a.done).map((task) => ({ task, w: byOrg.get(a.orgId) })))
    .sort((a, b) => Date.parse(b.task.at) - Date.parse(a.task.at));
  const hidden = tab === "inProgress" ? all.filter((a) => a.hidden > 0) : [];
  if (rows.length === 0 && hidden.length === 0)
    return (
      <Text variant="footnote" tone="muted" style={styles.activityEmpty}>
        {tab === "inProgress"
          ? t("dougCentral.triage.activity.emptyInProgress")
          : t("dougCentral.triage.activity.emptyDone")}
      </Text>
    );
  const time = dateTimeFormat(i18n.language, { hour: "numeric", minute: "2-digit" });
  const label = (task: DougCentralTask) =>
    task.label?.trim() || task.routine || t("dougCentral.triage.activity.unnamed");
  return (
    <View style={styles.list}>
      {rows.map(({ task, w }) => (
        <PressScale
          key={`${task.orgId}:${task.runId}`}
          onPress={() => router.push(taskHref(task) as Href)}
          accessibilityRole="button"
          accessibilityLabel={`${label(task)}, ${w?.name ?? ""}`}
        >
          <GlassCard radius={16} style={styles.row}>
            <DougFace color={w?.color} size={24} live={tab === "inProgress"} ring={card} />
            <View style={styles.rowText}>
              <Text variant="callout" numberOfLines={2} style={styles.strong}>
                {label(task)}
              </Text>
              <Text variant="caption" tone="muted" numberOfLines={1}>
                {[
                  w?.name ?? "",
                  task.agent?.name,
                  task.routine ? t("dougCentral.triage.activity.routine") : null,
                  task.background ? t("dougCentral.triage.activity.background") : null,
                  task.betweenAgents ? t("dougCentral.triage.activity.betweenAgents") : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            </View>
            <View style={styles.rowEnd}>
              <Text variant="caption" tone="muted">
                {time.format(new Date(task.at))}
              </Text>
              <Icon name="chev" size={14} color={colors.faint} />
            </View>
          </GlassCard>
        </PressScale>
      ))}
      {hidden.map((a) => (
        <Text key={a.orgId} variant="caption" tone="muted">
          {`${byOrg.get(a.orgId)?.name ?? ""} · ${t("dougCentral.triage.activity.hidden", { count: a.hidden })}`}
        </Text>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  triage: { gap: 12 },
  tabsRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  tabs: { flex: 1, minWidth: 0 },
  select: { width: 36, height: 36, borderRadius: 18, borderWidth: StyleSheet.hairlineWidth },
  selectIn: { alignItems: "center", justifyContent: "center" },
  list: { gap: 8 },
  queueLabel: { marginTop: 8 },
  hero: { overflow: "hidden" },
  heroSplit: { flexDirection: "row" },
  art: { alignItems: "center", justifyContent: "center", gap: 8, paddingVertical: 18 },
  artSplit: { width: "38%", paddingVertical: 24 },
  kind: {
    position: "absolute",
    top: 12,
    left: 12,
    width: 32,
    height: 32,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  client: { paddingHorizontal: 12, textAlign: "center" },
  heroBody: { flex: 1, padding: 16, gap: 8 },
  heroTop: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  by: { flexShrink: 1, minHeight: 32 },
  byIn: { flexDirection: "row", alignItems: "center", gap: 6 },
  due: { flexDirection: "row", alignItems: "center", gap: 4 },
  detail: { borderLeftWidth: 3, paddingLeft: 10, gap: 2 },
  flags: { gap: 6 },
  place: { alignSelf: "flex-start", minHeight: 32 },
  placeIn: { flexDirection: "row", alignItems: "center", gap: 4 },
  // The decision's actions: each a finger's 44 at least, side by side, wrapping on a narrow phone.
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4, minHeight: 44 },
  action: { flexGrow: 1, flexBasis: 96 },
  foot: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  steps: { flexDirection: "row", alignItems: "center", gap: 4 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 12,
    paddingHorizontal: 14,
    minHeight: 60,
  },
  rowText: { flex: 1, minWidth: 0, gap: 2 },
  rowEnd: { alignItems: "flex-end", gap: 4 },
  strong: { fontWeight: "600" },
  off: { opacity: 0.45 },
  batch: { flexDirection: "row", alignItems: "center", gap: 8, padding: 12, flexWrap: "wrap" },
  batchCount: { flex: 1, minWidth: 96 },
  empty: { alignItems: "center", gap: 10, paddingVertical: 28, paddingHorizontal: 16 },
  emptyActs: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 8, marginTop: 4 },
  center: { textAlign: "center" },
  activityEmpty: { paddingVertical: 20, textAlign: "center" },
});
