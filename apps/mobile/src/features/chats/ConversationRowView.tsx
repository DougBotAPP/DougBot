import { type AiLimit, type Channel, useAiLimits, useChannels, usePrefetchMessages } from "@dougbot/client";
import {
  threadWorkState,
  threadWorkTone,
  threadWorkWord,
  WORK_TICK_MS,
  workLine,
  workTime,
} from "@dougbot/client/lib/agent-work";
import { resolveBotState } from "@dougbot/client/lib/bot-state";
import { formatInt } from "@dougbot/client/lib/format";
import { previewBody } from "@dougbot/client/lib/message-body";
import { agentFaceWord, isOutOfOffice } from "@dougbot/client/lib/presence";
import { modeKey } from "@dougbot/client/lib/workspace-mode";
import { type KitFaceSpec, kitFaceSpec } from "@dougbot/ui/brand/bot-kit";
import { LinearGradient } from "expo-linear-gradient";
import { Link } from "expo-router";
import { memo, type ReactNode, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Platform, Text as RNText, StyleSheet, useWindowDimensions, View } from "react-native";
import { wearsDougLogo } from "@/agent/AgentAvatar";
import { resolveAndroidBotAvatarPath } from "@/agent/BotVivoMobile";
import { botDoAgente } from "@/brand/bots";
import { DB_FONTES, dbTokens } from "@/brand/tokens";
import { appHeaders, lastCookie } from "@/lib/auth";
import { TAB_BADGE } from "@/lib/nav";
import { photoSource } from "@/lib/photo";
import { serverUrl } from "@/lib/server";
import { useOrg } from "@/providers/org";
import {
  CONVO_AVATAR,
  CONVO_MAX_SCALE,
  type ConvoShape,
  DIRECT_AVATAR,
  directPreview,
  directShape,
  LineIcon,
  ListRow,
  PixelOrbit,
  Text,
  useConvoPreview,
} from "@/ui";
import { hasNativeChatRow, NativeChatRowView } from "@/ui/android/NativeChatRow";
import { glassBox, glassInk, glassLook, SIMPLE_LAYOUT, SIMPLE_SURFACES } from "@/ui/glass-look";
import { useHeldMenu } from "@/ui/held-menu";
import { router } from "@/ui/navigation";
import { PressScale } from "@/ui/PressScale";
import type { AppColors, Scheme } from "@/ui/palette";
import { usePane } from "@/ui/pane";
import { type BadgePresence, badgeFills } from "@/ui/presence-badge";
import { useSimpleMode } from "@/ui/simple-mode";
import { useTextScale } from "@/ui/text-scale";
import { useReducedMotion, useTheme } from "@/ui/theme";
import { CHROME_MAX_SCALE } from "@/ui/type-scale";
import { workTitle } from "../agents/work";
import type { RowAction } from "../categories/menus";
import { agentIntro } from "../chat/intent";
import { WaitMark } from "../chat/WaitMark";
import { chatHref } from "../links/logic";
import { botColor } from "../shared/bot-color";
import { AgentFace, agentBadgeInset, Face } from "../shared/Face";
import { type Directory, useColors, useDirectory, useNow, useWhen } from "../shared/hooks";
import { agentLook, displayCase } from "../shared/logic";
import { usePresenceOf } from "../status/hooks";
import { useInColumn } from "../wide/column";
import { useOnPage } from "../wide/useWhere";
import { agentDmWorkDisplay, type ConversationRow, type LastLine, opensAt, rowBadge, threadRowLines } from "./logic";
import {
  cssColorToArgb,
  isEligibleForNativeChatRow,
  nativeRowHeight,
  nativeRowTextScales,
  personInitials,
} from "./native-row-logic";
import { ChannelFace, RowFace } from "./RowFace";
import { type ChatsRowEnv, useChatsRowEnv } from "./row-env";
import { type PauseReason, rowStatus, stoppedByLimit } from "./row-status";

export { ChannelFace };

import type { AgentRowState } from "./now";

/** The orbit before what an agent does: the preview line's own height, so it reads as a word of it. */
const ORBIT = 16;

/**
 * One conversation in the list, in the shared
 * `ListRow`: the agent's living body (moving while it works), a person's face, or the tile of a channel; an agent and
 * a person on one line beside a smaller face, a group on two (`convo`; docs/adr/doug-0045-simple-mode.md, addendum
 * 2026-12-24);
 * the name and the time; the last line ("Nome: …", one line, cut where it runs out: the conversation has the
 * rest, and the list stays one row per conversation). An agent's row says what matters instead
 * (`agent`): it waits on your ok (amber, "espera seu ok · PR #128"), it waits for its offline computer
 * (dozing, "Esperando o MacBook Air"), or what it is doing with the pixel orbit. Unread: bold name, darker time and preview, the count. Threads and missions
 * add a faint line with what and where ("Missão · #canal"): a mission shows its agent, its state
 * and items ("Esperando você · 4 de 9 itens") and what waits on you in it; a thread shows the face and the
 * line of its last reply. `live`: the agent moves (the first rows only). A person's face carries the presence badge
 * (ADR 0084; no status emoji in the list); an agent's doesn't, its row says in words what it does. An agent with a
 * line says it in place of its last message. No hairlines: the rows stand apart by their air.
 */
const NO_CHANNELS: Channel[] = [];
const NO_LIMITS: readonly AiLimit[] = [];

const kitSpecCache = new Map<string, KitFaceSpec>();
function cachedKitFaceSpec(look: ReturnType<typeof agentLook>): KitFaceSpec {
  const key = `${look.id ?? ""}|${look.name}|${look.handle ?? ""}|${look.role ?? ""}|${look.builtin ?? ""}|${look.shape ?? ""}|${look.color}|${look.eyes ?? ""}|${look.accessory ?? ""}`;
  const hit = kitSpecCache.get(key);
  if (hit) return hit;
  const spec = kitFaceSpec(
    botDoAgente({
      name: look.name,
      handle: look.handle,
      role: look.role,
      builtin: look.builtin,
      id: look.id ?? look.color,
      look: look.shape ? { shape: look.shape, color: look.color, eyes: look.eyes, accessory: look.accessory } : null,
    }),
  );
  if (kitSpecCache.size >= 256) kitSpecCache.clear();
  kitSpecCache.set(key, spec);
  return spec;
}

const argbCache = new Map<string, number>();
function cachedArgb(css: string): number {
  const hit = argbCache.get(css);
  if (hit !== undefined) return hit;
  const value = cssColorToArgb(css);
  if (argbCache.size >= 256) argbCache.clear();
  argbCache.set(css, value);
  return value;
}

let lastHeadersCookie: string | null | undefined;
let cachedRowHeaders: Record<string, string> = {};
function rowAppHeaders(): Record<string, string> {
  const cookie = lastCookie();
  if (cookie !== lastHeadersCookie) {
    lastHeadersCookie = cookie;
    cachedRowHeaders = appHeaders(cookie);
  }
  return cachedRowHeaders;
}

export interface ConversationRowProps {
  row: ConversationRow;
  /**
   * The workspace's AI accounts at their limit, read once by the list and handed to every row, so a long list holds
   * one query rather than one per row. Left out, the row reads them itself.
   */
  aiLimits?: readonly AiLimit[];
  live?: boolean;
  /** An agent DM: it waits on you, or what it is doing (from `agentRowState`). */
  agent?: AgentRowState;
  /** A row on the home: its menu (Fixar no topo, a channel's Mover para…), given the row. */
  onHold?: (row: ConversationRow) => void;
  /** On top of its section ("Fixar no topo"): said to screen readers; the order shows it, no mark. */
  pinned?: boolean;
  /** What the long press does, for screen readers. */
  holdLabel?: string;
  /** An agent with no conversation yet (`channelId: ""`): opens one with it, given the agent (stable, memoized row). */
  onStart?: (agentId: string) => void;
  /** In the time's place: the right hand's label (ADR 0137). */
  meta?: string;
  /** Not opened yet on this phone: the dot. */
  fresh?: boolean;
  /** Told when the row opens its conversation. */
  onOpen?: () => void;
  /** The long press's actions for iOS's own menu under the preview (`onHold`'s sheet elsewhere). */
  holdActions?: (row: ConversationRow) => RowAction[];
}

export const ConversationRowView = memo(function ConversationRowView(props: ConversationRowProps) {
  const env = useChatsRowEnv();
  return env ? <ConversationRowCore {...props} env={env} /> : <ConversationRowStandalone {...props} />;
});

function ConversationRowStandalone(props: ConversationRowProps) {
  const { aiLimits: aiLimitsProp } = props;
  const { t, i18n } = useTranslation();
  const dir = useDirectory();
  const colors = useColors();
  const { scheme } = useTheme();
  const when = useWhen();
  const presenceOf = usePresenceOf();
  const { org } = useOrg();
  const orgId = org?.id ?? "";
  const channels = useChannels(orgId).data ?? NO_CHANNELS;
  const channelById = useMemo(() => new Map(channels.map((ch) => [ch.id, ch])), [channels]);
  const now = useNow(WORK_TICK_MS);
  // Read here only when the list didn't hand them over (the hook still runs, idle, to keep the hooks' order).
  const aiLimitsQuery = useAiLimits(org?.id ?? "", aiLimitsProp === undefined && Boolean(org?.id));
  const aiLimits = aiLimitsProp !== undefined ? aiLimitsProp : (aiLimitsQuery.data?.alerts ?? NO_LIMITS);
  const preview = useConvoPreview();
  const prefetch = usePrefetchMessages(orgId);
  const { fontScale } = useWindowDimensions();
  const appScale = useTextScale();
  const reduced = useReducedMotion();
  const env = useMemo<ChatsRowEnv>(
    () => ({
      org,
      dir,
      presenceOf,
      when,
      channelById,
      now,
      aiLimits,
      prefetch,
      t,
      language: i18n.language,
      colors,
      scheme,
      preview,
      fontScale,
      appScale,
      reduced,
    }),
    [
      org,
      dir,
      presenceOf,
      when,
      channelById,
      now,
      aiLimits,
      prefetch,
      t,
      i18n.language,
      colors,
      scheme,
      preview,
      fontScale,
      appScale,
      reduced,
    ],
  );
  return <ConversationRowCore {...props} aiLimits={aiLimits} env={env} />;
}

const ConversationRowCore = memo(function ConversationRowCore({
  row: r,
  live = false,
  agent,
  onHold,
  holdLabel,
  onStart,
  meta,
  fresh = false,
  onOpen,
  pinned = false,
  holdActions,
  aiLimits: aiLimitsProp,
  env,
}: ConversationRowProps & { env: ChatsRowEnv }) {
  const simple = useSimpleMode();
  const [held, hold] = useHeldMenu();
  const {
    t,
    language,
    dir,
    colors: c,
    scheme,
    when,
    presenceOf,
    org,
    channelById,
    now,
    preview: groupPreview,
    prefetch,
    fontScale,
    appScale,
    reduced,
  } = env;
  // An agent or a person takes one line, two at a large text size; a group, a thread and a mission always two.
  const scales = nativeRowTextScales(fontScale, appScale);
  const convo: ConvoShape = r.kind === "dm" ? directShape(scales.convoScale) : "group";
  const PREVIEW = r.kind === "dm" ? directPreview(appScale) : groupPreview;
  // The redesign (rule 12): work under way reads in the brand's green, as words.
  const liveInk = simple ? c.greenText : glassInk(scheme).green;
  const avatar = CONVO_AVATAR;
  const aiLimits = aiLimitsProp ?? env.aiLimits;
  const lastText = (last: LastLine | null) => {
    if (!last) return { who: "", text: "" };
    const who = last.name || (last.author ? dir.nameOf(last.author) : "");
    return { who, text: previewBody(t, last.text, last.meta ?? null, last.mediaKind) };
  };
  const agentDm = r.kind === "dm" && r.with.type === "agent";
  /**
   * A DM with nothing in it yet: who the agent is (as its first conversation says), or a word to start. A personal
   * workspace's agent is there for its person, not on a team (ADR 0159).
   */
  const introLine = (): string => {
    if (r.kind !== "dm") return "";
    const a = agentDm ? dir.agentById.get(r.with.id) : undefined;
    if (!a) return t("mobile.chats.sayHi", { name: r.with.name });
    const intro = agentIntro(a);
    return intro.kind === "what"
      ? intro.text
      : intro.kind === "role"
        ? t(modeKey(org, "mobile.chat.intent.roleIntro"), { role: intro.role })
        : t("mobile.chat.intent.noIntro");
  };
  const agentState = agentDm ? (agent ?? null) : null;
  // Presence and line (ADR 0084): the agent's from its work, the person's as they set it.
  const agentShown = r.kind === "dm" && agentDm ? presenceOf.agent(r.with.id) : null;
  const personShown = r.kind === "dm" && !agentDm ? presenceOf.person(r.with.id) : null;
  const agentLine = agentShown?.line ?? null;
  const presenceWord = agentShown
    ? agentFaceWord(t, agentShown.presence)
    : personShown
      ? t(`presence.${personShown.presence}`)
      : null;
  // Waiting for its offline computer: dozing, no working orbit (its run only waits).
  const away = agentState?.kind === "computer";
  const dmDisplay =
    r.kind === "dm" && agentDm
      ? agentDmWorkDisplay({
          away,
          rowWorking: r.working,
          agentStateKind: agentState?.kind ?? null,
          work: agentShown?.work,
          statusKind: agentShown?.status?.status?.kind,
        })
      : null;
  // Its work for me, workspace-wide (ADR 0084 addendum): whom it helps, where, what waits on me, how long.
  // A routine at work keeps the last message as subtitle; only the working face shows.
  const work =
    dmDisplay?.showWorkLine && r.kind === "dm"
      ? workLine(
          t,
          language,
          agentShown?.work ?? null,
          {
            agentName: (id) => dir.agentById.get(id)?.name,
            channelName: (id) => channelById.get(id)?.name,
            here: null,
          },
          now,
        )
      : null;
  const working = dmDisplay ? dmDisplay.faceWorking : r.kind === "channel" || away ? false : r.working;
  const subtitleWorking = dmDisplay ? dmDisplay.subtitleWorking : working;
  const showAgentLine = dmDisplay ? dmDisplay.showAgentLine : working;
  const waitingOnMe = agentState?.kind === "waiting" || work?.tone === "you";
  const lines = r.kind === "thread" || r.kind === "mission" ? threadRowLines(r, dir.nameOf) : null;
  // The faint line of a thread or mission: what it is and where ("Missão · #canal").
  const placeLine = lines
    ? [t(lines.kind === "mission" ? "mobile.chats.mission" : "mobile.chats.thread"), lines.where]
        .filter(Boolean)
        .join(" · ")
    : null;
  const own = rowBadge(r);
  const badge = lines ? lines.badge : own.count;
  const mention = !lines && own.mention;
  // A thread on a GIF or a sticker has no words of its own to title it (ADR 0091).
  const name =
    r.kind === "channel"
      ? (r.displayName ?? r.name)
      : r.kind === "dm"
        ? r.with.type === "agent"
          ? displayCase(r.with.name)
          : r.with.name
        : r.title || t("mobile.chat.thread");
  // Whose orbit: the DM's agent, or the mission's.
  const orbitAgent = r.kind === "dm" ? r.with.id : r.kind === "mission" ? r.mission?.agentId : null;
  const orbitLook = agentLook(orbitAgent ? dir.agentById.get(orbitAgent) : undefined);
  const orbitColor = orbitLook.color;
  const orbitHex = botColor(orbitLook);

  const starts = Boolean(onStart && r.kind === "dm");
  const href = r.channelId
    ? chatHref(opensAt(r), r.kind === "thread" || r.kind === "mission" ? r.threadId : null)
    : null;
  const open = () => {
    onOpen?.();
    if (onStart && r.kind === "dm") onStart(r.with.id);
    else if (href) router.push(href);
  };
  const warm = () => {
    if (org && r.channelId && r.kind !== "thread" && r.kind !== "mission") prefetch(opensAt(r));
  };
  const peekHref = starts && r.kind === "dm" ? (`/agent/${r.with.id}` as const) : href;
  // In the column beside the page a press changes the page, which the link's own push would not (`openOnPage`); its
  // menu opens held, as Android's.
  const inColumn = useInColumn();
  const onPage = useOnPage(
    r.channelId ? opensAt(r) : null,
    r.kind === "thread" || r.kind === "mission" ? r.threadId : null,
  );
  const peeks = Platform.OS === "ios" && peekHref !== null && !inColumn;
  const canRenderNative =
    !peeks &&
    NativeChatRowView !== null &&
    isEligibleForNativeChatRow({
      os: Platform.OS,
      nativeLinked: hasNativeChatRow(),
      hasLivingAgentFace: live && !reduced && (working || waitingOnMe),
      isChannelPairWithoutPhoto: r.kind === "channel" && !r.icon,
    });

  // A thread's work, as the chip under its root says it: one state, and how long (ADR 0084 addendum).
  const threadState = r.kind === "thread" && !r.closed ? threadWorkState(r) : null;
  let line: ReactNode = null;
  let label: string;
  let subIconKind = 0;
  let subIconColorHex = c.faint;
  let subLeadText: string | null = null;
  let subLeadColorHex = c.ink2;
  let subLeadMedium = false;
  let subBodyText: string | null = null;
  let subBodyColorHex = c.muted;

  if (r.kind === "thread" && threadState) {
    const word = threadWorkWord(t, threadState, { at: r.laterAt, locale: language, now });
    const tone = threadWorkTone(threadState);
    // A return says when it comes, never for how long.
    const held = threadState === "later" ? null : workTime(language, r.since, now);
    label = [word, held].filter(Boolean).join(" · ");
    const threadWorkerLook = agentLook(dir.agentById.get(r.worker ?? ""));
    subIconKind = tone === "working" ? 1 : tone === "you" ? 0 : 2;
    subIconColorHex = tone === "working" ? botColor(threadWorkerLook) : c.faint;
    subLeadText = word;
    subLeadColorHex = tone === "you" ? c.amber : tone === "working" ? liveInk : c.muted;
    subLeadMedium = true;
    subBodyText = held ? ` · ${held}` : null;
    if (!canRenderNative) {
      line = (
        <View style={styles.work}>
          {tone === "working" ? (
            <PixelOrbit color={threadWorkerLook.color} size={ORBIT} />
          ) : tone === "you" ? (
            <WaitMark size={8} still />
          ) : (
            <LineIcon name="clock" size={15} color={c.faint} variant="small" text={PREVIEW} />
          )}
          <Text
            variant="small"
            tone="muted"
            numberOfLines={1}
            maxFontSizeMultiplier={CONVO_MAX_SCALE}
            style={[PREVIEW, styles.shrink]}
          >
            <Text
              variant="small"
              tone={tone === "working" ? "ink2" : "muted"}
              style={[
                PREVIEW,
                styles.em,
                tone === "you" ? { color: c.amber } : tone === "working" ? { color: liveInk } : null,
              ]}
            >
              {word}
            </Text>
            {held ? ` · ${held}` : ""}
          </Text>
        </View>
      );
    }
  } else if (lines?.state && lines.progress) {
    const progress = t("mobile.chats.missionProgress", lines.progress);
    const state = t(`mobile.chats.missionState.${lines.state}`);
    const lead = lines.state === "working" || lines.state === "waiting";
    label = `${state} · ${progress}`;
    subIconKind = lines.state === "working" ? 1 : 0;
    subIconColorHex = orbitHex;
    subLeadText = state;
    subLeadColorHex = lines.state === "waiting" ? c.amber : lead ? c.ink2 : c.muted;
    subLeadMedium = lead;
    subBodyText = ` · ${progress}`;
    if (!canRenderNative) {
      line = (
        <View style={styles.work}>
          {/* The state is words in the state's color: the orbit for work, amber for what waits on you; no icon. */}
          {lines.state === "working" ? <PixelOrbit color={orbitColor} size={ORBIT} /> : null}
          <Text
            variant="small"
            tone="muted"
            numberOfLines={1}
            maxFontSizeMultiplier={CONVO_MAX_SCALE}
            style={[PREVIEW, styles.shrink]}
          >
            <Text
              variant="small"
              tone={lead ? "ink2" : "muted"}
              maxFontSizeMultiplier={CONVO_MAX_SCALE}
              style={[PREVIEW, lead ? styles.em : null, lines.state === "waiting" ? { color: c.amber } : null]}
            >
              {state}
            </Text>
            {` · ${progress}`}
          </Text>
        </View>
      );
    }
  } else if (work) {
    // The same line as the web's lists: the orbit at work, amber what waits on me, the clock for a wait elsewhere.
    label = [work.text, work.time].filter(Boolean).join(" · ");
    subIconKind = work.tone === "working" ? 1 : work.tone === "neutral" ? 2 : 0;
    subIconColorHex = work.tone === "working" ? orbitHex : c.faint;
    subLeadText = work.text;
    subLeadColorHex = work.tone === "you" ? c.amber : work.tone === "working" ? liveInk : c.muted;
    subLeadMedium = true;
    subBodyText = work.time ? ` · ${work.time}` : null;
    if (!canRenderNative) {
      line = (
        <View style={styles.work}>
          {work.tone === "working" ? (
            <PixelOrbit color={orbitColor} size={ORBIT} />
          ) : work.tone === "neutral" ? (
            <LineIcon name="clock" size={15} color={c.faint} variant="small" text={PREVIEW} />
          ) : null}
          <Text
            variant="small"
            tone="muted"
            numberOfLines={1}
            maxFontSizeMultiplier={CONVO_MAX_SCALE}
            style={[PREVIEW, styles.shrink]}
          >
            <Text
              variant="small"
              tone={work.tone === "working" ? "ink2" : "muted"}
              style={[
                PREVIEW,
                styles.em,
                work.tone === "you" ? { color: c.amber } : work.tone === "working" ? { color: liveInk } : null,
              ]}
            >
              {work.text}
            </Text>
            {work.time ? ` · ${work.time}` : ""}
          </Text>
        </View>
      );
    }
  } else if (agentState?.kind === "waiting") {
    const verb = t(`mobile.homeNow.rowWait.${agentState.wait}`);
    label = [verb, agentState.title].filter(Boolean).join(" · ");
    subLeadText = verb;
    subLeadColorHex = c.amber;
    subLeadMedium = true;
    subBodyText = agentState.title ? ` · ${agentState.title}` : null;
    if (!canRenderNative) {
      line = (
        <View style={styles.work}>
          <Text
            variant="small"
            tone="muted"
            numberOfLines={1}
            maxFontSizeMultiplier={CONVO_MAX_SCALE}
            style={[PREVIEW, styles.shrink]}
          >
            <Text
              variant="small"
              maxFontSizeMultiplier={CONVO_MAX_SCALE}
              style={[PREVIEW, styles.em, { color: c.amber }]}
            >
              {verb}
            </Text>
            {agentState.title ? ` · ${agentState.title}` : ""}
          </Text>
        </View>
      );
    }
  } else if (agentState?.kind === "computer") {
    label = t("mobile.outage.rowWaiting", { computer: agentState.computer });
    subIconKind = 2;
    subIconColorHex = c.muted;
    subBodyText = label;
    if (!canRenderNative) {
      line = (
        <View style={styles.work}>
          <LineIcon name="clock" size={15} color={c.muted} variant="small" text={PREVIEW} />
          <Text
            variant="small"
            tone="muted"
            numberOfLines={1}
            maxFontSizeMultiplier={CONVO_MAX_SCALE}
            style={[PREVIEW, styles.shrink]}
          >
            {label}
          </Text>
        </View>
      );
    }
  } else if (agentLine && showAgentLine) {
    // Its own line, or the one picked for its run, in place of the last message while it works (a line kept with
    // `minutes` after the run ended doesn't hide its reply).
    label = agentLine.text;
    subIconKind = subtitleWorking ? 1 : 0;
    subIconColorHex = orbitHex;
    subLeadText = agentLine.text;
    subLeadColorHex = c.ink2;
    subLeadMedium = true;
    if (!canRenderNative) {
      line = (
        <View style={styles.work}>
          {subtitleWorking ? <PixelOrbit color={orbitColor} size={ORBIT} /> : null}
          <Text
            variant="small"
            tone="ink2"
            numberOfLines={1}
            maxFontSizeMultiplier={CONVO_MAX_SCALE}
            style={[PREVIEW, styles.em, styles.shrink]}
          >
            {agentLine.text}
          </Text>
        </View>
      );
    }
  } else if (subtitleWorking && r.kind !== "mission") {
    const doing = agentState?.kind === "working" ? workTitle(t, agentState.work) : "";
    label = doing ? t("mobile.homeNow.doingLabel", { what: doing }) : t("mobile.chats.working");
    subIconKind = 1;
    subIconColorHex = orbitHex;
    subLeadText = doing || t("mobile.chats.working");
    subLeadColorHex = liveInk;
    subLeadMedium = true;
    if (!canRenderNative) {
      line = (
        <View style={styles.work}>
          <PixelOrbit color={orbitColor} size={ORBIT} />
          <Text
            variant="small"
            tone="ink2"
            numberOfLines={1}
            maxFontSizeMultiplier={CONVO_MAX_SCALE}
            style={[PREVIEW, styles.em, styles.shrink, { color: liveInk }]}
          >
            {doing || t("mobile.chats.working")}
          </Text>
        </View>
      );
    }
  } else {
    const last = lastText(r.last);
    const text =
      r.kind === "channel" ? last.text || r.topic || t("mobile.chats.channelEmpty") : r.last ? last.text : introLine();
    // In a DM the other side's own words need no "Ada:" before them (the row is already Ada's).
    const theirs = r.kind === "dm" && r.last?.author?.type === r.with.type && r.last.author.id === r.with.id;
    const lead = theirs ? "" : last.who;
    label = lead ? `${lead}: ${text}` : text;
    subLeadText = text && lead ? `${lead}: ` : null;
    subLeadColorHex = c.ink2;
    subBodyText = text || null;
    if (!canRenderNative) {
      // One quiet line, the same tone read or unread (the bold name, the green time and the count say what is new);
      // who wrote it a shade nearer the ink, never heavier than the words. A last message with no words to show (a voice
      // message an older server sends bare) leaves no empty line under the name: the name sits in the row's middle.
      line = !text ? null : (
        <Text variant="small" tone="muted" numberOfLines={1} maxFontSizeMultiplier={CONVO_MAX_SCALE} style={PREVIEW}>
          {lead ? (
            <Text variant="small" tone="ink2" maxFontSizeMultiplier={CONVO_MAX_SCALE} style={PREVIEW}>
              {`${lead}: `}
            </Text>
          ) : null}
          {text}
        </Text>
      );
    }
  }
  // What the row says at its right (the owner's reference of 4 December 2026): the action waiting on you, why it
  // stopped, how far its planned work is, or "OK"; only from what the app knows (`rowStatus`).
  const statusLine = agentShown?.status?.status ?? null;
  const status = agentDm
    ? rowStatus({
        state: agentState ?? undefined,
        limited: r.kind === "dm" && stoppedByLimit(aiLimits).has(r.with.id),
        line:
          agentShown?.work?.state === "outage"
            ? { by: "auto", kind: "provider_down", text: null, quota: agentShown.work.quota }
            : statusLine
              ? { by: statusLine.by, kind: statusLine.kind, text: statusLine.text, quota: statusLine.quota }
              : null,
        working: Boolean(agentShown?.status?.working ?? r.working),
      })
    : null;
  let pausedTagText: string | null = null;
  if (status?.kind === "action") {
    // The line says it waits on you, quietly; the button at the right is the action itself.
    const waits = t(`mobile.homeNow.rowWaitLine.${status.wait}`);
    label = [waits, agentState?.kind === "waiting" ? agentState.title : null].filter(Boolean).join(" · ");
    subIconKind = 0;
    subLeadText = null;
    subBodyText = waits;
    subBodyColorHex = c.muted;
    if (!canRenderNative) {
      line = (
        <Text variant="small" tone="muted" numberOfLines={1} maxFontSizeMultiplier={CONVO_MAX_SCALE} style={PREVIEW}>
          {waits}
        </Text>
      );
    }
  } else if (status?.kind === "paused") {
    label = pausedWords(t, status.reason, status.computer);
    pausedTagText = label;
    // The tag stands at the row's right, whole: it says why nothing comes.
    line = null;
  } else if (status?.kind === "ok" && statusLine?.text) {
    label = statusLine.text;
    subIconKind = 0;
    subLeadText = null;
    subBodyText = statusLine.text;
    subBodyColorHex = c.muted;
    if (!canRenderNative) {
      line = (
        <Text variant="small" tone="muted" numberOfLines={1} maxFontSizeMultiplier={CONVO_MAX_SCALE} style={PREVIEW}>
          {statusLine.text}
        </Text>
      );
    }
  }
  if (r.kind === "thread" && r.closed) label = `${t("mobile.chats.closed")}, ${label}`;

  // An agent's action, its progress and why it stopped stand where its time does: one thing at a row's right.
  const statusSaid = status?.kind === "action" || status?.kind === "progress" || status?.kind === "paused";
  const shortAt = r.at ? when.short(r.at) : null;
  const timeDisplay = statusSaid ? null : (meta ?? shortAt);
  const a11y = [
    name,
    meta ?? null,
    presenceWord,
    personShown?.status?.text ?? null,
    placeLine,
    label,
    shortAt,
    r.unread > 0 ? t("mobile.chats.unreadLabel", { count: r.unread }) : null,
    mention ? t("shell.unreadMentions", { count: badge }) : null,
    pinned ? t("sidebarPins.pinned") : null,
    lines?.kind === "mission" && badge > 0
      ? t("mobile.tabs.withCount", { label: t("mobile.home.waiting"), count: badge })
      : null,
  ]
    .filter(Boolean)
    .join(", ");

  if (canRenderNative && NativeChatRowView) {
    const height = nativeRowHeight({ shape: convo, hasOver: Boolean(placeLine), convoScale: scales.convoScale });
    const isLight = scheme === "light";
    const nativeAvatar = resolveNativeRowAvatar({
      row: r,
      name,
      dir,
      scheme,
      colors: c,
      working,
      away,
      waitingOnMe,
      agentShown,
    });
    const badgeStr = badge > 0 ? (badge > 99 ? `${formatInt(language, 99)}+` : formatInt(language, badge)) : null;
    const rawPresence =
      r.kind === "dm"
        ? ((agentDm ? agentShown?.presence : personShown?.presence) as BadgePresence | undefined)
        : undefined;
    const presenceColor =
      rawPresence && rawPresence !== "offline" && rawPresence !== "hidden"
        ? cachedArgb(
            rawPresence === "online"
              ? isLight
                ? "#5AA800"
                : "#9CFA05"
              : badgeFills(rawPresence, scheme === "dark", c.bg).base,
          )
        : 0;
    const actionLabelText =
      status?.kind === "action"
        ? `${
            status.label ??
            t(
              status.wait === "question"
                ? "mobile.activityNow.answer"
                : status.wait === "mission"
                  ? "mobile.activityNow.review"
                  : "mobile.activityNow.kind.approval",
            )
          } \u2197`
        : null;
    const actionLook = status?.kind === "action" ? glassLook(scheme, "clear", simple) : null;
    const trailingKind =
      status?.kind === "action" ? 1 : status?.kind === "progress" ? 2 : status?.kind === "ok" ? 3 : 0;
    const trailingColorHex = status?.kind === "progress" ? orbitHex : liveInk;
    const trailingText =
      trailingKind === 1
        ? actionLabelText
        : trailingKind === 2 && status?.kind === "progress"
          ? `${status.percent}%`
          : trailingKind === 3
            ? t("mobile.chats.ok")
            : null;
    const pausedArgb = cachedArgb(dbTokens(scheme).atencao);
    return (
      <NativeChatRowView
        style={{ height, width: "100%" }}
        shape={convo}
        title={name}
        titleColor={cachedArgb(c.ink)}
        unread={r.unread > 0}
        timeText={timeDisplay}
        timeColor={cachedArgb(r.unread > 0 ? liveInk : c.faint)}
        pinned={pinned}
        freshDot={fresh && badge === 0}
        overText={placeLine}
        overColor={cachedArgb(c.faint)}
        subIconKind={subIconKind}
        subIconColor={cachedArgb(subIconColorHex)}
        subLead={subLeadText}
        subLeadColor={cachedArgb(subLeadColorHex)}
        subLeadMedium={subLeadMedium}
        subText={subBodyText}
        subColor={cachedArgb(subBodyColorHex)}
        pausedTagText={pausedTagText}
        pausedColor={pausedArgb}
        trailingKind={trailingKind}
        trailingText={trailingText}
        trailingColor={cachedArgb(trailingColorHex)}
        trailingPercent={status?.kind === "progress" ? status.percent : 0}
        actionBgColor={actionLook ? cachedArgb(actionLook.solid) : 0}
        actionTopRimColor={actionLook ? cachedArgb(actionLook.rim.borderTopColor) : 0}
        actionBottomRimColor={actionLook ? cachedArgb(actionLook.rim.borderBottomColor) : 0}
        actionTextColor={actionLook ? cachedArgb(actionLook.ink) : 0}
        avatarKind={nativeAvatar.avatarKind}
        avatarSize={nativeAvatar.avatarSize}
        avatarUri={nativeAvatar.avatarUri}
        avatarCookie={nativeAvatar.avatarCookie}
        avatarText={nativeAvatar.avatarText}
        avatarFgColor={nativeAvatar.avatarFgColor}
        avatarBgStart={nativeAvatar.avatarBgStart}
        avatarBgEnd={nativeAvatar.avatarBgEnd}
        avatarCorner={nativeAvatar.avatarCorner}
        avatarBorderColor={nativeAvatar.avatarBorderColor}
        badgeText={badgeStr}
        badgeMention={mention}
        presenceColor={presenceColor}
        presenceRingColor={cachedArgb(c.bg)}
        presenceInset={nativeAvatar.presenceInset}
        presenceTopCorner={nativeAvatar.presenceTopCorner}
        trackColor={cachedArgb(c.line)}
        rippleColor={cachedArgb(scheme === "dark" ? "rgba(255, 255, 255, 0.08)" : "rgba(0, 0, 0, 0.06)")}
        isLight={isLight}
        convoTextScale={scales.convoScale}
        chromeTextScale={scales.chromeScale}
        longClickable={Boolean(onHold)}
        a11yLabel={a11y}
        onRowPress={open}
        onRowPressIn={warm}
        onRowLongPress={onHold ? () => onHold(r) : undefined}
        onRowActionPress={(() => {
          const actionHref = status?.kind === "action" ? status.href : null;
          return actionHref ? () => router.push(actionHref) : open;
        })()}
      />
    );
  }

  const leading =
    r.kind === "dm" || r.kind === "channel" ? (
      <RowFace row={r} live={live} mode={away ? "sleep" : working ? "run" : "idle"} asking={waitingOnMe} />
    ) : r.kind === "mission" && r.mission ? (
      <AgentFace
        agentId={r.mission.agentId}
        channelId={r.channelId}
        size={avatar - 2}
        mode={working ? "run" : "idle"}
        live={live}
      />
    ) : (
      <Face who={r.face} channelId={r.channelId} size={r.face.type === "agent" ? avatar - 2 : avatar} live={live} />
    );

  const said =
    status?.kind === "action" ? (
      <ActionPill
        label={
          status.label ??
          t(
            status.wait === "question"
              ? "mobile.activityNow.answer"
              : status.wait === "mission"
                ? "mobile.activityNow.review"
                : "mobile.activityNow.kind.approval",
          )
        }
        scheme={scheme}
        onPress={() => (status.href ? router.push(status.href) : open())}
      />
    ) : status?.kind === "progress" ? (
      <ProgressMeter
        percent={status.percent}
        color={botColor(agentLook(orbitAgent ? dir.agentById.get(orbitAgent) : undefined))}
        colors={c}
      />
    ) : status?.kind === "paused" && pausedTagText ? (
      <PausedTag text={pausedTagText} scheme={scheme} />
    ) : status?.kind === "ok" ? (
      <OkMark label={t("mobile.chats.ok")} scheme={scheme} />
    ) : null;
  const row = (press: () => void) => (
    <ListRow
      onPress={press}
      onPressIn={warm}
      {...(onHold && !peeks
        ? {
            onLongPress: () => onHold(r),
            delayLongPress: 380,
            accessibilityActions: [{ name: "menu", label: holdLabel ?? name }],
            onAccessibilityAction: (e: { nativeEvent: { actionName: string } }) => {
              if (e.nativeEvent.actionName === "menu") onHold(r);
            },
          }
        : {})}
      accessibilityRole="button"
      accessibilityLabel={a11y}
      convo={convo}
      {...(onPage ? { background: c.chosen, accessibilityState: { selected: true } } : {})}
      unread={r.unread > 0}
      leading={leading}
      title={name}
      time={timeDisplay}
      pinned={pinned}
      dot={fresh && badge === 0}
      over={
        // A closed thread isn't marked here: it goes to the end of its list, and screen readers hear it.
        placeLine ? (
          <Text variant="footnote" tone="faint" numberOfLines={1}>
            {placeLine}
          </Text>
        ) : null
      }
      sub={line}
      trailing={
        badge > 0 || said ? (
          <View style={styles.right}>
            {badge > 0 ? <UnreadPillView value={badge} mention={mention} scheme={scheme} language={language} /> : null}
            {said}
          </View>
        ) : null
      }
    />
  );
  if (!peeks || !peekHref) return row(open);
  // The menu's actions are asked for and drawn as the row is held (`useHeldMenu`), so they are the moment's.
  const actions = held ? (holdActions?.(r) ?? []) : [];
  return (
    <View onTouchStart={hold}>
      <Link href={peekHref} asChild>
        <Link.Trigger>
          {/* A row that starts a conversation keeps its own press; the link only serves its preview. */}
          <RowTrigger row={row} onOpen={onOpen} own={starts ? open : undefined} />
        </Link.Trigger>
        <Link.Preview />
        <Link.Menu>
          {starts && held ? (
            <Link.MenuAction icon="bubble.left" onPress={open}>
              {t("mobile.agent.talk")}
            </Link.MenuAction>
          ) : null}
          {actions.map((a) => (
            <Link.MenuAction key={a.key} icon={a.symbol} onPress={a.run}>
              {a.label}
            </Link.MenuAction>
          ))}
        </Link.Menu>
      </Link>
    </View>
  );
});

/** Resolves native Android avatar configuration cleanly from existing directories and disk/memory bitmap caches. */
function resolveNativeRowAvatar({
  row: r,
  name,
  dir,
  scheme,
  colors: c,
  working,
  away,
  waitingOnMe,
  agentShown,
}: {
  row: ConversationRow;
  name: string;
  dir: Directory;
  scheme: Scheme;
  colors: AppColors;
  working: boolean;
  away: boolean;
  waitingOnMe: boolean;
  agentShown: ReturnType<ChatsRowEnv["presenceOf"]["agent"]>;
}): {
  avatarKind: "bot" | "photo" | "initials" | "channel_hash";
  avatarSize: number;
  avatarUri: string | null;
  avatarCookie: string | null;
  avatarText: string | null;
  avatarFgColor: number;
  avatarBgStart: number;
  avatarBgEnd: number;
  avatarCorner: number;
  avatarBorderColor: number;
  presenceInset: number;
  presenceTopCorner: boolean;
} {
  const dark = scheme === "dark";
  const initialsFg = cachedArgb(dark ? "#efefec" : "#2a2a28");
  const initialsStart = cachedArgb(dark ? "#3a3a37" : "#e9e9e5");
  const initialsEnd = cachedArgb(dark ? "#2a2a28" : "#d4d4cf");
  const headers = rowAppHeaders();
  const cookieHeader = headers.Cookie ?? null;

  if (r.kind === "channel") {
    const src = r.icon ? photoSource(r.icon, serverUrl(), headers) : null;
    const sunken = cachedArgb(c.sunken);
    return {
      avatarKind: src ? "photo" : "channel_hash",
      avatarSize: CONVO_AVATAR,
      avatarUri: src?.uri ?? null,
      avatarCookie: src?.headers?.Cookie ?? cookieHeader,
      avatarText: "#",
      avatarFgColor: cachedArgb(c.muted),
      avatarBgStart: sunken,
      avatarBgEnd: sunken,
      avatarCorner: CONVO_AVATAR / 2,
      avatarBorderColor: cachedArgb(c.glassEdge),
      presenceInset: 0,
      presenceTopCorner: false,
    };
  }

  const isAgent =
    (r.kind === "dm" && r.with.type === "agent") ||
    r.kind === "mission" ||
    (r.kind === "thread" && r.face.type === "agent");
  if (isAgent) {
    const agentId = r.kind === "dm" ? r.with.id : r.kind === "mission" ? r.mission?.agentId : r.face.id;
    const avSize = r.kind === "dm" ? DIRECT_AVATAR : CONVO_AVATAR - 2;
    const look = agentLook(agentId ? dir.anyAgent(agentId) : undefined);
    if (look.photo) {
      const src = photoSource(look.photo, serverUrl(), headers);
      return {
        avatarKind: "photo",
        avatarSize: avSize,
        avatarUri: src?.uri ?? null,
        avatarCookie: src?.headers?.Cookie ?? cookieHeader,
        avatarText: personInitials(name),
        avatarFgColor: initialsFg,
        avatarBgStart: initialsStart,
        avatarBgEnd: initialsEnd,
        avatarCorner: Math.round(avSize * 0.3),
        avatarBorderColor: 0,
        presenceInset: 0,
        presenceTopCorner: wearsDougLogo(look),
      };
    }
    const mode = r.kind === "dm" && away ? "sleep" : working ? "run" : "idle";
    const status = r.kind === "dm" ? agentShown?.status?.status : undefined;
    const asleep = mode === "idle" && isOutOfOffice(status);
    const estado = resolveBotState({
      estado: r.kind === "dm" && waitingOnMe ? "pedindo" : undefined,
      mode: asleep ? "sleep" : mode,
      presence: r.kind === "dm" ? agentShown?.presence : undefined,
      asleep,
    });
    const spec = cachedKitFaceSpec(look);
    return {
      avatarKind: "bot",
      avatarSize: avSize,
      avatarUri: resolveAndroidBotAvatarPath(spec, estado, avSize, scheme === "light"),
      avatarCookie: null,
      avatarText: null,
      avatarFgColor: initialsFg,
      avatarBgStart: initialsStart,
      avatarBgEnd: initialsEnd,
      avatarCorner: 0,
      avatarBorderColor: 0,
      presenceInset: agentBadgeInset(look, avSize, false),
      presenceTopCorner: wearsDougLogo(look),
    };
  }

  const personId = r.kind === "dm" ? r.with.id : r.face.id;
  const member = personId ? dir.memberById.get(personId) : undefined;
  const rawUrl = member ? (member.avatarUrl ?? member.image) : null;
  const src = rawUrl ? photoSource(rawUrl, serverUrl(), headers) : null;
  const whoName = dir.nameOf(r.kind === "dm" ? r.with : r.face) || name;
  const personSize = r.kind === "dm" ? DIRECT_AVATAR : CONVO_AVATAR;
  return {
    avatarKind: src ? "photo" : "initials",
    avatarSize: personSize,
    avatarUri: src?.uri ?? null,
    avatarCookie: src?.headers?.Cookie ?? cookieHeader,
    avatarText: personInitials(whoName),
    avatarFgColor: initialsFg,
    avatarBgStart: initialsStart,
    avatarBgEnd: initialsEnd,
    avatarCorner: Math.round(personSize * 0.3),
    avatarBorderColor: 0,
    presenceInset: 0,
    presenceTopCorner: false,
  };
}

/**
 * The row under the link's trigger: the link's press opens the conversation, after the row's own `onOpen`; `own`
 * replaces it (a row that starts a conversation, whose link is only its preview).
 */
function RowTrigger({
  row,
  onOpen,
  own,
  onPress,
}: {
  row: (press: () => void) => ReactNode;
  onOpen?: (() => void) | undefined;
  own?: (() => void) | undefined;
  onPress?: () => void;
}) {
  return row(
    own ??
      (() => {
        onOpen?.();
        onPress?.();
      }),
  );
}

const styles = StyleSheet.create({
  shrink: { flexShrink: 1 },
  work: { flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 },
  em: { fontWeight: "500" },
  // How many wait, then what the row says of its agent, on one line at its right.
  right: { flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1, minWidth: 0 },
});

/** A word's first letter up ("esperando você" → "Esperando você"), as the line starts. */

/** Why an agent stopped, as its tag says it ("Em pausa · limite da IA"). */
export function pausedWords(
  t: (key: string, options?: Record<string, unknown>) => string,
  reason: PauseReason,
  computer?: string,
) {
  return reason === "computer"
    ? t("mobile.chats.paused.computer", { computer: computer ?? "" })
    : t(`mobile.chats.paused.${reason}`);
}

/** An agent that stopped: its reason in the attention's amber, a thin edge around it, in place of its last line. */
function PausedTag({ text, scheme }: { text: string; scheme: Scheme }) {
  const amber = dbTokens(scheme).atencao;
  return (
    <View style={[statusStyles.tag, { borderColor: `${amber}66`, backgroundColor: `${amber}14` }]}>
      <RNText
        numberOfLines={1}
        maxFontSizeMultiplier={CONVO_MAX_SCALE}
        style={[statusStyles.tagText, { color: amber }]}
      >
        {text}
      </RNText>
    </View>
  );
}

/**
 * What waits on you, as a small button at the row's right: its word and an arrow out ("Publicar ↗"), on the kit's clear
 * glass (its bevel, no shadow), a small control's 30 with the kit's corner (30% of it).
 */
function ActionPill({ label, scheme, onPress }: { label: string; scheme: Scheme; onPress: () => void }) {
  const simple = useSimpleMode();
  const glass = glassLook(scheme, "clear", simple);
  return (
    <PressScale
      to={0.94}
      fill={false}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={{ top: 7, bottom: 7, left: 6, right: 6 }}
    >
      <View style={[statusStyles.action, glassBox(glass, ACTION_RADIUS), { backgroundColor: glass.solid }]}>
        <RNText
          maxFontSizeMultiplier={CHROME_MAX_SCALE}
          numberOfLines={1}
          style={[statusStyles.actionText, { color: glass.ink }]}
        >
          {`${label} \u2197`}
        </RNText>
      </View>
    </PressScale>
  );
}

/** The action's height and corner: the kit's small control (the chips' 30), its corner 30% of it. */
const ACTION_H = 30;
const ACTION_RADIUS = 9;

/** Under this width (an iPad mini's column) the bar is half as long, so the row still says what is being done. */
const NARROW_ROW = 340;

/** How far a planned work is: a thin bar in the agent's color and its percent in mono. */
function ProgressMeter({ percent, color, colors: c }: { percent: number; color: string; colors: AppColors }) {
  const narrow = usePane().width < NARROW_ROW;
  return (
    <View style={statusStyles.progress} accessibilityLabel={`${percent}%`}>
      <View style={[statusStyles.track, narrow ? statusStyles.shortTrack : null, { backgroundColor: c.line }]}>
        <View style={[statusStyles.fill, { width: `${percent}%`, backgroundColor: color }]} />
      </View>
      <RNText maxFontSizeMultiplier={CHROME_MAX_SCALE} style={[statusStyles.mono, { color: c.muted }]}>
        {`${percent}%`}
      </RNText>
    </View>
  );
}

/** All is well: "OK" in mono, the brand's green as words. */
function OkMark({ label, scheme }: { label: string; scheme: Scheme }) {
  return (
    <RNText
      maxFontSizeMultiplier={CHROME_MAX_SCALE}
      style={[statusStyles.mono, statusStyles.ok, { color: glassInk(scheme).green }]}
    >
      {label}
    </RNText>
  );
}

const statusStyles = StyleSheet.create({
  tag: {
    flexShrink: 1,
    borderWidth: StyleSheet.hairlineWidth * 2,
    borderRadius: 7,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  tagText: { fontFamily: DB_FONTES.texto500, fontSize: 13, lineHeight: 17 },
  action: { height: ACTION_H, paddingHorizontal: 12, alignItems: "center", justifyContent: "center" },
  actionText: { fontFamily: DB_FONTES.texto600, fontSize: 13, lineHeight: 17 },
  progress: { flexDirection: "row", alignItems: "center", gap: 8 },
  track: { width: 56, height: 3, borderRadius: 2, overflow: "hidden" },
  shortTrack: { width: 28 },
  fill: { height: 3, borderRadius: 2 },
  mono: { fontFamily: DB_FONTES.codigo500, fontSize: 12, lineHeight: 16, fontVariant: ["tabular-nums"] },
  ok: { letterSpacing: 0.5 },
});

/**
 * How many are unread, the redesign's pill (`.n`): Inter 11 bold in a 19-point pill, the lime with near-black figures on
 * the dark stage, green glass with deep green figures on the light one; a mention keeps the red. Up to 99, then "99+".
 */
export function UnreadPill({ value, mention }: { value: number; mention: boolean }) {
  const { scheme } = useTheme();
  const { i18n } = useTranslation();
  return <UnreadPillView value={value} mention={mention} scheme={scheme} language={i18n.language} />;
}

function UnreadPillView({
  value,
  mention,
  scheme,
  language,
}: {
  value: number;
  mention: boolean;
  scheme: Scheme;
  language: string;
}) {
  const label = value > 99 ? `${formatInt(language, 99)}+` : formatInt(language, value);
  const simple = useSimpleMode();
  const surface = SIMPLE_SURFACES[scheme].own;
  const light = scheme === "light" && !mention && !simple;
  return (
    <View
      style={[
        pillStyles.pill,
        simple && { borderRadius: SIMPLE_LAYOUT.buttonRadius },
        mention
          ? { backgroundColor: TAB_BADGE.background }
          : simple
            ? { backgroundColor: surface.solid }
            : light
              ? pillStyles.lightRim
              : { backgroundColor: "#9CFA05" },
      ]}
    >
      {light ? (
        <LinearGradient
          pointerEvents="none"
          colors={LIGHT_PILL}
          locations={[0, 0.55, 1]}
          start={{ x: 0.1, y: 0 }}
          end={{ x: 0.9, y: 1 }}
          style={StyleSheet.absoluteFill}
        />
      ) : null}
      <RNText
        maxFontSizeMultiplier={CHROME_MAX_SCALE}
        style={[
          pillStyles.figure,
          { color: mention ? TAB_BADGE.text : simple ? surface.ink : light ? "#1F4A00" : "#0A0A0A" },
        ]}
      >
        {label}
      </RNText>
    </View>
  );
}

/** The light pill's green glass (`body.light .n`). */
const LIGHT_PILL = ["rgba(214, 255, 120, 0.62)", "rgba(156, 250, 5, 0.32)", "rgba(190, 255, 80, 0.5)"] as const;

const pillStyles = StyleSheet.create({
  pill: {
    minWidth: 19,
    height: 19,
    paddingHorizontal: 6,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  lightRim: { borderWidth: 1, borderColor: "rgba(255, 255, 255, 0.7)" },
  figure: { fontFamily: DB_FONTES.texto700, fontSize: 11, lineHeight: 13, fontVariant: ["tabular-nums"] },
});
