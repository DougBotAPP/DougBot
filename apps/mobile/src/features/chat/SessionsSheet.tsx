import { type DmTab, keys, useApi } from "@dougbot/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { memo, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Text as RNText, StyleSheet, View } from "react-native";
import { DB_FONTES } from "@/brand/tokens";
import { Button, haptics, useTheme, useToast } from "@/ui";
import { GlassMenu, GlassMenuRow } from "@/ui/GlassMenu";
import { glassInk } from "@/ui/glass-look";
import { openItemsOf, summaryLine } from "../sessions/session-summary";
import { useMeId, useWhen } from "../shared/hooks";
import { useSheet } from "../shared/SheetHost";
import {
  ALL_ID,
  type ChatSession,
  earlierRows,
  fetchSessions,
  reopenSession,
  type SessionSummary,
  sessionRefused,
  sessionStart,
  sessionTitle,
  startSession,
} from "./sessions";

const NO_SESSIONS: readonly ChatSession[] = [];

interface SessionRowModel {
  id: string;
  open?: string;
  title: string;
  sub?: string;
}

interface SessionRecapModel {
  id: string;
  title: string;
  summary: SessionSummary;
}

const sessionsKey = (orgId: string, channelId: string) => ["vidro", "sessions", orgId, channelId] as const;

/** A conversation's sessions (Nova sessão), and where its screen starts now: null shows the whole conversation. */
export function useChatSessions(orgId: string, channelId: string, enabled: boolean) {
  const api = useApi();
  const query = useQuery({
    queryKey: sessionsKey(orgId, channelId),
    queryFn: () => fetchSessions(api, orgId, channelId),
    enabled,
    staleTime: 60_000,
  });
  return {
    view: enabled ? query.data : undefined,
    start: enabled ? sessionStart(query.data?.sessions ?? []) : null,
    /** The server's current session (its stretches and held runs), null on the phone's own boundaries. */
    current: enabled ? (query.data?.current ?? null) : null,
  };
}

const NO_TABS: readonly DmTab[] = [];

/** The conversations open with an agent ("+" on a computer), its DM among them, once the list says it has any. */
export function useAgentTabs(orgId: string, baseId: string, agentId: string | null, has: boolean): readonly DmTab[] {
  const api = useApi();
  const meId = useMeId();
  const query = useQuery({
    queryKey: keys.dmTabs(orgId, meId ?? "", baseId),
    queryFn: () => api.dms.tabs?.(orgId, agentId ?? "") ?? { tabs: [] },
    enabled: has && Boolean(agentId),
    staleTime: 60_000,
  });
  return (has && query.data?.tabs) || NO_TABS;
}

/** The pencil: a fresh session, the screen empty, the conversation read again from the server. */
export function useNewSession(orgId: string, channelId: string, onStarted?: () => void) {
  const { t } = useTranslation();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: () => startSession(api, orgId, channelId),
    onSuccess: () => {
      haptics.success();
      void qc.invalidateQueries({ queryKey: sessionsKey(orgId, channelId) });
      void qc.invalidateQueries({ queryKey: keys.messages(orgId, channelId) });
      onStarted?.();
    },
    onError: (e) =>
      toast({
        title: sessionRefused(e) ? t("mobile.vidro.chat.sessionNotAllowed") : t("mobile.vidro.chat.sessionFailed"),
        icon: "x",
      }),
  });
}

/** Reopens an earlier session (or `FIRST_ID` / `ALL_ID` for the main conversation) and refreshes messages. */
export function useReopenSession(orgId: string, channelId: string, onReopened?: () => void) {
  const { t } = useTranslation();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: ({ id, local }: { id: string; local: boolean }) => reopenSession(api, orgId, channelId, id, local),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: sessionsKey(orgId, channelId) });
      void qc.invalidateQueries({ queryKey: keys.messages(orgId, channelId) });
      onReopened?.();
    },
    onError: () => toast({ title: t("mobile.vidro.chat.sessionFailed"), icon: "x" }),
  });
}

/**
 * "Sessões anteriores" (the conversation's "···"): every earlier session, newest first, its title (or the day it
 * began) and its date; a tap reopens it to continue there, or goes to it (`onOpen`) when it is one of the agent's other
 * conversations (`tabs`, opened on a computer). While they load, a quiet line; when they can't be read,
 * that, with "Tentar de novo" (never "no earlier sessions", never the older server's note). The note that only the
 * screen starts over shows only on a server from before sessions (`local`), where it is true.
 */
export function SessionsSheet({
  orgId,
  channelId,
  baseId,
  tabs,
  onOpen,
}: {
  orgId: string;
  /** The conversation on show: the DM or channel itself (`baseId`), or one of its tabs. */
  channelId: string;
  baseId: string;
  tabs: readonly DmTab[];
  onOpen: (channelId: string) => void;
}) {
  const { t } = useTranslation();
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  const when = useWhen();
  const sheet = useSheet();
  const api = useApi();
  const view = useQuery({
    queryKey: sessionsKey(orgId, baseId),
    queryFn: () => fetchSessions(api, orgId, baseId),
  });
  const goTo = useCallback(
    (id: string) => sheet.close(id === channelId ? undefined : () => onOpen(id)),
    [sheet, channelId, onOpen],
  );
  const reopen = useReopenSession(orgId, baseId, () => goTo(baseId));
  const reopenMutate = reopen.mutate;
  const viewLocal = view.data?.local;
  const hasViewData = Boolean(view.data);
  const handleSelect = useCallback(
    (id: string, open?: string) => {
      if (open) goTo(open);
      else if (viewLocal !== undefined) reopenMutate({ id, local: viewLocal });
    },
    [goTo, viewLocal, reopenMutate],
  );
  const { rows, recaps } = useMemo(() => {
    const earlier = earlierRows({ sessions: view.data?.sessions ?? NO_SESSIONS, tabs, baseId, channelId });
    const nextRows: SessionRowModel[] = [];
    const nextRecaps: SessionRecapModel[] = [];
    for (const s of earlier) {
      const named = sessionTitle(s);
      const day = s.id === ALL_ID ? "" : when.day(s.startedAt);
      const title =
        named ??
        (s.id === ALL_ID ? t("mobile.vidro.chat.wholeConversation") : t("mobile.vidro.chat.sessionFrom", { day }));
      const line = summaryLine(s.summary, 90);
      let sub: string | undefined;
      if (s.id !== ALL_ID) {
        const stamp = `${day} · ${when.time(s.startedAt)}`;
        const note =
          line ??
          (s.summary?.status === "pending"
            ? t("mobile.vidro.chat.sessionSummarizing")
            : s.summary?.status === "failed"
              ? t("mobile.vidro.chat.sessionSummaryFailed")
              : null);
        sub = note ? `${note} · ${stamp}` : stamp;
      }
      nextRows.push({
        id: s.id,
        ...(s.open !== undefined ? { open: s.open } : {}),
        title,
        ...(sub !== undefined ? { sub } : {}),
      });
      if (s.summary && line) {
        nextRecaps.push({ id: s.id, title, summary: s.summary });
      }
    }
    return { rows: nextRows, recaps: nextRecaps };
  }, [view.data?.sessions, tabs, baseId, channelId, when, t]);
  return (
    <View style={styles.sheet}>
      <RNText accessibilityRole="header" style={[styles.title, { color: ink.ink }]}>
        {t("mobile.vidro.chat.earlierSessions")}
      </RNText>
      {view.isError && !view.data ? (
        <View style={styles.failed}>
          <RNText style={[styles.empty, { color: ink.ink2 }]}>{t("mobile.vidro.chat.sessionsUnreadable")}</RNText>
          <Button
            variant="secondary"
            size="sm"
            label={t("mobile.common.retry")}
            onPress={() => void view.refetch()}
            loading={view.isFetching}
          />
        </View>
      ) : rows.length === 0 ? (
        <RNText style={[styles.empty, { color: ink.ink3 }]}>
          {view.isLoading ? t("mobile.vidro.chat.sessionsLoading") : t("mobile.vidro.chat.noEarlierSessions")}
        </RNText>
      ) : (
        <GlassMenu>
          {rows.map((s) => (
            <SessionRow
              key={s.id}
              id={s.id}
              {...(s.open !== undefined ? { open: s.open } : {})}
              title={s.title}
              {...(s.sub !== undefined ? { sub: s.sub } : {})}
              disabled={reopen.isPending || (!s.open && !hasViewData)}
              onSelect={handleSelect}
            />
          ))}
        </GlassMenu>
      )}
      {/* What each earlier session left, once its summary is written: what was decided, what is open, its files. */}
      {recaps.length > 0 ? (
        <View style={styles.recaps}>
          {recaps.map((r) => (
            <Recap key={r.id} title={r.title} summary={r.summary} />
          ))}
        </View>
      ) : null}
      {view.data?.local === true ? (
        <RNText style={[styles.note, { color: ink.ink3 }]}>{t("mobile.vidro.chat.sessionsLocal")}</RNText>
      ) : null}
    </View>
  );
}

const SessionRow = memo(function SessionRow({
  id,
  open,
  title,
  sub,
  disabled,
  onSelect,
}: {
  id: string;
  open?: string;
  title: string;
  sub?: string;
  disabled: boolean;
  onSelect: (id: string, open?: string) => void;
}) {
  const onPress = useCallback(() => onSelect(id, open), [onSelect, id, open]);
  return (
    <GlassMenuRow
      icon="chat"
      label={title}
      {...(sub !== undefined ? { sub } : {})}
      disabled={disabled}
      onPress={onPress}
    />
  );
});

/** One earlier session's recap: its title, then what was decided, what is still open and its files, a few of each. */
const Recap = memo(function Recap({ title, summary }: { title: string; summary: SessionSummary }) {
  const { t } = useTranslation();
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  const parts = useMemo(
    () =>
      [
        { label: t("mobile.vidro.chat.sessionDecided"), items: summary.decisions },
        { label: t("mobile.vidro.chat.sessionStillOpen"), items: openItemsOf(summary) },
        { label: t("mobile.vidro.chat.sessionFiles"), items: summary.files },
      ].filter((p) => p.items.length > 0),
    [t, summary],
  );
  if (parts.length === 0) return null;
  return (
    <View style={styles.recap}>
      <RNText numberOfLines={1} style={[styles.recapTitle, { color: ink.ink }]}>
        {title}
      </RNText>
      {parts.map((p) => (
        <RNText key={p.label} numberOfLines={3} style={[styles.recapLine, { color: ink.ink2 }]}>
          <RNText style={{ color: ink.ink }}>{p.label}: </RNText>
          {p.items.slice(0, RECAP_ITEMS).join(" · ")}
          {p.items.length > RECAP_ITEMS ? ` +${p.items.length - RECAP_ITEMS}` : ""}
        </RNText>
      ))}
    </View>
  );
});

/** How many of each part a recap names before "+N". */
const RECAP_ITEMS = 3;

const styles = StyleSheet.create({
  recaps: { gap: 12 },
  recap: { gap: 2 },
  recapTitle: { fontFamily: DB_FONTES.texto600, fontSize: 14, lineHeight: 19 },
  recapLine: { fontFamily: DB_FONTES.texto400, fontSize: 13, lineHeight: 18 },
  sheet: { gap: 12, paddingBottom: 8 },
  title: { fontFamily: DB_FONTES.titulo800, fontSize: 18, lineHeight: 24, letterSpacing: -0.4 },
  empty: { fontFamily: DB_FONTES.texto400, fontSize: 14, lineHeight: 20 },
  failed: { gap: 10, alignItems: "flex-start" },
  note: { fontFamily: DB_FONTES.texto400, fontSize: 12.5, lineHeight: 17 },
});
