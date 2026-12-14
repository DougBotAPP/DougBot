import {
  keys,
  type Message,
  type MessageConsultation,
  type RunConsultation,
  useConsultationConversation,
  useConsultations,
} from "@dougbot/client";
import { handoffAsk } from "@dougbot/client/lib/agent-work";
import {
  asExchanges,
  buildConsultationTree,
  type ConsultationTreeNode,
  type ConsultLineState,
  type ConsultPairItem,
  consultLineKey,
  consultLineState,
  consultPair,
  firstOfRun,
  formatDurationMs,
  formatTokenCount,
  groupsByRun,
  openableConsultation,
  pairItemOf,
  type RelayedAnswer,
  subtreeConsultations,
} from "@dougbot/client/lib/consult-group";
import { consultSubject, consultTimeText, previewOf, withoutRelayLine } from "@dougbot/client/lib/consultations";
import { joinNames, namesText } from "@dougbot/client/lib/format";
import type { agentGrammar } from "@dougbot/client/lib/grammar";
import { useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useContext, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import { Icon, Text } from "@/ui";
import { router } from "@/ui/navigation";
import { consultationHref } from "../links/logic";
import { AgentFace } from "../shared/Face";
import { useColors, useDirectory, useOrgId } from "../shared/hooks";
import { usePresenceOf } from "../status/hooks";
import { askForConsult } from "./ask-store";
import { useWaitingAsks } from "./asks";
import { rowBodyInset } from "./logic";
import { useCardTop, useRowLook } from "./look";
import { withOpacity } from "./turn";
import { WaitMark } from "./WaitMark";
import { JumpToMessageContext } from "./WorkLine";

/** A question's state in words, on the conversation's screen ("A Iris espera uma aprovação"). */
export const consultLineLabel = (
  t: TFunction,
  state: ConsultLineState,
  c: Pick<RunConsultation, "waiting" | "kind">,
  to: ReturnType<typeof agentGrammar>,
) => t(consultLineKey(state, c), { name: to.name, context: to.context });

/** A clock for the open questions' times; still once none is out. */
function useTick(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

const NO_ITEMS: ConsultPairItem[] = [];
const NO_CONSULTED: MessageConsultation[] = [];

const NO_REACHED: ReadonlySet<string> = new Set();

/**
 * The questions a pair row stands for: those of run `runId` on the run's first message here (`messageId`; null: its
 * live turn, which shows them until the run posts), with the rest of their exchange when `runId` asked first
 * (`asExchanges`), and those a reply's `meta.consulted` names that the list doesn't have. `reached`: hand-offs the
 * message's reach lines show (`reachHandoffs`), left out here.
 */
export function useRunConsults(
  runId: string | null | undefined,
  where: Pick<Message, "channelId" | "threadId">,
  messageId: string | null,
  consulted: readonly MessageConsultation[] = NO_CONSULTED,
  reached: ReadonlySet<string> = NO_REACHED,
): ConsultPairItem[] {
  const orgId = useOrgId();
  const qc = useQueryClient();
  const list = useConsultations(orgId, where.channelId, Boolean(runId));
  const group = useMemo(
    () => (runId ? groupsByRun(asExchanges(list.data ?? [])).get(runId) : undefined),
    [list.data, runId],
  );
  const listed = useMemo(() => new Set((list.data ?? []).map((c) => c.id)), [list.data]);
  const loaded =
    group && runId
      ? [
          ...(qc.getQueryData<Message[]>(keys.messages(orgId, where.channelId)) ?? []),
          ...((where.threadId && qc.getQueryData<Message[]>(keys.thread(orgId, where.channelId, where.threadId))) ||
            []),
        ]
      : [];
  const first = group && runId ? firstOfRun(loaded, runId) : null;
  const draws = group !== undefined && (messageId === null ? first === null : !first || first === messageId);
  return useMemo(() => {
    const run = group ?? NO_ITEMS;
    const extra = consulted.filter((c) => !listed.has(c.consultationId)).map(pairItemOf);
    const mine = !draws ? NO_ITEMS : reached.size === 0 ? run : run.filter((c) => !reached.has(c.id));
    return extra.length === 0 ? mine : [...mine, ...extra];
  }, [group, listed, consulted, draws, reached]);
}

/**
 * The conversation's question with this id (a hand-off a reach line shows): from its list, or, older than the list
 * goes back, on its own.
 */
export function useConsultById(channelId: string, id: string | undefined): RunConsultation | null {
  const orgId = useOrgId();
  const list = useConsultations(orgId, channelId, Boolean(id));
  const listed = useMemo(() => (id && list.data?.find((c) => c.id === id)) || null, [list.data, id]);
  const alone = useConsultationConversation(orgId, channelId, id && list.isSuccess && !listed ? id : null);
  return listed ?? alone.data?.consultation ?? null;
}

/**
 * When one agent talked to another (`ask_agent`, `tell_agent`): a small round pill under the message it belongs to,
 * on the bubble's left edge. The asker's face and name, ⇄, the other agent's (several fold into stacked faces, "Atlas
 * e mais 2"), then how long it took, or while it runs "perguntando 42 s", or "não respondeu". Never what they said: a
 * tap opens the two agents' conversation on a screen of its own, read only (`ConsultationScreen`). The web draws the
 * same facts as a line across its conversation, before the reply (`ConsultGroup.tsx`); on the phone the pill hangs
 * under the reply whose run asked. `place`: in a message's body (`part`, a card's room above it), on its reach
 * lines (`list`, the list spaces it), or alone where an answer's notice arrived (`line`, `gap` above it, on the rows'
 * bodies).
 */
export function ConsultPairRow({
  askerId,
  channelId,
  items,
  place = "part",
  gap,
}: {
  askerId: string;
  /** The conversation that asked: the screen opens from it. */
  channelId: string;
  items: readonly ConsultPairItem[];
  place?: "part" | "list" | "line";
  /** `line`: its room above (a turn's, or a part's under another quiet line). */
  gap?: number;
}) {
  const { t, i18n } = useTranslation();
  const orgId = useOrgId();
  const look = useRowLook();
  const inset = rowBodyInset(look);
  const cardTop = useCardTop();
  const dir = useDirectory();
  const c = useColors();
  const [expanded, setExpanded] = useState(false);
  const allList = useConsultations(orgId, channelId, Boolean(channelId));
  const subtree = useMemo(() => {
    const raw = items.filter((x): x is RunConsultation => "createdAt" in x && Boolean(openableConsultation(x.id)));
    if (raw.length === 0) return [];
    const all = allList.data ?? [];
    return all.length > 0 ? subtreeConsultations(raw, all) : raw;
  }, [items, allList.data]);
  const treeNodes = useMemo(() => buildConsultationTree(subtree), [subtree]);
  const nestedCount = Math.max(0, subtree.length - items.length);
  const totalTokens = useMemo(() => treeNodes.reduce((sum, n) => sum + n.totalTokens, 0), [treeNodes]);
  const live = items.some((x) => x.status === "open") || treeNodes.some((n) => n.anyOpen);
  const now = useTick(live);
  // The hand-off's run waits on me (from local ask cards or agent presence, ADR 0084 / 0095 addendum): the pill
  // says so in amber and tapping jumps straight to the card here when present, as the web's row does.
  const waitingAsks = useWaitingAsks();
  const jumpToMessage = useContext(JumpToMessageContext);
  const presence = usePresenceOf();
  const only = items.length === 1 && items[0]?.status === "open" ? items[0] : undefined;
  const localAsk = only ? askForConsult(waitingAsks, only.consultedAgentId, only.consultedRunId) : null;
  const mine =
    localAsk?.on ?? (only ? handoffAsk(presence.agent(only.consultedAgentId)?.work, only.consultedRunId) : null);
  const pair = consultPair(items, now, askerId, mine);
  if (!pair) return null;
  // Blue at work, amber when it waits on me, the warning for what went unanswered, quiet otherwise. Never `faint` on
  // the pill's fill: it is under 4.5:1 there.
  const tone =
    pair.tone === "live" ? c.agent : pair.tone === "bad" ? c.warn : pair.tone === "you" ? c.amberInk : c.muted;
  const nameOf = (id: string) => dir.agentById.get(id)?.name ?? t("mobile.chat.someone");
  const from = nameOf(askerId);
  const names = pair.faces.map((f) => nameOf(f.agentId));
  const to = names.length === 1 ? (names[0] ?? "") : namesText(t, names, 1);
  // Always display the purpose/subject on phones (never drop it on screens narrower than 420 px).
  const opened = items.find((x) => x.id === pair.opens) ?? items[0];
  const subject = consultSubject(opened?.question);
  const question = withoutRelayLine(opened?.question ?? "").trim();
  const opens = openableConsultation(pair.opens);
  const ids = (subtree.length > 0 ? subtree : items).map((x) => x.id);
  const how = [
    pair.word ? t(pair.word.key, pair.word.values) : null,
    pair.seconds !== null ? consultTimeText(t, i18n.language, live, pair.seconds) : null,
  ]
    .filter(Boolean)
    .join(" ");
  const label = [
    names.length === 1
      ? t("chat.consultPanel.label", { from, to })
      : t("chat.consultPair.labelMany", { from, to: joinNames(names, t) }),
    how,
  ]
    .filter(Boolean)
    .join(", ");
  const canExpand = treeNodes.length > 0;
  return (
    <View
      style={[
        styles.room,
        place === "line"
          ? { marginTop: gap ?? 0, paddingLeft: inset.left, paddingRight: inset.right }
          : place === "part"
            ? cardTop
            : undefined,
      ]}
    >
      <Pressable
        onPress={() => {
          if (localAsk && jumpToMessage?.(localAsk.ask.messageId)) return;
          if (canExpand) {
            setExpanded((v) => !v);
            return;
          }
          if (opens) router.push(consultationHref(opens, channelId, ids));
        }}
        disabled={!localAsk && !canExpand && !opens}
        accessibilityRole="button"
        accessibilityState={canExpand ? { expanded } : undefined}
        accessibilityLabel={label}
        accessibilityHint={question || undefined}
        hitSlop={{ top: 7, bottom: 7 }}
        style={({ pressed }) => [
          styles.pill,
          {
            backgroundColor: c.bubbleTheirs,
            borderColor: pair.tone === "you" ? withOpacity(c.amber, 0.45) : c.bubbleTheirsEdge,
          },
          pressed && styles.pressed,
        ]}
      >
        <View style={styles.pillTop}>
          <AgentFace agentId={askerId} size={FACE} live={false} />
          <Text variant="footnote" tone="ink2" numberOfLines={1} style={styles.from}>
            {from}
          </Text>
          {pair.tone === "you" ? (
            <View style={styles.mark}>
              <WaitMark size={8} />
            </View>
          ) : (
            <View style={styles.keep}>
              <Icon name="swap" size={13} color={pair.tone === "live" ? c.agent : c.muted} />
            </View>
          )}
          <View style={styles.faces}>
            {pair.faces.slice(0, 3).map((f, i) => (
              <View
                key={f.agentId}
                style={[i > 0 && [styles.stacked, { borderColor: c.bubbleTheirs }], f.off && styles.off]}
              >
                <AgentFace
                  agentId={f.agentId}
                  size={FACE}
                  live={false}
                  mode={pair.tone === "live" && !f.off ? "think" : "idle"}
                />
              </View>
            ))}
          </View>
          <Text variant="footnote" tone="ink2" numberOfLines={1} style={styles.name}>
            {to}
          </Text>
          {pair.word || pair.seconds !== null ? (
            <Text variant="footnote" tone="muted" style={styles.keep}>
              ·
            </Text>
          ) : null}
          {pair.word ? (
            <Text variant="footnote" numberOfLines={1} style={[styles.word, { color: tone }]}>
              {t(pair.word.key, pair.word.values)}
            </Text>
          ) : null}
          {pair.seconds !== null ? (
            <Text variant="footnote" tone="muted" numberOfLines={1} style={styles.time}>
              {consultTimeText(t, i18n.language, live, pair.seconds)}
            </Text>
          ) : null}
          {canExpand ? (
            <View style={[styles.keep, expanded && { transform: [{ rotate: "180deg" }] }]}>
              <Icon name="chev" size={13} color={c.muted} />
            </View>
          ) : null}
        </View>
        {subject || nestedCount > 0 || totalTokens > 0 ? (
          <View style={styles.pillMeta}>
            {subject ? (
              <Text variant="caption" tone="muted" numberOfLines={2} style={styles.subjectLine}>
                {subject}
              </Text>
            ) : null}
            {nestedCount > 0 ? (
              <Text variant="caption" tone="ink2" style={styles.metaChip}>
                {t("chat.consultTree.nestedCount", { count: nestedCount })}
              </Text>
            ) : null}
            {totalTokens > 0 ? (
              <Text variant="caption" tone="muted" style={styles.time}>
                {t("chat.consultTree.tokens", { count: formatTokenCount(totalTokens) })}
              </Text>
            ) : null}
          </View>
        ) : null}
      </Pressable>
      {expanded && canExpand ? (
        <View style={styles.treeWrap}>
          <MobileConsultTree
            items={subtree}
            channelId={channelId}
            onOpen={(id) => router.push(consultationHref(id, channelId, ids))}
          />
        </View>
      ) : null}
    </View>
  );
}

/**
 * Expandable visual execution tree for agent-to-agent handoffs on Android/iOS:
 * supports parallel siblings and nested sub-delegations (`A → B → C`), showing
 * initiating → receiving agents, status, duration, token count, purpose, and returned result.
 */
export function MobileConsultTree({
  items,
  channelId,
  selectedId,
  onSelect,
  onOpen,
}: {
  items: readonly RunConsultation[];
  channelId?: string | null;
  selectedId?: string | null;
  onSelect?: (consultationId: string) => void;
  onOpen?: (consultationId: string) => void;
}) {
  const { t } = useTranslation();
  const c = useColors();
  const nodes = useMemo(() => buildConsultationTree(items), [items]);
  const anyOpen = nodes.some((n) => n.anyOpen);
  const now = useTick(anyOpen);
  if (nodes.length === 0) return null;
  const totalCount = nodes.reduce((sum, n) => sum + n.totalCount, 0);
  const totalTokens = nodes.reduce((sum, n) => sum + n.totalTokens, 0);
  return (
    <View style={[styles.treeBox, { backgroundColor: c.raised, borderColor: c.line }]}>
      <View style={styles.treeHead}>
        <Text variant="caption" tone="ink" style={styles.treeTitle}>
          {t("chat.consultTree.title")}
        </Text>
        <Text variant="caption" tone="muted" style={styles.time}>
          {[
            t("chat.consultTree.handoffs", { count: totalCount }),
            totalTokens > 0 ? t("chat.consultTree.tokens", { count: formatTokenCount(totalTokens) }) : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      </View>
      {nodes.map((node) => (
        <MobileTreeBranch
          key={node.item.id}
          node={node}
          now={now}
          depth={0}
          channelId={channelId}
          selectedId={selectedId}
          onSelect={onSelect}
          onOpen={onOpen}
        />
      ))}
    </View>
  );
}

function MobileTreeBranch({
  node,
  now,
  depth,
  channelId,
  selectedId,
  onSelect,
  onOpen,
}: {
  node: ConsultationTreeNode;
  now: number;
  depth: number;
  channelId?: string | null;
  selectedId?: string | null;
  onSelect?: (consultationId: string) => void;
  onOpen?: (consultationId: string) => void;
}) {
  const { t } = useTranslation();
  const c = useColors();
  const dir = useDirectory();
  const [showFull, setShowFull] = useState(node.item.status === "open");
  const item = node.item;
  const fromName = dir.agentById.get(item.agentId)?.name ?? t("mobile.chat.someone");
  const toName = dir.agentById.get(item.consultedAgentId)?.name ?? t("mobile.chat.someone");
  const state = consultLineState(item, now);
  const statusLabel =
    state === "answered"
      ? t("chat.consultTree.statusDone")
      : state === "failed"
        ? t("chat.consultTree.statusFailed")
        : state === "expired"
          ? t("chat.consultTree.statusExpired")
          : state === "working"
            ? t("chat.consultTree.statusRunning")
            : t("chat.consultTree.statusWaiting");
  const statusColor =
    state === "answered"
      ? c.ok
      : state === "failed" || state === "expired"
        ? c.warn
        : state === "working"
          ? c.agent
          : c.amberInk;
  const durationMs =
    item.durationMs ??
    (item.status === "open"
      ? Math.max(0, now - Date.parse(item.createdAt))
      : item.answeredAt
        ? Math.max(0, Date.parse(item.answeredAt) - Date.parse(item.createdAt))
        : null);
  const purpose = withoutRelayLine(item.question).trim();
  const result = item.answer?.trim() || null;
  const progress = item.status === "open" ? item.progress : null;
  const selected = selectedId === item.id;
  const openAction = onSelect ?? onOpen;
  return (
    <View style={[depth > 0 ? [styles.treeChild, { borderLeftColor: c.line }] : undefined]}>
      <View
        style={[
          styles.treeNode,
          {
            backgroundColor: c.bg,
            borderColor: selected ? c.ink : item.status === "open" ? c.agent : c.line,
          },
        ]}
      >
        <View style={styles.treeNodeTop}>
          <View style={styles.treeAgents}>
            <AgentFace agentId={item.agentId} size={16} live={false} />
            <Text variant="footnote" tone="ink" numberOfLines={1} style={styles.from}>
              {fromName}
            </Text>
            <Icon name="right" size={11} color={c.muted} />
            <AgentFace agentId={item.consultedAgentId} size={16} live={false} />
            <Text variant="footnote" tone="ink" numberOfLines={1} style={styles.from}>
              {toName}
            </Text>
          </View>
          <View style={styles.treeStats}>
            <Text variant="caption" style={[styles.treeStatus, { color: statusColor }]}>
              {statusLabel}
            </Text>
            {durationMs !== null ? (
              <Text variant="caption" tone="muted" style={styles.time}>
                {formatDurationMs(durationMs)}
              </Text>
            ) : null}
            {item.usage && item.usage.tokens > 0 ? (
              <Text variant="caption" tone="muted" style={styles.time}>
                {t("chat.consultTree.tokens", { count: formatTokenCount(item.usage.tokens) })}
              </Text>
            ) : null}
          </View>
        </View>
        {purpose ? (
          <View style={styles.treeSection}>
            <Text variant="caption" tone="faint" style={styles.treeLabel}>
              {t("chat.consultTree.purpose")}
            </Text>
            <Text variant="footnote" tone="ink2" numberOfLines={showFull ? undefined : 3}>
              {purpose}
            </Text>
          </View>
        ) : null}
        {result ? (
          <View style={styles.treeSection}>
            <Text variant="caption" tone="faint" style={styles.treeLabel}>
              {t("chat.consultTree.result")}
            </Text>
            <Text variant="footnote" tone="ink2" numberOfLines={showFull ? undefined : 3}>
              {result}
            </Text>
          </View>
        ) : null}
        {!result && progress ? (
          <View style={styles.treeSection}>
            <Text variant="caption" tone="faint" style={styles.treeLabel}>
              {t("chat.consultTree.progress", { count: progress.posts })}
            </Text>
            <Text variant="footnote" tone="muted" numberOfLines={2}>
              {progress.latest}
            </Text>
          </View>
        ) : null}
        <View style={styles.treeActions}>
          {purpose.length > 120 || (result && result.length > 120) ? (
            <Pressable
              onPress={() => setShowFull((v) => !v)}
              accessibilityRole="button"
              style={({ pressed }) => [pressed && styles.pressed]}
            >
              <Text variant="caption" tone="ink2" style={styles.treeLink}>
                {showFull ? t("decisionsPage.act.fold") : t("decisionsPage.act.details")}
              </Text>
            </Pressable>
          ) : null}
          {openAction && !selected && channelId && openableConsultation(item.id) ? (
            <Pressable
              onPress={() => openAction(item.id)}
              accessibilityRole="button"
              style={({ pressed }) => [pressed && styles.pressed]}
            >
              <Text variant="caption" style={[styles.treeLink, { color: c.agent }]}>
                {t("chat.consultTree.openConversation")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>
      {node.children.map((child) => (
        <MobileTreeBranch
          key={child.item.id}
          node={child}
          now={now}
          depth={depth + 1}
          channelId={channelId}
          selectedId={selectedId}
          onSelect={onSelect}
          onOpen={onOpen}
        />
      ))}
    </View>
  );
}

/**
 * At the top of an agent's message that passes on what another agent answered it (`relayedAnswers`): that agent's
 * face, @name and the start of its words, as a quote plate; a tap opens the two agents' conversation (`ConsultationScreen`).
 */
export function RelayQuote({ relay, channelId }: { relay: RelayedAnswer<Message>; channelId: string }) {
  const { t } = useTranslation();
  const c = useColors();
  const dir = useDirectory();
  const { message: m, consultation: q } = relay;
  const name = dir.nameOf(m.author) || t("mobile.chat.someone");
  const excerpt = previewOf(m.body);
  return (
    <Pressable
      onPress={() => router.push(consultationHref(q.id, channelId, [q.id]))}
      accessibilityRole="button"
      accessibilityLabel={t("chat.consultPanel.relay", { name, excerpt })}
      style={({ pressed }) => [styles.plate, { backgroundColor: c.sunken }, pressed && styles.pressed]}
    >
      <View style={styles.relayLine}>
        {m.author.id ? <AgentFace agentId={m.author.id} size={16} live={false} /> : null}
        <Text variant="caption" tone="ink2" numberOfLines={1} style={styles.relayWho}>
          @{name}
        </Text>
        <Text variant="caption" tone="muted" numberOfLines={1} style={styles.relayWords}>
          {excerpt}
        </Text>
      </View>
    </Pressable>
  );
}

/** The pair's faces. */
const FACE = 18;

const styles = StyleSheet.create({
  pill: {
    alignSelf: "flex-start",
    maxWidth: "100%",
    gap: 4,
    paddingVertical: 7,
    paddingHorizontal: 11,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    borderCurve: "continuous",
    minWidth: 0,
    overflow: "hidden",
  },
  pillTop: {
    flexDirection: "row",
    alignItems: "center",
    columnGap: 6,
    minWidth: 0,
  },
  pillMeta: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: 8,
    rowGap: 2,
  },
  subjectLine: { flexShrink: 1 },
  metaChip: { fontWeight: "600" },
  treeWrap: { marginTop: 6 },
  treeBox: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 10,
    gap: 8,
  },
  treeHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  treeTitle: { fontWeight: "600" },
  treeChild: { marginLeft: 10, paddingLeft: 10, borderLeftWidth: 1.5, marginTop: 6, gap: 6 },
  treeNode: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 9,
    gap: 6,
  },
  treeNodeTop: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  treeAgents: { flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 1, minWidth: 0 },
  treeStats: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 },
  treeStatus: { fontWeight: "600" },
  treeSection: { gap: 2 },
  treeLabel: { fontWeight: "600", textTransform: "uppercase" },
  treeActions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12, marginTop: 2 },
  treeLink: { fontWeight: "600" },
  pressed: { opacity: 0.7 },
  room: { alignSelf: "stretch" },
  from: { fontWeight: "600", flexShrink: 1, minWidth: 0 },
  name: { fontWeight: "600", flexShrink: 0.0001, minWidth: 0 },
  faces: { flexDirection: "row", alignItems: "center", flexShrink: 0 },
  stacked: { marginLeft: -6, borderLeftWidth: 1.5, borderRadius: 6 },
  off: { opacity: 0.45 },
  keep: { flexShrink: 0 },
  word: { fontWeight: "600", flexShrink: 0.5, minWidth: 0 },
  mark: { width: 13, height: 13, alignItems: "center", justifyContent: "center", flexShrink: 0 },
  time: { fontVariant: ["tabular-nums"], flexShrink: 0 },
  plate: { alignSelf: "stretch", paddingHorizontal: 8, paddingVertical: 2, borderRadius: 8, marginBottom: 4 },
  relayLine: { flexDirection: "row", alignItems: "center", gap: 5, minHeight: 20 },
  relayWho: { flexShrink: 0, maxWidth: "50%", fontWeight: "600" },
  relayWords: { flexShrink: 1 },
});
