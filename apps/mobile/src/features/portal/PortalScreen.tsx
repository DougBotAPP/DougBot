import type { PortalClientSummary, PortalPipelineEntry } from "@dougbot/client";
import { isPortalOff, usePortalOverview, usePortalPipeline } from "@dougbot/client";
import { lowerFirst } from "@dougbot/client/lib/format";
import {
  isPortalProject,
  type PortalClientStatus,
  pipelineClients,
  pipelineNextPost,
  portalClientInitials,
  portalClientName,
  portalStatusWaits,
  portalWhen,
  sortPortalClients,
} from "@dougbot/client/lib/portal";
import { Image } from "expo-image";
import { useLocalSearchParams } from "expo-router";
import { memo, useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, RefreshControl, Text as RNText, StyleSheet, View } from "react-native";
import { DB_FONTES } from "@/brand/tokens";
import { Button, EmptyState, Icon, PULL_TINT, PullOrbit, SkeletonList, useTheme } from "@/ui";
import { DougLogo } from "@/ui/DougLogo";
import { GlassCard } from "@/ui/GlassCard";
import { glassInk } from "@/ui/glass-look";
import { router } from "@/ui/navigation";
import { usePane } from "@/ui/pane";
import { columnsIn } from "@/ui/pane-layout";
import { CHROME_MAX_SCALE } from "@/ui/type-scale";
import { matches } from "../search/logic";
import { useOrgId, usePullRefresh, useWhen } from "../shared/hooks";
import { usePersonPhoto } from "../shared/photo";
import { SheetHostProvider, useSheet } from "../shared/SheetHost";
import { RetryLine } from "../shared/TeamSkyEmpty";
import { useTabHeader } from "../shared/tabHeader";
import { TabScreen } from "../shell/TabScreen";
import { ClientEditSheet } from "./ClientEditSheet";
import { GlassChips, GlassLabel, ProgressRing } from "./glass-parts";
import { usePortalKnown, usePortalOn, usePortalRights, usePortalTurnedOff, usePortalWords } from "./hooks";
import { approvedShare, gestaoBoards, latestAnswers, statusLine, summaryStatus } from "./model";
import { NewBoardSheet } from "./NewBoardSheet";
import { PortalTurnedOff } from "./PortalTurnedOff";
import { openCard, openClient, openPost, PortalNotice } from "./parts";
import { shortWhen } from "./short-when";

type View3 = "clients" | "answers" | "scheduled";

/**
 * Portal (ADR 9001) as a tab, in the redesign (docs/adr/doug-0057-redesign-vidro-celular.md, rule 15): chips for the clients,
 * the answers the clients sent and what is scheduled; a glass card per client with its approved share as a ring, its
 * one most pressing line and a green count while something of theirs waits on the team, who waits first; then the
 * last client answer with "Responder". A card opens the client's board; for who may change the portal, a long press
 * (or a screen reader's action) opens the client's own sheet (`ClientEditSheet`). Where there is no
 * portal (the server has none, or an older one keeps it for another workspace: `portalHere`), "Em breve" (`PortalSoon`).
 */
export function PortalScreen() {
  return (
    <SheetHostProvider>
      <Clients />
    </SheetHostProvider>
  );
}

interface ClientCardItem {
  client: string;
  status: PortalClientStatus;
  summary: PortalClientSummary | undefined;
  next: string | null;
}

type PortalVirtualItem =
  | { kind: "clientRow"; key: string; items: ClientCardItem[] }
  | { kind: "projectsLabel"; key: "projects-label" }
  | { kind: "lastAnswer"; key: "last-answer"; entry: PortalPipelineEntry }
  | { kind: "answerRow"; key: string; entries: PortalPipelineEntry[] }
  | { kind: "scheduledRow"; key: string; entries: { entry: PortalPipelineEntry; when: string | null }[] };

function chunkBy<T>(items: readonly T[], size: number): T[][] {
  if (items.length === 0) return [];
  const n = Math.max(1, size);
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += n) out.push(items.slice(i, i + n));
  return out;
}

const portalVirtualKey = (item: PortalVirtualItem) => item.key;

function Clients() {
  const w = usePortalWords();
  const header = useTabHeader();
  const { t, i18n } = useTranslation();
  const orgId = useOrgId();
  const on = usePortalOn();
  const known = usePortalKnown();
  const turnedOff = usePortalTurnedOff();
  const overview = usePortalOverview(orgId, on);
  const pipeline = usePortalPipeline(orgId, on);
  const pull = usePullRefresh(() => Promise.all([overview.refetch(), pipeline.refetch()]));
  const off = (known && !on) || isPortalOff(overview.error);
  const clients = useMemo(() => overview.data?.clients ?? [], [overview.data?.clients]);
  const summaries = useMemo(() => new Map(clients.map((c) => [c.client, c])), [clients]);
  const entries = pipeline.data?.entries;
  const day = pipeline.data?.day;
  const [view, setView] = useState<View3>("clients");
  // Início's "Alterações" with several clients asking: only them, until "Ver todos".
  const { alteracoes } = useLocalSearchParams<{ alteracoes?: string }>();
  const { changes } = usePortalRights();
  const sheet = useSheet();
  const openEdit = useCallback((client: string) => sheet.open(<ClientEditSheet client={client} />), [sheet]);
  const edit = changes ? openEdit : undefined;
  // A new client or project, from the title's "+" and from the page with none yet.
  const make = changes && overview.data ? () => sheet.open(<NewBoardSheet />) : null;
  // A link kept after the changes were answered shows every client, never an empty list.
  const onlyAsking = useMemo(
    () => alteracoes === "1" && clients.some((c) => (summaries.get(c.client)?.counts.adjusting ?? 0) > 0),
    [alteracoes, clients, summaries],
  );
  // The pipeline knows what is late; until it answers, the overview's counts say the rest.
  const rows = useMemo(
    () =>
      entries
        ? pipelineClients(
            clients.map((c) => c.client),
            entries,
          ).map((r) => ({ client: r.client, status: r.status, own: r.entries as PortalPipelineEntry[] }))
        : sortPortalClients(clients).map((c) => ({ client: c.client, status: summaryStatus(c), own: null })),
    [clients, entries],
  );
  // Procurar in place: the clients whose name holds what is typed, and the posts whose title does.
  const [query, setQuery] = useState("");
  const shown = useMemo(() => {
    const base = onlyAsking ? rows.filter((r) => (summaries.get(r.client)?.counts.adjusting ?? 0) > 0) : rows;
    if (!query.trim()) return base;
    return base.filter((r) => matches(query, summaries.get(r.client)?.name, r.client));
  }, [onlyAsking, rows, summaries, query]);
  const allAnswers = useMemo(() => latestAnswers(entries ?? []), [entries]);
  const allScheduled = useMemo(() => (entries ?? []).filter((e) => e.stage === "scheduled"), [entries]);
  const boards = useMemo(() => gestaoBoards(shown, (client) => summaries.get(client)), [shown, summaries]);
  const answers = useMemo(() => {
    if (!query.trim()) return allAnswers;
    return allAnswers.filter(
      (e) => matches(query, summaries.get(e.client)?.name, e.client) || matches(query, e.title, e.note),
    );
  }, [allAnswers, query, summaries]);
  const scheduled = useMemo(() => {
    if (!query.trim()) return allScheduled;
    return allScheduled.filter(
      (e) => matches(query, summaries.get(e.client)?.name, e.client) || matches(query, e.title, e.note),
    );
  }, [allScheduled, query, summaries]);

  const paneRoom = usePane().width - 32;
  const columns = columnsIn(paneRoom, CLIENT_MIN, 10);
  const colWidth = columns > 1 ? Math.floor((paneRoom - 10 * (columns - 1)) / columns) : ("100%" as const);

  const ready = !off && known && !overview.isLoading && Boolean(overview.data) && clients.length > 0;
  const virtualItems = useMemo<PortalVirtualItem[]>(() => {
    if (!ready) return [];
    if (view === "answers") {
      if (!entries || answers.length === 0) return [];
      return chunkBy(answers, columns).map((chunk) => ({
        kind: "answerRow" as const,
        key: `a:${chunk.map((e) => `${e.kind}:${e.id}`).join(",")}`,
        entries: chunk,
      }));
    }
    if (view === "scheduled") {
      if (!entries || scheduled.length === 0) return [];
      return chunkBy(scheduled, columns).map((chunk) => ({
        kind: "scheduledRow" as const,
        key: `s:${chunk.map((e) => `${e.kind}:${e.id}`).join(",")}`,
        entries: chunk.map((e) => ({ entry: e, when: portalWhen(i18n.language, e.postOn) })),
      }));
    }
    const toCard = ({ client, status, own }: (typeof shown)[number]): ClientCardItem => {
      const summary = summaries.get(client);
      const next = own && day ? pipelineNextPost(own, day) : (summary?.next ?? null);
      return { client, status, summary, next: next ? shortWhen(i18n.language, next) : null };
    };
    const out: PortalVirtualItem[] = [];
    for (const chunk of chunkBy(boards.clients.map(toCard), columns)) {
      out.push({ kind: "clientRow", key: `c:${chunk.map((x) => x.client).join(",")}`, items: chunk });
    }
    if (boards.clients.length > 0 && boards.projects.length > 0) {
      out.push({ kind: "projectsLabel", key: "projects-label" });
    }
    for (const chunk of chunkBy(boards.projects.map(toCard), columns)) {
      out.push({ kind: "clientRow", key: `p:${chunk.map((x) => x.client).join(",")}`, items: chunk });
    }
    if (answers[0]) {
      out.push({ kind: "lastAnswer", key: "last-answer", entry: answers[0] });
    }
    return out;
  }, [ready, view, entries, answers, scheduled, boards, summaries, day, i18n.language, columns]);

  const renderVirtualItem = useCallback(
    ({ item }: { item: PortalVirtualItem }) => {
      switch (item.kind) {
        case "clientRow":
          return (
            <View style={styles.vRow}>
              {item.items.map((x) => (
                <View key={x.client} style={{ width: colWidth }}>
                  <ClientCard client={x.client} status={x.status} summary={x.summary} next={x.next} onEdit={edit} />
                </View>
              ))}
            </View>
          );
        case "projectsLabel":
          return (
            <View style={styles.vLabel}>
              <GlassLabel inset={16}>{t("lab.portal.projects")}</GlassLabel>
            </View>
          );
        case "lastAnswer":
          return (
            <View style={styles.vLastAnswer}>
              <GlassLabel inset={16}>{t("mobile.vidro.board.portal.lastAnswer")}</GlassLabel>
              <AnswerCard entry={item.entry} />
            </View>
          );
        case "answerRow":
          return (
            <View style={styles.vRow}>
              {item.entries.map((e) => (
                <View key={`${e.kind}:${e.id}`} style={{ width: colWidth }}>
                  <AnswerCard entry={e} />
                </View>
              ))}
            </View>
          );
        case "scheduledRow":
          return (
            <View style={styles.vRow}>
              {item.entries.map(({ entry: e, when }) => (
                <View key={`${e.kind}:${e.id}`} style={{ width: colWidth }}>
                  <EntryCard entry={e} when={when} />
                </View>
              ))}
            </View>
          );
      }
    },
    [colWidth, edit, t],
  );

  const virtualList = useMemo(
    () => ({
      data: virtualItems,
      keyExtractor: portalVirtualKey,
      renderItem: renderVirtualItem,
    }),
    [virtualItems, renderVirtualItem],
  );

  if (turnedOff)
    return (
      <TabScreen title={w.title} noSearch>
        <PortalTurnedOff />
      </TabScreen>
    );
  if (off) return <PortalSoon title={w.title} />;
  const chips = (
    <GlassChips
      value={view}
      onChange={(k) => setView(k as View3)}
      items={[
        { key: "clients", label: t(boards.chip.label), count: boards.chip.count },
        { key: "answers", label: t("mobile.vidro.board.portal.answers"), count: answers.length },
        { key: "scheduled", label: t("mobile.vidro.board.portal.scheduled") },
      ]}
    />
  );
  return (
    <TabScreen
      title={w.title}
      {...header}
      actions={
        make
          ? [{ icon: "plus", sf: "plus", label: t("portal.newBoard.label"), onPress: make }, ...header.actions]
          : header.actions
      }
      find={{ query, onQuery: setQuery }}
      refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} tintColor={PULL_TINT} />}
      pullMark={<PullOrbit refreshing={pull.refreshing} />}
      below={ready ? chips : null}
      virtualList={virtualList}
    >
      <View style={styles.in}>
        {!known || overview.isLoading ? (
          <SkeletonList rows={5} />
        ) : !overview.data ? (
          <RetryLine onRetry={() => void overview.refetch()} />
        ) : clients.length === 0 ? (
          <EmptyState
            size="page"
            agent
            title={t("portal.empty.clients")}
            subtitle={t(changes ? "portal.empty.clientsText" : "portal.empty.clientsViewer")}
            action={
              make ? <Button variant="primary" icon="plus" label={t("portal.newBoard.button")} onPress={make} /> : null
            }
          />
        ) : view === "answers" ? (
          <>
            <PortalNotice state={overview.data.state} />
            {!entries && pipeline.isLoading ? (
              <SkeletonList rows={4} />
            ) : !entries && pipeline.isError ? (
              <RetryLine onRetry={() => void pipeline.refetch()} />
            ) : answers.length === 0 ? (
              <EmptyLine text={t("mobile.vidro.board.portal.noAnswers")} />
            ) : null}
          </>
        ) : view === "scheduled" ? (
          <>
            <PortalNotice state={overview.data.state} />
            {!entries && pipeline.isLoading ? (
              <SkeletonList rows={4} />
            ) : !entries && pipeline.isError ? (
              <RetryLine onRetry={() => void pipeline.refetch()} />
            ) : scheduled.length === 0 ? (
              <EmptyLine text={t("mobile.vidro.board.portal.noScheduled")} />
            ) : null}
          </>
        ) : (
          <>
            <PortalNotice state={overview.data.state} />
            {/* Narrowed to who asked: the way back to every client, as the chip row's last word. */}
            {onlyAsking ? (
              <Pressable
                onPress={() => router.setParams({ alteracoes: undefined })}
                accessibilityRole="button"
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                style={({ pressed }) => [styles.seeAll, pressed ? styles.pressed : null]}
              >
                <SeeAll text={w.seeAllClients} />
              </Pressable>
            ) : null}
            {shown.length === 0 && query.trim() ? (
              <EmptyLine text={t("mobile.find.nothing", { q: query.trim() })} />
            ) : null}
          </>
        )}
      </View>
    </TabScreen>
  );
}

function SeeAll({ text }: { text: string }) {
  const { scheme } = useTheme();
  return <RNText style={[styles.seeAllWords, { color: glassInk(scheme).ink2 }]}>{text}</RNText>;
}

function EmptyLine({ text }: { text: string }) {
  const { scheme } = useTheme();
  return <RNText style={[styles.empty, { color: glassInk(scheme).ink3 }]}>{text}</RNText>;
}

/** "Em breve"'s pill: the lime tint under the green that reads as words (5:1 and more in both themes). */
const SOON_TINT = { dark: "rgba(156, 250, 5, 0.14)", light: "rgba(127, 216, 0, 0.16)" } as const;

/**
 * Gestão where there is no portal (a server with none, or an older one that kept it for one workspace): what
 * it will be, in one glass card with the Doug, then "Em breve". No data and nothing to press, so no search either, and
 * the tab carries no dot (`placeItems`). The owner's decision, the same on the web through the shared `portalHere`.
 */
function PortalSoon({ title }: { title: string }) {
  const { t } = useTranslation();
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  const line = t("mobile.vidro.board.portal.soonLine");
  const soon = t("mobile.vidro.board.portal.soon");
  return (
    <TabScreen title={title} noSearch>
      <View style={styles.in}>
        <GlassCard radius={24} style={styles.soonCard}>
          <View accessible accessibilityLabel={`${line} ${soon}`} style={styles.soonBody}>
            <DougLogo size={56} />
            <RNText maxFontSizeMultiplier={1.4} style={[styles.soonLine, { color: ink.ink }]}>
              {line}
            </RNText>
            <View style={[styles.soonTag, { backgroundColor: SOON_TINT[scheme === "dark" ? "dark" : "light"] }]}>
              <RNText maxFontSizeMultiplier={1.3} style={[styles.soonWord, { color: ink.green }]}>
                {soon}
              </RNText>
            </View>
          </View>
        </GlassCard>
      </View>
    </TabScreen>
  );
}

/**
 * A client on the Portal tab (`.cl`): its approved share as a ring, its name and its one most pressing line (with its
 * next post), and a green count while what it sent back waits on the team. A quiet client fades back. A press opens
 * its board, a long press its own sheet.
 */
const ClientCard = memo(function ClientCard({
  client,
  status,
  summary,
  next,
  onEdit,
}: {
  client: string;
  status: PortalClientStatus;
  summary: PortalClientSummary | undefined;
  next: string | null;
  /** Opens the client's own sheet; absent for who may not change the portal. */
  onEdit: ((client: string) => void) | undefined;
}) {
  const w = usePortalWords();
  const { t } = useTranslation();
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  const name = summary?.name || portalClientName(client);
  const waits = portalStatusWaits(status);
  // One short line (the owner's call): "3 com o cliente · próximo 21/11 10h".
  // A project says so, first: it is no client (docs/adr/doug-0111).
  const project = summary && isPortalProject(summary) ? t("portalHome.project") : null;
  const line = [project, statusLine(w, status), next ? w.nextShort(next) : null].filter(Boolean).join(" · ");
  const share = approvedShare(summary);
  const asked = summary?.counts.adjusting ?? 0;
  return (
    <Pressable
      onPress={() => openClient(client)}
      onLongPress={onEdit ? () => onEdit(client) : undefined}
      accessibilityRole="button"
      accessibilityActions={onEdit ? [{ name: "edit", label: w.clientEdit.more(name) }] : undefined}
      onAccessibilityAction={(event) => {
        if (event.nativeEvent.actionName === "edit") onEdit?.(client);
      }}
      accessibilityLabel={[
        name,
        t("mobile.vidro.board.portal.approved", { percent: Math.round(share * 100) }),
        line,
        asked > 0 ? String(asked) : null,
      ]
        .filter(Boolean)
        .join(", ")}
      accessibilityHint={w.clientCard(name)}
      style={({ pressed }) => [status.kind === "idle" ? styles.idle : null, pressed ? styles.pressed : null]}
    >
      <GlassCard radius={22} style={styles.card}>
        {/* The client's logo in a glass tile (its initial without one), the approved share as a small ring at the end. */}
        <ClientTile client={client} logo={summary?.logo ?? null} />
        <View style={styles.cardWords}>
          <RNText numberOfLines={1} style={[styles.cardName, { color: ink.ink }]}>
            {name}
          </RNText>
          <RNText numberOfLines={1} style={[styles.cardLine, { color: waits ? ink.ink : ink.ink2 }]}>
            {line}
          </RNText>
        </View>
        {asked > 0 ? <GreenCount count={asked} /> : null}
        <ProgressRing share={share} />
      </GlassCard>
    </Pressable>
  );
});

/** A client's logo in a 46 glass tile, or its initial in clear glass when it has none or it fails to load. */
const ClientTile = memo(function ClientTile({ client, logo }: { client: string; logo: string | null }) {
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  const source = usePersonPhoto(logo);
  const [failed, setFailed] = useState(false);
  return (
    <GlassCard kind="clear" radius={14} style={styles.logoTile}>
      {source && !failed ? (
        <Image
          source={source}
          recyclingKey={logo ?? client}
          cachePolicy="memory-disk"
          contentFit="cover"
          onError={() => setFailed(true)}
          accessibilityIgnoresInvertColors
          style={styles.logoImage}
        />
      ) : (
        <RNText maxFontSizeMultiplier={CHROME_MAX_SCALE} style={[styles.logoInitial, { color: ink.ink }]}>
          {portalClientInitials(client).slice(0, 1)}
        </RNText>
      )}
    </GlassCard>
  );
});

/** The small green count of what waits (`.n`): solid lime in dark, green glass in light. */
export function GreenCount({ count }: { count: number }) {
  const { scheme } = useTheme();
  return (
    <View style={[styles.n, scheme === "dark" ? styles.nDark : styles.nLight]}>
      <RNText
        maxFontSizeMultiplier={CHROME_MAX_SCALE}
        style={[styles.nWord, { color: scheme === "dark" ? "#0A0A0A" : "#1F4A00" }]}
      >
        {count > 99 ? "99+" : String(count)}
      </RNText>
    </View>
  );
}

/** A client's answer (`.row2` with Responder): its words quoted, whose and when, and the way to answer it. */
const AnswerCard = memo(function AnswerCard({ entry }: { entry: PortalPipelineEntry }) {
  const { t, i18n } = useTranslation();
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  const when = useWhen();
  const open = () => (entry.kind === "card" ? openCard(entry.client, entry.id) : openPost(entry.client, entry.id));
  // Who, what kind of post and when (the mockups' "Ipê · carrossel · há 1 h"): the quote above is the client's words.
  const w = usePortalWords();
  const kind = w.types[entry.type as keyof typeof w.types];
  const sub = [
    portalClientName(entry.client),
    kind ? lowerFirst(kind, i18n.language) : null,
    when.short(new Date(entry.updatedAt).toISOString()),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <GlassCard radius={22} style={styles.answer}>
      <GlassCard kind="clear" radius={14} style={styles.thumb}>
        <Icon name="comment" size={20} color={ink.ink2} />
      </GlassCard>
      <View style={styles.cardWords}>
        <RNText numberOfLines={3} style={[styles.quote, { color: ink.ink }]}>{`“${entry.note ?? ""}”`}</RNText>
        <RNText numberOfLines={1} style={[styles.cardLine, { color: ink.ink3 }]}>
          {sub}
        </RNText>
      </View>
      <Button variant="secondary" size="sm" label={t("mobile.vidro.board.portal.answer")} onPress={open} />
    </GlassCard>
  );
});

/** A scheduled post: its title, client and day; a press opens it. */
const EntryCard = memo(function EntryCard({ entry, when }: { entry: PortalPipelineEntry; when: string | null }) {
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  const open = () => (entry.kind === "card" ? openCard(entry.client, entry.id) : openPost(entry.client, entry.id));
  const sub = [portalClientName(entry.client), when].filter(Boolean).join(" · ");
  return (
    <Pressable onPress={open} accessibilityRole="button" accessibilityLabel={`${entry.title}, ${sub}`}>
      <GlassCard radius={22} style={styles.answer}>
        <GlassCard kind="clear" radius={14} style={styles.thumb}>
          <Icon name="calendar" size={20} color={ink.ink2} />
        </GlassCard>
        <View style={styles.cardWords}>
          <RNText numberOfLines={2} style={[styles.cardName, { color: ink.ink }]}>
            {entry.title}
          </RNText>
          <RNText numberOfLines={1} style={[styles.cardLine, { color: ink.ink3 }]}>
            {sub}
          </RNText>
        </View>
        <Icon name="right" size={16} color={ink.ink3} />
      </GlassCard>
    </Pressable>
  );
});

/** A client's card beside another: its name, line, count and ring whole. */
const CLIENT_MIN = 330;

const styles = StyleSheet.create({
  in: { paddingHorizontal: 16, gap: 10 },
  vRow: { flexDirection: "row", gap: 10, paddingHorizontal: 16, marginTop: 10 },
  vLabel: { paddingHorizontal: 16, marginTop: 10 },
  vLastAnswer: { paddingHorizontal: 16, marginTop: 10 },
  seeAll: { alignSelf: "flex-start", paddingHorizontal: 6, paddingBottom: 2 },
  seeAllWords: { fontFamily: DB_FONTES.texto600, fontSize: 13 },
  empty: { fontFamily: DB_FONTES.texto400, fontSize: 14, textAlign: "center", paddingVertical: 32 },
  // A client as the mockup's `.cl`: 14 inside, the ring, the words, the count.
  card: { flexDirection: "row", alignItems: "center", gap: 12, padding: 14 },
  cardWords: { flex: 1, minWidth: 0, gap: 2 },
  logoTile: { width: 46, height: 46, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  logoImage: { position: "absolute", left: 0, top: 0, right: 0, bottom: 0 },
  logoInitial: { fontFamily: DB_FONTES.texto600, fontSize: 18 },
  cardName: { fontFamily: DB_FONTES.texto500, fontSize: 15, lineHeight: 20 },
  cardLine: { fontFamily: DB_FONTES.texto400, fontSize: 12.5, lineHeight: 17 },
  n: {
    minWidth: 19,
    height: 19,
    borderRadius: 10,
    paddingHorizontal: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  nDark: { backgroundColor: "#B4F53A" },
  nLight: { backgroundColor: "rgba(156, 250, 5, 0.55)", borderWidth: 1, borderColor: "#FFFFFF" },
  nWord: { fontFamily: DB_FONTES.texto700, fontSize: 11 },
  answer: { flexDirection: "row", alignItems: "center", gap: 12, padding: 12 },
  thumb: { width: 52, height: 52, alignItems: "center", justifyContent: "center" },
  quote: { fontFamily: DB_FONTES.texto600, fontSize: 15, lineHeight: 20 },
  idle: { opacity: 0.6 },
  pressed: { opacity: 0.7 },
  // "Em breve" (`PortalSoon`): 24 inside the card, its logo, line and pill 16 apart, centered as one thing.
  soonCard: { padding: 24 },
  soonBody: { alignItems: "center", gap: 16 },
  soonLine: { fontFamily: DB_FONTES.texto500, fontSize: 15, lineHeight: 22, textAlign: "center" },
  soonTag: { paddingHorizontal: 12, paddingVertical: 4, borderRadius: 999 },
  soonWord: { fontFamily: DB_FONTES.texto600, fontSize: 12.5, lineHeight: 17, letterSpacing: 0.2 },
});
