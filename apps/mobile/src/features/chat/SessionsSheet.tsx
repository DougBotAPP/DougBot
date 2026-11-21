import { keys } from "@dougbot/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Text as RNText, StyleSheet, View } from "react-native";
import { DB_FONTES } from "@/brand/tokens";
import { haptics, useTheme, useToast } from "@/ui";
import { GlassMenu, GlassMenuRow } from "@/ui/GlassMenu";
import { glassInk } from "@/ui/glass-look";
import { useWhen } from "../shared/hooks";
import { useSheet } from "../shared/SheetHost";
import {
  ALL_ID,
  type ChatSession,
  earlierSessions,
  fetchSessions,
  reopenSession,
  sessionStart,
  startSession,
} from "./sessions";

const sessionsKey = (orgId: string, channelId: string) => ["vidro", "sessions", orgId, channelId] as const;

/** A conversation's sessions (Nova sessão), and where its screen starts now: null shows the whole conversation. */
export function useChatSessions(orgId: string, channelId: string, enabled: boolean) {
  const query = useQuery({
    queryKey: sessionsKey(orgId, channelId),
    queryFn: () => fetchSessions(orgId, channelId),
    enabled,
    staleTime: 60_000,
  });
  return { view: query.data, start: enabled ? sessionStart(query.data?.sessions ?? []) : null };
}

/** The pencil: a fresh session, the screen empty, the conversation read again from the server. */
export function useNewSession(orgId: string, channelId: string) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: () => startSession(orgId, channelId),
    onSuccess: () => {
      haptics.success();
      void qc.invalidateQueries({ queryKey: sessionsKey(orgId, channelId) });
      void qc.invalidateQueries({ queryKey: keys.messages(orgId, channelId) });
    },
    onError: () => toast({ title: t("mobile.vidro.chat.sessionFailed"), icon: "x" }),
  });
}

/**
 * "Sessões anteriores" (the conversation's "···"): every earlier session, newest first, its title (or the day it
 * began) and its date; a tap reopens it to continue there.
 */
export function SessionsSheet({ orgId, channelId }: { orgId: string; channelId: string }) {
  const { t } = useTranslation();
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  const when = useWhen();
  const qc = useQueryClient();
  const sheet = useSheet();
  const toast = useToast();
  const view = useQuery({ queryKey: sessionsKey(orgId, channelId), queryFn: () => fetchSessions(orgId, channelId) });
  const reopen = useMutation({
    mutationFn: (s: ChatSession) => reopenSession(orgId, channelId, s.id, view.data?.local ?? true),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: sessionsKey(orgId, channelId) });
      void qc.invalidateQueries({ queryKey: keys.messages(orgId, channelId) });
      sheet.close();
    },
    onError: () => toast({ title: t("mobile.vidro.chat.sessionFailed"), icon: "x" }),
  });
  const earlier = earlierSessions(view.data?.sessions ?? []);
  const titleOf = (s: ChatSession) =>
    s.title ??
    (s.id === ALL_ID
      ? t("mobile.vidro.chat.wholeConversation")
      : t("mobile.vidro.chat.sessionFrom", { day: when.day(s.startedAt) }));
  return (
    <View style={styles.sheet}>
      <RNText accessibilityRole="header" style={[styles.title, { color: ink.ink }]}>
        {t("mobile.vidro.chat.earlierSessions")}
      </RNText>
      {earlier.length === 0 ? (
        <RNText style={[styles.empty, { color: ink.ink3 }]}>
          {view.isLoading ? t("mobile.vidro.chat.sessionsLoading") : t("mobile.vidro.chat.noEarlierSessions")}
        </RNText>
      ) : (
        <GlassMenu>
          {earlier.map((s) => (
            <GlassMenuRow
              key={s.id}
              icon="chat"
              label={titleOf(s)}
              {...(s.id === ALL_ID ? {} : { sub: `${when.day(s.startedAt)} · ${when.time(s.startedAt)}` })}
              disabled={reopen.isPending}
              onPress={() => reopen.mutate(s)}
            />
          ))}
        </GlassMenu>
      )}
      {view.data?.local ? (
        <RNText style={[styles.note, { color: ink.ink3 }]}>{t("mobile.vidro.chat.sessionsLocal")}</RNText>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  sheet: { gap: 12, paddingBottom: 8 },
  title: { fontFamily: DB_FONTES.titulo800, fontSize: 18, lineHeight: 24, letterSpacing: -0.4 },
  empty: { fontFamily: DB_FONTES.texto400, fontSize: 14, lineHeight: 20 },
  note: { fontFamily: DB_FONTES.texto400, fontSize: 12.5, lineHeight: 17 },
});
