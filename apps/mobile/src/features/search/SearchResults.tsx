import { type DirectMessage, type SearchHit, useChannels, useDms, useSearch } from "@dougbot/client";
import { frontOf } from "@dougbot/client/lib/dm-tabs";
import { previewBody, searchHitText } from "@dougbot/client/lib/message-body";
import { makesAgents } from "@dougbot/client/lib/permissions";
import { searchTerms } from "@dougbot/client/lib/search-filters";
import { alternativeLabel, useSearchChange } from "@dougbot/client/lib/search-recovery";
import { type ReactNode, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import { Button, EmptyState, SectionHeader, SkeletonList } from "@/ui";
import { router } from "@/ui/navigation";
import { useCreateAgent } from "../agents/elsewhere";
import { ChannelFace } from "../chats/ConversationRowView";
import { chatHref } from "../links/logic";
import { AgentFace, Face, FaceDirectoryProvider } from "../shared/Face";
import { useDirectory, useOrgId, useWhen } from "../shared/hooks";
import { previewOf } from "../shared/logic";
import { ActionList, Tile } from "../shared/parts";
import {
  filterResults,
  hitHref,
  isEmpty,
  SEARCH_KINDS,
  type SearchAction,
  type SearchFilter,
  searchCounts,
  searchResults,
} from "./logic";
import { MessageResults, RESULT_LEAD } from "./MessageResults";
import { SearchUndo } from "./SearchFilters";

const ACTION_ICON = { newConversation: "compose", newTask: "target", newAgent: "agent" } as const;
const EMPTY_HITS: SearchHit[] = [];
const EMPTY_DMS: DirectMessage[] = [];

/**
 * Busca, under the field of the search tab (the phone's ⌘K): the actions with no words, then the results grouped
 * (Conversas, Ações do time, Mensagens, Arquivos), each group's count on its header and the words looked for lit in
 * the lines. A message opens its conversation at that message; a file opens in the app's own viewer. While the
 * results come, rows of their shape stand in.
 */
export function SearchResults({
  q,
  filter = "all",
  onFilter,
}: {
  q: string;
  filter?: SearchFilter;
  onFilter?: (kind: SearchFilter) => void;
}) {
  const createAgent = useCreateAgent();
  const { t } = useTranslation();
  const orgId = useOrgId();
  const dir = useDirectory();
  const when = useWhen();
  const createsAgents = makesAgents(useOrg().org);
  const channels = useChannels(orgId);
  const dms = useDms(orgId);
  const hits = useSearch(orgId, q, SEARCH_KINDS);
  const labels = useMemo<Record<SearchAction, string>>(
    () => ({
      newConversation: t("mobile.find.action.newConversation"),
      newTask: t("mobile.find.action.newTask"),
      newAgent: t("mobile.find.action.newAgent"),
    }),
    [t],
  );
  const channelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const ch of channels.data ?? []) map.set(ch.id, ch.name);
    return map;
  }, [channels.data]);
  const memberChannels = useMemo(() => (channels.data ?? []).filter((x) => x.isMember), [channels.data]);
  const activeDms = dms.data ?? EMPTY_DMS;
  const activeHits = hits.isPlaceholderData || hits.isError ? EMPTY_HITS : (hits.data ?? EMPTY_HITS);
  const found = useMemo(
    () =>
      searchResults(q, {
        actionLabels: labels,
        agents: dir.agents,
        channels: memberChannels,
        dms: activeDms,
        hits: activeHits,
      }),
    [q, labels, dir.agents, memberChannels, activeDms, activeHits],
  );
  // "Novo agente" only for who may create one (ADR 0085).
  const allowed = useMemo(
    () => (createsAgents ? found : { ...found, actions: found.actions.filter((a) => a !== "newAgent") }),
    [createsAgents, found],
  );
  // A chip of the search in place keeps one kind (Conversas, Mensagens, Arquivos).
  const r = useMemo(() => filterResults(allowed, filter), [allowed, filter]);
  const kindChange = useSearchChange(orgId, q, filter, (kind) => onFilter?.(kind));
  // The phone's inline type filter is local. Count the same permitted rows that All will display.
  const alternatives =
    onFilter &&
    filter !== "all" &&
    !dir.loading &&
    channels.isSuccess &&
    dms.isSuccess &&
    hits.isSuccess &&
    !hits.isPlaceholderData &&
    hits.fetchStatus === "idle"
      ? searchCounts(allowed).all
      : 0;
  const runAction = (a: SearchAction) => {
    if (a === "newConversation") router.push("/new-chat");
    else if (a === "newAgent") createAgent();
    else router.navigate("/agents");
  };
  const channelName = useCallback((id: string | undefined) => (id ? channelById.get(id) : undefined), [channelById]);
  // The app's own viewer (a document, an image), never the browser.
  const openFile = (id: string) => router.push({ pathname: "/file/[id]", params: { id } });
  const pickHit = useCallback((hit: SearchHit) => router.push(hitHref(hit)), []);
  const words = Boolean(q.trim());
  const terms = useMemo(() => searchTerms(q), [q]);

  return (
    <FaceDirectoryProvider dir={dir}>
      <View>
        <View style={styles.res}>
          <SearchUndo undo={kindChange.undo} />
          {r.actions.length > 0 ? (
            <Group title={t("mobile.find.actions")}>
              <ActionList
                items={r.actions.map((a) => ({
                  key: a,
                  icon: ACTION_ICON[a],
                  label: labels[a],
                  onPress: () => runAction(a),
                }))}
              />
            </Group>
          ) : null}
          {words && r.agents.length + r.channels.length + r.dms.length > 0 ? (
            <Group title={t("mobile.find.conversations")} count={r.agents.length + r.channels.length + r.dms.length}>
              <ActionList
                items={[
                  ...r.agents.map((a) => ({
                    key: `a:${a.id}`,
                    leading: <AgentFace agentId={a.id} size={RESULT_LEAD} live={false} />,
                    label: a.name,
                    marks: terms,
                    oneLine: true,
                    ...(a.role ? { hint: a.role } : {}),
                    onPress: () => router.push(`/agent/${a.id}`),
                  })),
                  ...r.dms.map((d) => ({
                    key: `d:${d.channelId}`,
                    leading: <Face who={{ type: d.with.type, id: d.with.id }} size={RESULT_LEAD} live={false} />,
                    label: d.with.name,
                    marks: terms,
                    oneLine: true,
                    ...(d.lastMessage
                      ? {
                          hint: previewBody(
                            t,
                            previewOf(d.lastMessage.body),
                            d.lastMessage.meta ?? null,
                            d.lastMessage.mediaKind,
                          ),
                        }
                      : {}),
                    onPress: () => router.push(chatHref(frontOf(d).channelId)),
                  })),
                  ...r.channels.map((ch) => ({
                    key: `c:${ch.id}`,
                    leading: <ChannelFace channelId={ch.id} icon={ch.icon} size={RESULT_LEAD} />,
                    // Its name as the roster says it ("Café Aurora"), never the address's slug.
                    label: ch.displayName ?? `#${ch.name}`,
                    marks: terms,
                    oneLine: true,
                    ...(ch.topic ? { hint: ch.topic } : {}),
                    onPress: () => router.push(chatHref(ch.id)),
                  })),
                ]}
              />
            </Group>
          ) : null}
          {r.team.length > 0 ? (
            <Group title={t("searchPage.kinds.action")} count={r.team.length}>
              <ActionList
                items={r.team.map((h) => {
                  const channelId = h.channelIds[0] ?? "";
                  const where = channelName(channelId);
                  return {
                    key: h.sourceId,
                    leading: h.author ? (
                      <AgentFace agentId={h.author.id} size={RESULT_LEAD} live={false} />
                    ) : (
                      <Tile icon="reply" size={RESULT_LEAD} />
                    ),
                    label: previewOf(searchHitText(t, h) || h.title),
                    marks: terms,
                    hint: [
                      h.author?.name,
                      where ? t("mobile.chats.waitIn", { where: `#${where}` }) : null,
                      when.short(h.createdAt),
                    ]
                      .filter(Boolean)
                      .join(" · "),
                    onPress: () => router.push(chatHref(channelId)),
                  };
                })}
              />
            </Group>
          ) : null}
          {r.messages.length > 0 ? (
            <Group title={t("mobile.find.messages")} count={r.messages.length}>
              <MessageResults hits={r.messages} terms={terms} channelName={channelName} onPick={pickHit} />
            </Group>
          ) : null}
          {r.files.length > 0 ? (
            <Group title={t("mobile.find.files")} count={r.files.length}>
              <ActionList
                items={r.files.map((h) => {
                  const where = channelName(h.channelIds[0]);
                  return {
                    key: h.sourceId,
                    leading: <Tile icon="doc" size={RESULT_LEAD} />,
                    label: h.title || t("mobile.chat.file"),
                    marks: terms,
                    hint: [where ? t("mobile.chats.waitIn", { where: `#${where}` }) : null, when.short(h.createdAt)]
                      .filter(Boolean)
                      .join(" · "),
                    onPress: () => openFile(h.sourceId),
                  };
                })}
              />
            </Group>
          ) : null}
          {words && (hits.isLoading || hits.isPlaceholderData) ? <SkeletonList rows={3} /> : null}
          {words && isEmpty(r) && !hits.isFetching ? (
            <>
              <EmptyState size="inline" title={t("mobile.find.nothing", { q: q.trim() })} />
              {alternatives > 0 ? (
                <View style={styles.list}>
                  <Button
                    wide
                    variant="primary"
                    label={alternativeLabel(t, alternatives)}
                    onPress={() => kindChange.apply("all")}
                  />
                </View>
              ) : null}
            </>
          ) : null}
        </View>
      </View>
    </FaceDirectoryProvider>
  );
}

/** A group of results under the app's section header, with how many it holds, said once; the list at the 16 margin. */
function Group({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <View>
      <SectionHeader title={title} {...(count !== undefined ? { count } : {})} />
      <View style={styles.list}>{children}</View>
    </View>
  );
}

const styles = StyleSheet.create({
  res: { paddingTop: 2 },
  list: { paddingHorizontal: 16 },
});
