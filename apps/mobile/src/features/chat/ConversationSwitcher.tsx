import { previewBody } from "@dougbot/client/lib/message-body";
import { isPersonal } from "@dougbot/client/lib/workspace-mode";
import { startTransition, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import { Count, GroupedHeader, GroupedList, GroupedRow, SearchField, Text } from "@/ui";
import { type ConversationRow, opensAt, rowName } from "../chats/logic";
import { fold } from "../search/logic";
import { AgentFace, Face } from "../shared/Face";
import { useDirectory } from "../shared/hooks";
import { SheetTitle } from "../shared/PromptForm";
import { Tile } from "../shared/parts";
import { useConversations } from "../shared/queries";

/** Rows drawn as the sheet opens: more than it shows at its height. */
const FIRST_ROWS = 10;

type Conversation = Extract<ConversationRow, { kind: "dm" | "channel" }>;

type PreparedConversation = {
  row: Conversation;
  name: string;
  haystack: string;
  sub: string | undefined;
  group: "agents" | "channels" | "people";
};

/** Pre-folded search haystack separated by NUL so a query never matches across the name/role boundary. */
function switcherHaystack(name: string, role?: string | null): string {
  const foldedName = fold(name);
  const foldedRole = role ? fold(role) : "";
  return foldedRole ? `${foldedName}\0${foldedRole}` : foldedName;
}

/**
 * "Trocar de conversa", the sheet that holding the conversation's pill opens: every DM and channel, newest first
 * within Agentes, Canais and Pessoas, with a search on top. The current one has a check; the others their unread
 * count. A tap picks (`onPick`); the screen swaps the conversation in place. A personal workspace's channels are its
 * group conversations (ADR 0159).
 */
export function ConversationSwitcher({
  channelId,
  onPick,
}: {
  channelId: string;
  onPick: (channelId: string) => void;
}) {
  const { t } = useTranslation();
  const dir = useDirectory();
  const { org } = useOrg();
  const { rows } = useConversations();
  const [q, setQ] = useState("");
  const channelsLabel = isPersonal(org) ? t("shell.channelsPersonal") : t("mobile.chat.switchChannels");

  const prepared = useMemo<PreparedConversation[]>(() => {
    const out: PreparedConversation[] = [];
    for (const r of rows) {
      if (r.kind !== "dm" && r.kind !== "channel") continue;
      const isAgent = r.kind === "dm" && r.with.type === "agent";
      const role = isAgent ? (dir.agentById.get(r.with.id)?.role ?? null) : null;
      const name = rowName(r);
      const sub =
        r.kind === "dm" && r.working
          ? t("mobile.chat.switchWorking")
          : // A GIF or a sticker with no text says which (ADR 0091).
            r.last?.text || r.last?.mediaKind
            ? previewBody(t, r.last.text, r.last.meta ?? null, r.last.mediaKind)
            : (role ?? undefined);
      out.push({
        row: r,
        name,
        haystack: switcherHaystack(name, role),
        sub,
        group: isAgent ? "agents" : r.kind === "channel" ? "channels" : "people",
      });
    }
    return out;
  }, [rows, dir.agentById, t]);

  const groups = useMemo(() => {
    const needle = fold(q);
    const agents: PreparedConversation[] = [];
    const channels: PreparedConversation[] = [];
    const people: PreparedConversation[] = [];
    for (const item of prepared) {
      if (needle && !item.haystack.includes(needle)) continue;
      if (item.group === "agents") agents.push(item);
      else if (item.group === "channels") channels.push(item);
      else people.push(item);
    }
    return [
      { key: "agents", label: t("mobile.chat.switchAgents"), rows: agents },
      { key: "channels", label: channelsLabel, rows: channels },
      { key: "people", label: t("mobile.chat.switchPeople"), rows: people },
    ].filter((g) => g.rows.length > 0);
  }, [prepared, q, t, channelsLabel]);

  // The sheet rises over its first screen of rows; the rest come right after, in a transition.
  const [whole, setWhole] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => startTransition(() => setWhole(true)));
    return () => cancelAnimationFrame(frame);
  }, []);
  let room = whole ? Number.POSITIVE_INFINITY : FIRST_ROWS;
  const drawn = groups.flatMap((g) => {
    const now = g.rows.slice(0, room);
    room -= now.length;
    return now.length > 0 ? [{ ...g, rows: now }] : [];
  });

  // The sheets' rows (a face or a tile in the 32 column), as Novo's and the actions' sheets.
  const leading = (r: Conversation) =>
    r.kind === "channel" ? (
      <Tile icon="hash" size={30} />
    ) : r.with.type === "agent" ? (
      <AgentFace agentId={r.with.id} size={30} mode={r.working ? "run" : "idle"} live={false} />
    ) : (
      <Face who={{ type: r.with.type, id: r.with.id }} size={30} live={false} />
    );

  return (
    <>
      <SheetTitle title={t("mobile.chat.switchTitle")} />
      <SearchField value={q} onChangeText={setQ} placeholder={t("mobile.chat.switchSearch")} autoCorrect={false} />
      {groups.length === 0 ? (
        <Text variant="body" tone="muted" style={styles.empty}>
          {t("mobile.chat.switchNone")}
        </Text>
      ) : (
        drawn.map((g) => (
          <View key={g.key}>
            <GroupedHeader>{g.label}</GroupedHeader>
            <GroupedList animated={false}>
              {g.rows.map(({ row: r, name, sub }) => {
                const current = r.channelId === channelId;
                return (
                  <GroupedRow
                    key={r.key}
                    leading={leading(r)}
                    label={name}
                    {...(sub ? { sub } : {})}
                    {...(current
                      ? { checked: true }
                      : r.unread > 0
                        ? { valueLeading: <Count value={r.unread} max={99} inverted /> }
                        : {})}
                    onPress={() => onPick(current ? r.channelId : opensAt(r))}
                  />
                );
              })}
            </GroupedList>
          </View>
        ))
      )}
    </>
  );
}

const styles = StyleSheet.create({
  empty: { paddingVertical: 8 },
});
