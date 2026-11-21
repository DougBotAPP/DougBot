import { useQuery } from "@tanstack/react-query";
import { memo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, Text as RNText, StyleSheet, View } from "react-native";
import { DB_FONTES } from "@/brand/tokens";
import { routeMissing } from "@/lib/pending-api";
import { useOrg } from "@/providers/org";
import { Icon, useTheme } from "@/ui";
import { GlassCard } from "@/ui/GlassCard";
import { glassInk, glassLook } from "@/ui/glass-look";
import { callOver, type PhoneCallView, phoneCall } from "./api";

/** How often a call under way is read again. */
const LIVE_MS = 3000;

/**
 * A phone call in the conversation (the owner's addition to the redesign): who Doug is calling, where it stands
 * (calling, ringing, on the call, ended, didn't go through) and, once it ends, what was said, folded under one line.
 * Read again every few seconds while it goes on, never after. A server without the route shows nothing: Doug's own
 * words in the conversation tell how it went.
 */
export const PhoneCallCard = memo(function PhoneCallCard({ callId }: { callId: string }) {
  const { orgId } = useOrg();
  const query = useQuery<PhoneCallView>({
    queryKey: ["phone-call", orgId, callId],
    queryFn: () => phoneCall(orgId, callId),
    refetchInterval: (q) => (q.state.data && callOver(q.state.data.status) ? false : LIVE_MS),
    retry: (n, e) => !routeMissing(e) && n < 2,
  });
  if (!query.data) return null;
  return <CallCardView call={query.data} />;
});

export function CallCardView({ call }: { call: PhoneCallView }) {
  const { t } = useTranslation();
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  const [open, setOpen] = useState(false);
  const live = !callOver(call.status);
  const green = glassLook(scheme, "green");
  const who = call.name ? `${call.name} · ${call.to}` : call.to;
  const minutes = call.seconds ? Math.max(1, Math.round(call.seconds / 60)) : 0;
  return (
    <GlassCard radius={22} lit={live} style={styles.card}>
      <View style={styles.head}>
        <View
          style={[styles.mark, live ? { backgroundColor: green.fill[2] } : { borderWidth: 1, borderColor: ink.hair }]}
        >
          <Icon name="handset" size={18} color={live ? green.ink : ink.ink2} />
        </View>
        <View style={styles.words}>
          <RNText numberOfLines={1} style={[styles.title, { color: ink.ink }]}>
            {t("mobile.vidro.phone.to", { who })}
          </RNText>
          <RNText numberOfLines={1} style={[styles.line, { color: live ? ink.green : ink.ink3 }]}>
            {t(`mobile.vidro.phone.status.${call.status}`)}
            {minutes > 0 ? ` · ${t("mobile.vidro.phone.minutes", { count: minutes })}` : ""}
          </RNText>
        </View>
      </View>
      {call.purpose ? (
        <RNText numberOfLines={open ? undefined : 2} style={[styles.purpose, { color: ink.ink2 }]}>
          {call.purpose}
        </RNText>
      ) : null}
      {call.lines.length > 0 ? (
        <>
          <Pressable onPress={() => setOpen((o) => !o)} accessibilityRole="button" hitSlop={8}>
            <RNText style={[styles.toggle, { color: ink.ink2 }]}>
              {open ? t("mobile.vidro.phone.hideTranscript") : t("mobile.vidro.phone.showTranscript")}
            </RNText>
          </Pressable>
          {open ? (
            <View style={[styles.transcript, { borderTopColor: ink.hair }]}>
              {call.lines.map((l, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: a transcript's lines never move
                <RNText key={i} style={[styles.said, { color: ink.ink }]}>
                  <RNText style={[styles.saidWho, { color: l.who === "agent" ? ink.green : ink.ink3 }]}>
                    {l.who === "agent" ? t("mobile.vidro.phone.agent") : (call.name ?? t("mobile.vidro.phone.person"))}
                    {": "}
                  </RNText>
                  {l.text}
                </RNText>
              ))}
            </View>
          ) : null}
        </>
      ) : null}
    </GlassCard>
  );
}

const styles = StyleSheet.create({
  card: { padding: 12, gap: 8, marginTop: 8 },
  head: { flexDirection: "row", alignItems: "center", gap: 11 },
  mark: { width: 40, height: 40, borderRadius: 13, alignItems: "center", justifyContent: "center" },
  words: { flex: 1, minWidth: 0 },
  title: { fontFamily: DB_FONTES.texto600, fontSize: 14.5, lineHeight: 19 },
  line: { fontFamily: DB_FONTES.texto500, fontSize: 12.5, lineHeight: 17 },
  purpose: { fontFamily: DB_FONTES.texto400, fontSize: 13.5, lineHeight: 19 },
  toggle: { fontFamily: DB_FONTES.texto600, fontSize: 13 },
  transcript: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 8, gap: 6 },
  said: { fontFamily: DB_FONTES.texto400, fontSize: 13.5, lineHeight: 19 },
  saidWho: { fontFamily: DB_FONTES.texto600 },
});
