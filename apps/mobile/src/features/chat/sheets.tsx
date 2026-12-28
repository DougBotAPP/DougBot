import {
  ApiError,
  cachePinned,
  type Message,
  type ThreadInfo,
  useDms,
  useMe,
  usePinMessage,
  useReactions,
  useTaskFromMessage,
  useToggleReaction,
} from "@dougbot/client";
import { deliveryOf } from "@dougbot/client/lib/copy-craft";
import { textOrMedia } from "@dougbot/client/lib/media";
import { messagePath } from "@dougbot/client/lib/message-links";
import { canReport } from "@dougbot/client/lib/safety";
import { listedText } from "@dougbot/client/lib/voice";
import { chartBlocksOf } from "@dougbot/ui/widgets/spec";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import { serverUrl } from "@/lib/server";
import { CHROME_MAX_SCALE, OPTION_ROW, Text, useToast } from "@/ui";
import { router } from "@/ui/navigation";
import { chatHref } from "../links/logic";
import { AgentFace, Face } from "../shared/Face";
import { useDirectory, useEdition, useMeId, useOrgId } from "../shared/hooks";
import { previewOf } from "../shared/logic";
import { type ActionItem, ActionList, copyText, tapHaptic, useSurface } from "../shared/parts";
import { useSheet } from "../shared/SheetHost";
import type { ChannelOptionsProps } from "./ChannelOptionsSheet";
import { QUICK_REACTIONS, reactionName, reactionPills } from "./logic";
import type { MenuSymbol } from "./MessageMenu";
import type { MissionSummaryViewProps } from "./MissionSummarySheet";
import type { NewMissionFormProps } from "./NewMissionSheet";
import type { ThreadHomeInfo, ThreadOptionsProps } from "./ThreadOptionsSheet";

// ── Long press on a message ──────────────────────────────────────────────────

/** What a message's menu is about, beyond the message: what the screen can do with it. */
export interface MessageActionsContext {
  message: Message;
  /** "Transformar em missão" is offered (a channel or a DM, not a mission thread). */
  canMission: boolean;
  /** The screen is the thread view (no "Responder em thread"). */
  inThread: boolean;
  thread: ThreadInfo | undefined;
  onMission: (goal: string, threadId: string) => void;
  /** "Lembrar disso": the screen opens the reminder sheet for this message. Absent in conversations without agents. */
  onRemind?: ((m: Message) => void) | undefined;
  /** "Responder": the next message answers this one, in the conversation (a quote). Absent where nothing can be written. */
  onReply?: ((m: Message) => void) | undefined;
  /** "Citar trecho": the passages picked in this message go into the field as quotes. Absent where nothing can be written. */
  onPassage?: ((passages: string[]) => void) | undefined;
  /**
   * "Refazer com este enquadramento" (the camera's guide, ADR 0100's addendum of 2026-12-15): the camera opens with this
   * message's photo or video faded over it. Absent where nothing can be written, or the message has neither.
   */
  onRetake?: (() => void) | undefined;
}

/** One action of a message's menu: the sheet's row, with the system's symbol for the native menu. */
export interface MessageAction extends ActionItem {
  symbol?: MenuSymbol;
}

/**
 * A message's actions, one list for the system's menu (iOS, on hold) and the app's sheet (Android): the quick
 * reactions, then the actions in groups, as the hand expects them: answer (here, in a thread), keep (copy, pin,
 * remind, a mission), and the rest (its link, a chart to a dashboard, the agent who wrote it). `close` runs before
 * an action that opens something else (the sheet closes; the system's menu closes itself).
 */
export function useMessageActions(context: MessageActionsContext, close: () => void) {
  const { message: m, canMission, inThread, thread, onMission, onRemind, onReply, onPassage, onRetake } = context;
  const { t } = useTranslation();
  const orgId = useOrgId();
  const meId = useMeId();
  const dir = useDirectory();
  const toast = useToast();
  const qc = useQueryClient();
  const cached = useReactions(orgId, m.id, false);
  const toggle = useToggleReaction(orgId, m.id);
  const pin = usePinMessage(orgId);
  const toTask = useTaskFromMessage(orgId);
  const sheetHost = useSheet();
  // "Denunciar" (docs/adr/doug-0120-report-and-block.md): the reasons' sheet loads lazily on tap.
  const reportIt = () => {
    const { ReportSheet } = require("./ReportSheet") as typeof import("./ReportSheet");
    sheetHost.open(<ReportSheet message={m} />);
  };
  // "Criar tarefa" (ADR doug-0018): the message's thread becomes the task's conversation, nothing moves. A thread that
  // already is a task's gives that task back, which the toast says.
  const makeTask = () => {
    close();
    toTask.mutate(m.id, {
      onSuccess: (task) => {
        const fresh = task.created;
        toast({
          title: fresh
            ? t("mobile.task.made", { number: task.number })
            : t("mobile.task.held", { number: task.number }),
          ...(fresh ? { subtitle: t("mobile.task.madeSub") } : {}),
          icon: "issue",
          action: { label: t("mobile.task.open"), onPress: () => router.push(`/issues/${task.number}`) },
        });
      },
      onError: () => toast({ title: t("mobile.app.failed"), icon: "x" }),
    });
  };
  const pinned = Boolean(m.pinned);
  const togglePin = () => {
    close();
    const next = !pinned;
    // The mark shows at once; the server's answer (or its event) confirms it.
    cachePinned(qc, orgId, m.channelId, m.id, next);
    pin.mutate(
      { channelId: m.channelId, messageId: m.id, pinned: next },
      {
        onSuccess: () => toast({ title: t(next ? "mobile.pins.pinned" : "mobile.pins.unpinned"), icon: "pin" }),
        onError: (e) => {
          cachePinned(qc, orgId, m.channelId, m.id, pinned);
          const full = e instanceof ApiError && e.code === "pins.limit";
          toast({ title: t(full ? "mobile.pins.full" : "mobile.app.failed"), icon: "x" });
        },
      },
    );
  };
  const pills = useMemo(() => reactionPills(cached.data ?? m.reactions, meId), [cached.data, m.reactions, meId]);
  const agentName = m.author.type === "agent" ? dir.nameOf(m.author) : "";
  const rootId = m.threadId ?? m.id;
  // Memoize O(L) message body parsers (`previewOf`, `chartBlocksOf`, `deliveryOf`) across reaction/pin/query updates.
  const { text, charts, delivery } = useMemo(() => {
    // Of a voice message only what was typed beside it: its words are the audio's.
    const text = previewOf(listedText(m.body, m.meta));
    // An agent's charts can be pinned to a dashboard as widgets (ADR 0135).
    const charts = m.local || m.author.type !== "agent" ? [] : chartBlocksOf(m.body);
    // An agent's delivery without its introduction and explanation (`deliveryOf`), beside the whole text.
    const delivery = text && m.author.type === "agent" ? deliveryOf(m.body) : null;
    return { text, charts, delivery };
  }, [m.body, m.meta, m.local, m.author.type]);
  const pinChart = () => {
    close();
    const { setPinDraft } = require("../dashboards/logic") as typeof import("../dashboards/logic");
    setPinDraft({ messageId: m.id, agentId: m.author.id ?? "", blocks: charts });
    router.push("/widget-pin");
  };
  const react = (emoji: string) => {
    tapHaptic();
    const reaction = reactionName(emoji);
    const mine = pills.find((p) => p.reaction === reaction)?.mine ?? false;
    toggle.mutate({ reaction, on: !mine });
    close();
  };
  const copied = (ok: boolean, title: string) =>
    toast(ok ? { title, icon: "copy" } : { title: t("mobile.app.failed"), icon: "x" });
  const answer: MessageAction[] = [
    ...(!m.local && onReply
      ? [
          {
            key: "reply",
            icon: "replyTo" as const,
            symbol: "arrowshape.turn.up.left" as const,
            label: t("channel.reply"),
            onPress: () => {
              close();
              onReply(m);
            },
          },
        ]
      : []),
    // The passages' sheet loads lazily on tap and takes this menu's place (no close in between).
    ...(text && onPassage
      ? [
          {
            key: "passage",
            icon: "quote" as const,
            symbol: "text.quote" as const,
            label: t("channel.passage.title"),
            onPress: () => {
              const { PassageSheet } = require("./PassageSheet") as typeof import("./PassageSheet");
              sheetHost.open(<PassageSheet body={listedText(m.body, m.meta)} onQuote={onPassage} />);
            },
          },
        ]
      : []),
    ...(onRetake
      ? [
          {
            key: "retake",
            icon: "camera" as const,
            symbol: "camera" as MenuSymbol,
            label: t("captureGuide.retake"),
            onPress: () => {
              close();
              onRetake();
            },
          },
        ]
      : []),
    ...(!inThread && !m.local
      ? [
          {
            key: "thread",
            icon: "reply" as const,
            symbol: "bubble.left.and.bubble.right" as const,
            label: thread ? t("mobile.chat.openThread") : t("mobile.chat.replyInThread"),
            onPress: () => {
              close();
              router.push(chatHref(m.channelId, rootId));
            },
          },
        ]
      : []),
  ];
  const keep: MessageAction[] = [
    ...(text
      ? [
          {
            key: "copy",
            icon: "copy" as const,
            symbol: "doc.on.doc" as const,
            label: t("mobile.chat.copy"),
            onPress: () => {
              close();
              void copyText(m.body).then((ok) => copied(ok, t("mobile.chat.copied")));
            },
          },
        ]
      : []),
    // An agent's delivery without its introduction and explanation (`deliveryOf`), beside the whole text.
    ...(delivery
      ? [
          {
            key: "copy-delivery",
            icon: "copy" as const,
            symbol: "text.quote" as const,
            label: t("copyCraft.copyDelivery"),
            onPress: () => {
              close();
              void copyText(delivery).then((ok) => copied(ok, t("copyCraft.deliveryCopied")));
            },
          },
        ]
      : []),
    ...(!m.local
      ? [
          {
            key: "pin",
            icon: "pin" as const,
            symbol: (pinned ? "pin.slash" : "pin") as MenuSymbol,
            label: pinned ? t("mobile.pins.unpin") : t("mobile.pins.pin"),
            onPress: togglePin,
          },
          ...(onRemind
            ? [
                {
                  key: "remind",
                  icon: "clock" as const,
                  symbol: "clock" as const,
                  label: t("mobile.remind.aboutThis"),
                  // The reminder's sheet takes this one's place (no close in between).
                  onPress: () => onRemind(m),
                },
              ]
            : []),
        ]
      : []),
    // Where something can be written here (`onReply`): the task is made by the person, from what they can read.
    ...(onReply && !m.local
      ? [
          {
            key: "task",
            icon: "issue" as const,
            symbol: "checklist" as const,
            label: t("mobile.task.make"),
            onPress: makeTask,
          },
        ]
      : []),
    ...(canMission && !m.local
      ? [
          {
            key: "mission",
            icon: "target" as const,
            symbol: "target" as const,
            label: t("mobile.chat.toMission"),
            onPress: () => onMission(text, rootId),
          },
        ]
      : []),
  ];
  const rest: MessageAction[] = [
    ...(!m.local
      ? [
          {
            key: "link",
            icon: "link" as const,
            symbol: "link" as const,
            label: t("messageRefs.copy"),
            onPress: () => {
              close();
              void copyText(`${serverUrl()}${messagePath(orgId, m)}`).then((ok) =>
                copied(ok, t("contextMenu.linkCopied")),
              );
            },
          },
        ]
      : []),
    ...(charts.length > 0 && m.author.id
      ? [
          {
            key: "dashboard",
            icon: "chart" as const,
            symbol: "chart.bar" as const,
            label: t("widgets.pin.label"),
            onPress: pinChart,
          },
        ]
      : []),
    ...(m.author.type === "agent" && m.author.id
      ? [
          {
            key: "agent",
            leading: <AgentFace agentId={m.author.id} size={20} live={false} />,
            symbol: "person.crop.square" as const,
            label: t("mobile.chat.seeAgent", { name: agentName }),
            onPress: () => {
              close();
              router.push(`/agent/${m.author.id}`);
            },
          },
        ]
      : []),
    // Another's message, a person's or an agent's: what the stores' rules for a place like this one ask for.
    ...(canReport(m, meId)
      ? [
          {
            key: "report",
            icon: "flag" as const,
            symbol: "flag" as const,
            label: t("safety.report"),
            onPress: reportIt,
          },
        ]
      : []),
  ];
  const groups = [answer, keep, rest].filter((g) => g.length > 0);
  return { text, react, groups };
}

/**
 * Holding a message where the platform has no menu of its own (Android): the app's sheet, in the menu's order. The
 * reactions first (the hand already knows), the message under them, then the actions in their groups.
 */
export function MessageActions(props: MessageActionsContext) {
  const { message: m } = props;
  const { t } = useTranslation();
  const surface = useSurface();
  const sheet = useSheet();
  const { text, react, groups } = useMessageActions(props, sheet.close);
  const previewText = useMemo(
    () => text || previewOf(textOrMedia(t, m.body, m.meta)) || t("mobile.chat.approvalPreview"),
    [text, t, m.body, m.meta],
  );
  return (
    <>
      {m.local ? null : (
        <View style={[styles.emorow, surface]}>
          {QUICK_REACTIONS.map((e) => (
            <Pressable
              key={e}
              onPress={() => react(e)}
              accessibilityRole="button"
              accessibilityLabel={t("mobile.chat.reactWith", { emoji: e })}
              style={({ pressed }) => [styles.emo, pressed && styles.emoPressed]}
            >
              <Text maxFontSizeMultiplier={CHROME_MAX_SCALE} style={styles.emoText}>
                {e}
              </Text>
            </Pressable>
          ))}
        </View>
      )}
      <View style={[styles.preview, surface]}>
        <Face who={m.author} size={24} live={false} />
        <Text variant="small" tone="ink2" numberOfLines={3} style={styles.grow}>
          {previewText}
        </Text>
      </View>
      <View style={styles.groups}>
        {groups.map((g) => (
          <ActionList key={g[0]?.key ?? ""} items={g} />
        ))}
      </View>
    </>
  );
}

// ── "+" in the composer ──────────────────────────────────────────────────────

/** What the conversation's "+" (the "Tudo" sheet, `AllSheet`) hands back to `onPlus`. */
export type PlusPick = "camera" | "photos" | "file" | "media" | "mission" | "summary" | "remind";

// ── ⋯ of a thread or a mission (lazily loaded) ───────────────────────────────

export function ThreadOptions(props: ThreadOptionsProps) {
  const orgId = useOrgId();
  const dms = useDms(orgId).data;
  const { threadHome } = require("../chats/logic") as typeof import("../chats/logic");
  const { ThreadOptionsSheet } = require("./ThreadOptionsSheet") as typeof import("./ThreadOptionsSheet");
  const home: ThreadHomeInfo = threadHome(props.thread, dms);
  return <ThreadOptionsSheet {...props} home={home} />;
}

// ── ⋯ of a channel or a DM (lazily loaded) ───────────────────────────────────

export function ChannelOptions(props: ChannelOptionsProps) {
  const { ChannelOptionsSheet } = require("./ChannelOptionsSheet") as typeof import("./ChannelOptionsSheet");
  return <ChannelOptionsSheet {...props} />;
}

// ── Nova missão (lazily loaded) ──────────────────────────────────────────────

/**
 * "Missions start once Acme's computer is ready." on the Cloud (a personal workspace's: once your agents' computer is,
 * ADR 0159); null elsewhere.
 */
function useCloudMissionWait() {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const org = useMe().data?.organizations.find((o) => o.id === orgId);
  if (useEdition() !== "cloud") return null;
  const { modeKey } =
    require("@dougbot/client/lib/workspace-mode") as typeof import("@dougbot/client/lib/workspace-mode");
  return t("missions.waitingCloud", {
    computer: t(modeKey(org, "computerSetup.titleInSentence"), { org: org?.name ?? "" }),
  });
}

/**
 * "Começar uma missão" / "Transformar em missão": the goal, who does it (the
 * agents that can run one for you) and where; the agent makes a plan and
 * waits for "Começar".
 */
export function NewMissionForm(props: NewMissionFormProps) {
  // On the Cloud missions wait for the workspace's own computer: nobody connects one.
  const waitCloud = useCloudMissionWait();
  const renderAgentFace = useCallback(
    (agentId: string) => <AgentFace agentId={agentId} size={OPTION_ROW.face} live={false} />,
    [],
  );
  const { NewMissionSheet } = require("./NewMissionSheet") as typeof import("./NewMissionSheet");
  return <NewMissionSheet {...props} waitCloud={waitCloud} renderAgentFace={renderAgentFace} />;
}

// ── /summary of a mission (lazily loaded) ────────────────────────────────────

/** Where the mission stands (only for me), in the web card's lines: the server's `text` is English. */
export function MissionSummaryView(props: MissionSummaryViewProps) {
  const { MissionSummarySheet } = require("./MissionSummarySheet") as typeof import("./MissionSummarySheet");
  return <MissionSummarySheet {...props} />;
}

const styles = StyleSheet.create({
  grow: { flex: 1 },
  preview: { flexDirection: "row", gap: 10, padding: 12, borderRadius: 14 },
  emorow: {
    flexDirection: "row",
    justifyContent: "space-between",
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderRadius: 999,
  },
  emo: { width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center" },
  emoPressed: { transform: [{ scale: 1.15 }] },
  emoText: { fontSize: 26, lineHeight: 34 },
  // The action groups, divided as the menu divides them.
  groups: { gap: 12 },
});
