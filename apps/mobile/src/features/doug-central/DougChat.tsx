import { type Message, useMe, useMessages, usePostMessage } from "@dougbot/client";
import type { DougCentralWorkspace } from "@dougbot/client/lib/doug-central";
import { dougCentralClientId, dougIsLive } from "@dougbot/client/lib/doug-central-view";
import { withoutStrayDirectives } from "@dougbot/ui/answer/cards";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { FlatList, ScrollView, StyleSheet, View } from "react-native";
import { useAppActive } from "@/lib/useAppActive";
import { useOrg } from "@/providers/org";
import { Button, Composer, haptics, PressScale, SkeletonList, Text, useTheme } from "@/ui";
import { GlassCard } from "@/ui/GlassCard";
import { glassLook } from "@/ui/glass-look";
import { MessageText } from "../chat/MessageText";
import { DougFace } from "./DougMark";
import { chatOpens, dougHex, shownInCentralChat } from "./logic";
import { Notice } from "./Sheets";
import { dougName } from "./words";

/** How often another workspace's conversation is read again: its live socket is that workspace's, not this one's. */
const POLL_MS = 5000;

/**
 * A Doug's conversation inside Doug Central (docs/adr/doug-0212-doug-central.md, addendum of the phone): over the list
 * on a phone (the screen's back closes it), beside it on a tablet lying down. At its top the bar of every Doug (each face in its color, the
 * workspace small under it) to go from one to another without leaving, and "Abrir workspace ↗"; under it that
 * workspace's real DM with its Doug, read and written there, never anywhere else.
 */
export function DougChat({
  workspace,
  workspaces,
  onSwitch,
  onOpenWorkspace,
}: {
  workspace: DougCentralWorkspace;
  workspaces: DougCentralWorkspace[];
  onSwitch: (orgId: string) => void;
  onOpenWorkspace: (orgId: string) => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const channelId = workspace.doug?.dmChannelId ?? null;
  return (
    <View style={styles.pane}>
      <View style={styles.top}>
        <MiniNav workspaces={workspaces} current={workspace.orgId} onSwitch={onSwitch} />
        <Button
          variant="text"
          size="sm"
          label={`${t("dougCentral.chat.openWorkspace")} ↗`}
          onPress={() => onOpenWorkspace(workspace.orgId)}
        />
      </View>
      <View style={[styles.rule, { backgroundColor: dougHex(workspace.color) }]} />
      {channelId && chatOpens(workspace) ? (
        <Conversation key={`${workspace.orgId}:${channelId}`} workspace={workspace} channelId={channelId} />
      ) : (
        <View style={styles.nothing}>
          <Notice icon="info" text={channelId ? t("dougCentral.chat.cantTalk") : t("dougCentral.chat.noDm")} />
          <Button
            variant="secondary"
            label={t("dougCentral.chat.openWorkspace")}
            onPress={() => onOpenWorkspace(workspace.orgId)}
          />
          <Text variant="caption" tone="muted" style={{ color: colors.muted }}>
            {workspace.name}
          </Text>
        </View>
      )}
    </View>
  );
}

/** Every Doug in a row, its face in its color and its workspace small under it: the conversation's own switch. */
function MiniNav({
  workspaces,
  current,
  onSwitch,
}: {
  workspaces: DougCentralWorkspace[];
  current: string;
  onSwitch: (orgId: string) => void;
}) {
  const { t } = useTranslation();
  const { colors, scheme } = useTheme();
  const card = glassLook(scheme, "card").solid;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={styles.grow}
      contentContainerStyle={styles.nav}
      accessibilityRole="tablist"
    >
      {workspaces.map((w) => {
        const on = w.orgId === current;
        return (
          <PressScale
            key={w.orgId}
            onPress={() => {
              if (on) return;
              haptics.selection();
              onSwitch(w.orgId);
            }}
            accessibilityRole="tab"
            accessibilityState={{ selected: on }}
            accessibilityLabel={t("dougCentral.chat.switchTo", { workspace: w.name })}
            style={[styles.navItem, on ? { borderColor: dougHex(w.color) } : { borderColor: "transparent" }]}
            contentStyle={styles.navIn}
          >
            <DougFace color={w.color} size={26} live={dougIsLive(w)} ring={card} />
            <Text
              numberOfLines={1}
              maxFontSizeMultiplier={1.3}
              style={[styles.navName, { color: on ? colors.ink : colors.muted }]}
            >
              {w.name}
            </Text>
          </PressScale>
        );
      })}
    </ScrollView>
  );
}

interface CentralRow {
  message: Message;
  body: string;
}

const DougMessageRow = memo(function DougMessageRow({
  message: m,
  body,
  mine,
  workspaceColor,
  agentName,
  youLabel,
  bubbleColor,
  cardColor,
}: {
  message: Message;
  body: string;
  mine: boolean;
  workspaceColor: DougCentralWorkspace["color"];
  agentName: string;
  youLabel: string;
  bubbleColor: string;
  cardColor: string;
}) {
  return mine ? (
    <View style={[styles.mine, { backgroundColor: bubbleColor }, m.local ? styles.local : null]}>
      <MessageText body={body} mine selectable={false} />
    </View>
  ) : (
    <GlassCard radius={18} style={styles.theirs}>
      <View style={styles.who}>
        <DougFace color={workspaceColor} size={20} ring={cardColor} />
        <Text variant="caption" style={styles.strong} numberOfLines={1}>
          {m.author.type === "agent" ? agentName : youLabel}
        </Text>
      </View>
      <MessageText body={body} selectable={false} />
    </GlassCard>
  );
});

function Conversation({ workspace, channelId }: { workspace: DougCentralWorkspace; channelId: string }) {
  const { t } = useTranslation();
  const { colors, scheme } = useTheme();
  const { orgId: here } = useOrg();
  const active = useAppActive();
  const me = useMe().data;
  const meId = me?.user.id ?? "";
  const messages = useMessages(workspace.orgId, channelId);
  const [failed, setFailed] = useState(false);
  const post = usePostMessage(workspace.orgId, channelId, {
    me: { id: meId },
    onFailed: () => setFailed(true),
  });
  const { refetch } = messages;
  // This workspace's socket brings its messages live; another's is read again every few seconds while active.
  useEffect(() => {
    if (!active || workspace.orgId === here) return;
    const timer = setInterval(() => void refetch(), POLL_MS);
    return () => clearInterval(timer);
  }, [active, workspace.orgId, here, refetch]);
  const cleanedCache = useRef(new Map<string, { raw: string; clean: string }>());
  const list = useMemo(() => {
    const raw = messages.data ?? [];
    const cache = cleanedCache.current;
    const out: CentralRow[] = [];
    for (const m of raw) {
      if (!shownInCentralChat(m)) continue;
      let body: string;
      if (m.author.type === "agent") {
        const hit = cache.get(m.id);
        if (hit && hit.raw === m.body) {
          body = hit.clean;
        } else {
          body = withoutStrayDirectives(m.body);
          if (cache.size >= 500) cache.clear();
          cache.set(m.id, { raw: m.body, clean: body });
        }
      } else {
        body = m.body;
      }
      out.push({ message: m, body });
    }
    return out.reverse();
  }, [messages.data]);
  const name = dougName(workspace, t("dougCentral.dougFallback"));
  const youLabel = t("dougCentral.chat.you");
  const canTalk = workspace.canTalk && workspace.state === "ok";
  const card = glassLook(scheme, "card").solid;
  const keyExtractor = useCallback((row: CentralRow) => row.message.id, []);
  const renderItem = useCallback(
    ({ item }: { item: CentralRow }) => (
      <DougMessageRow
        message={item.message}
        body={item.body}
        mine={item.message.author.type === "person" && item.message.author.id === meId}
        workspaceColor={workspace.color}
        agentName={name}
        youLabel={youLabel}
        bubbleColor={colors.bubble}
        cardColor={card}
      />
    ),
    [meId, workspace.color, name, youLabel, colors.bubble, card],
  );
  return (
    <View style={styles.grow}>
      {messages.isPending ? (
        <SkeletonList rows={3} />
      ) : messages.isError ? (
        <View style={styles.nothing}>
          <Notice icon="info" tone="danger" text={t("dougCentral.chat.loadFailed")} />
        </View>
      ) : list.length === 0 ? (
        <View style={styles.nothing}>
          <DougFace color={workspace.color} size={44} />
          <Text variant="footnote" tone="muted" style={styles.center}>
            {t("dougCentral.chat.empty")}
          </Text>
        </View>
      ) : (
        <FlatList
          inverted
          data={list}
          keyExtractor={keyExtractor}
          renderItem={renderItem}
          style={styles.grow}
          contentContainerStyle={styles.feed}
          keyboardShouldPersistTaps="handled"
          initialNumToRender={15}
          maxToRenderPerBatch={10}
          windowSize={5}
          accessibilityLiveRegion="polite"
        />
      )}
      {failed ? <Notice icon="info" tone="danger" text={t("dougCentral.chat.sendFailed")} /> : null}
      <View style={styles.composer}>
        {canTalk ? (
          <Composer
            placeholder={t("dougCentral.composer.placeholderOne", { workspace: workspace.name })}
            draftKey={`doug-central:${workspace.orgId}`}
            onSend={(text) => {
              const body = text.trim();
              if (!body) return;
              haptics.light();
              setFailed(false);
              post.mutate({ body, clientId: dougCentralClientId() });
            }}
          />
        ) : (
          <Notice icon="lock" text={t("dougCentral.chat.cantTalk")} />
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  pane: { flex: 1 },
  top: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 6 },
  rule: { height: 2, opacity: 0.6 },
  grow: { flex: 1, minWidth: 0 },
  nav: { gap: 4, alignItems: "center" },
  navItem: { borderRadius: 14, borderWidth: 1.5, width: 64 },
  navIn: { alignItems: "center", gap: 2, paddingVertical: 4, paddingHorizontal: 4 },
  navName: { fontSize: 10, lineHeight: 13, textAlign: "center" },
  nothing: { flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 24 },
  center: { textAlign: "center" },
  feed: { padding: 12, gap: 10 },
  mine: { alignSelf: "flex-end", maxWidth: "86%", borderRadius: 18, paddingHorizontal: 14, paddingVertical: 10 },
  local: { opacity: 0.6 },
  theirs: { alignSelf: "flex-start", maxWidth: "92%", paddingHorizontal: 14, paddingVertical: 10, gap: 6 },
  who: { flexDirection: "row", alignItems: "center", gap: 6 },
  strong: { fontWeight: "600" },
  composer: { paddingHorizontal: 8, paddingTop: 6 },
});
