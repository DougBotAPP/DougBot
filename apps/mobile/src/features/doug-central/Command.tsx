import { useDispatchDougCentral, useDougCentralRoute } from "@dougbot/client";
import {
  type DougCentralSendResult,
  type DougCentralWorkspace,
  routeSelection,
} from "@dougbot/client/lib/doug-central";
import {
  type DougCentralTarget,
  dougCentralClientId,
  targetNeedsConfirm,
  targetOrgIds,
} from "@dougbot/client/lib/doug-central-view";
import type { Href } from "expo-router";
import { type RefObject, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import { Button, Composer, haptics, Icon, IconButton, PressScale, Text, useTheme, useToast } from "@/ui";
import { GlassCard } from "@/ui/GlassCard";
import { glassLook } from "@/ui/glass-look";
import { router } from "@/ui/navigation";
import { useLiveVoiceButton } from "../chat/useLiveVoiceButton";
import { chatHref } from "../links/logic";
import { useErrorToast } from "../shared/hooks";
import { DougFace } from "./DougMark";
import { voiceOrg, workspaceHref } from "./logic";
import { ConfirmSendSheet, MAX_DISPATCH, Notice, type PendingSend, TargetSheet } from "./Sheets";
import { codeText, dougName } from "./words";

/** What the last send reached: shown over the composer until closed. */
export interface DispatchShown {
  body: string;
  results: DougCentralSendResult[];
}

/**
 * The global command (docs/adr/doug-0212-doug-central.md §4, addendum of the phone): one field at the foot for every
 * Doug. "Automático" asks the server who it is for and the person confirms; one Doug sends at once; several or all
 * confirm first, each Doug getting only its own copy. The chip over the field says who receives and changes it; the
 * green button is live voice with the chosen Doug, through the app's own call.
 */
export function GlobalCommand({
  workspaces,
  onResults,
}: {
  workspaces: DougCentralWorkspace[];
  onResults: (shown: DispatchShown) => void;
}) {
  const { t } = useTranslation();
  const { colors, scheme } = useTheme();
  const toast = useToast();
  const failed = useErrorToast();
  const { orgId: here } = useOrg();
  const [target, setTarget] = useState<DougCentralTarget>({ mode: "auto" });
  const [pending, setPending] = useState<PendingSend | null>(null);
  const [picking, setPicking] = useState(false);
  const [prefill, setPrefill] = useState<{ text: string; at: number; replace: true } | null>(null);
  const route = useDougCentralRoute();
  const dispatch = useDispatchDougCentral();
  const workspaceById = useMemo(() => new Map(workspaces.map((w) => [w.orgId, w])), [workspaces]);
  const one = target.mode === "one" ? workspaceById.get(target.orgId) : undefined;
  // A send that didn't go gives the words back to the field, never lost.
  const giveBack = (body: string) => setPrefill({ text: body, at: Date.now(), replace: true });

  const send = (orgIds: string[], body: string, clientId: string) =>
    dispatch.mutate(
      { orgIds, body, clientId },
      {
        onSuccess: (results) => {
          haptics.success();
          setPending(null);
          onResults({ body, results });
        },
        onError: (error) => {
          failed(error);
          giveBack(body);
        },
      },
    );

  const onSend = (text: string) => {
    const body = text.trim();
    if (!body || dispatch.isPending || route.isPending) {
      if (body) giveBack(text);
      return;
    }
    haptics.light();
    const clientId = dougCentralClientId();
    if (!targetNeedsConfirm(target)) {
      const ids = targetOrgIds(target, workspaces);
      if (ids.length === 0) {
        toast({ title: t("dougCentral.chat.cantTalk"), icon: "info" });
        giveBack(text);
        return;
      }
      send(ids, body, clientId);
      return;
    }
    if (target.mode === "auto") {
      route.mutate(body, {
        onSuccess: (suggested) =>
          setPending({ body, clientId, route: suggested, picked: routeSelection(suggested, workspaces) }),
        onError: () => setPending({ body, clientId, route: null, picked: [] }),
      });
      return;
    }
    setPending({ body, clientId, route: null, picked: targetOrgIds(target, workspaces) });
  };

  // Live voice: in this workspace the call starts here; another's opens its Doug's conversation, where it starts.
  const hereVoice = useRef<(() => void) | null>(null);
  const hereCandidate = here ? workspaceById.get(here) : undefined;
  const hereDoug = hereCandidate?.doug?.dmChannelId ? hereCandidate : undefined;
  const voice = () => {
    const orgId = voiceOrg(target, workspaces);
    const w = orgId ? workspaceById.get(orgId) : undefined;
    if (!w) {
      toast({ title: t("dougCentral.composer.voicePick"), icon: "info" });
      setPicking(true);
      return;
    }
    const dm = w.doug?.dmChannelId;
    if (!dm || !(w.canTalk && w.state === "ok")) {
      toast({ title: t("dougCentral.chat.noDm"), icon: "info", lines: 2 });
      return;
    }
    if (w.orgId === here && hereVoice.current) hereVoice.current();
    else router.push(workspaceHref(w.orgId, chatHref(dm)) as Href);
  };

  const chip =
    target.mode === "auto"
      ? t("dougCentral.composer.auto")
      : target.mode === "all"
        ? t("dougCentral.composer.all")
        : target.mode === "one"
          ? (one?.name ?? t("dougCentral.composer.auto"))
          : target.orgIds.length > 0
            ? t("dougCentral.composer.severalCount", { count: target.orgIds.length })
            : t("dougCentral.composer.several");
  const look = glassLook(scheme, "plate");
  const banner = (
    <PressScale
      onPress={() => setPicking(true)}
      accessibilityRole="button"
      accessibilityLabel={`${t("dougCentral.composer.routeLabel")}: ${chip}`}
      hitSlop={6}
      style={[styles.chip, { backgroundColor: look.solid, borderColor: colors.line }]}
      contentStyle={styles.chipIn}
    >
      {target.mode === "one" && one ? (
        <DougFace color={one.color} size={16} />
      ) : (
        <Icon name={target.mode === "auto" ? "sparkle" : "grid"} size={14} color={colors.ink2} />
      )}
      <Text variant="caption" numberOfLines={1} style={styles.chipText}>
        {chip}
      </Text>
      <Icon name="down" size={12} color={colors.muted} />
    </PressScale>
  );

  return (
    <>
      {hereDoug?.doug?.dmChannelId ? (
        <HereVoice
          channelId={hereDoug.doug.dmChannelId}
          name={dougName(hereDoug, t("dougCentral.dougFallback"))}
          agentId={hereDoug.doug.agentId}
          bind={hereVoice}
        />
      ) : null}
      <Composer
        placeholder={
          one
            ? t("dougCentral.composer.placeholderOne", { workspace: one.name })
            : t("dougCentral.composer.placeholder")
        }
        onSend={(text) => onSend(text)}
        banner={banner}
        prefill={prefill}
        draftKey="doug-central"
        liveVoice={{ label: t("dougCentral.composer.voice"), onPress: voice }}
      />
      <TargetSheet
        open={picking}
        target={target}
        workspaces={workspaces}
        onPick={setTarget}
        onClose={() => setPicking(false)}
      />
      <ConfirmSendSheet
        pending={pending}
        workspaces={workspaces}
        sending={dispatch.isPending}
        onChange={(picked) => pending && setPending({ ...pending, picked })}
        onCancel={() => {
          if (pending) giveBack(pending.body);
          setPending(null);
        }}
        onConfirm={() => {
          if (!pending) return;
          const ids = pending.picked.slice(0, MAX_DISPATCH);
          if (ids.length === 0) return;
          if (target.mode === "several") setTarget({ mode: "several", orgIds: ids });
          send(ids, pending.body, pending.clientId);
        }}
      />
    </>
  );
}

/** This workspace's live voice with its Doug: the conversation's own call (`useLiveVoiceButton`), started from here. */
function HereVoice({
  channelId,
  name,
  agentId,
  bind,
}: {
  channelId: string;
  name: string;
  agentId: string;
  bind: RefObject<(() => void) | null>;
}) {
  const live = useLiveVoiceButton(channelId, name, agentId);
  bind.current = live.onPress;
  return null;
}

/** What each Doug did with the last send: delivered or why not, and its conversation. */
export function DispatchResults({
  shown,
  workspaces,
  onOpenChat,
  onClose,
}: {
  shown: DispatchShown;
  workspaces: DougCentralWorkspace[];
  onOpenChat: (orgId: string) => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const workspaceById = useMemo(() => new Map(workspaces.map((w) => [w.orgId, w])), [workspaces]);
  return (
    <GlassCard radius={20} style={styles.results}>
      <View style={styles.resultsHead}>
        <Text variant="eyebrow" tone="muted" accessibilityRole="header" style={styles.grow}>
          {t("dougCentral.composer.results.title")}
        </Text>
        <IconButton small icon="x" label={t("dougCentral.composer.results.close")} onPress={onClose} />
      </View>
      <Text variant="callout" numberOfLines={4}>
        {shown.body}
      </Text>
      <Notice icon="lock" text={t("dougCentral.composer.results.isolation")} />
      <View style={styles.resultList} accessibilityLiveRegion="polite">
        {shown.results.map((r) => {
          const w = workspaceById.get(r.orgId);
          return (
            <View key={r.orgId} style={styles.result}>
              <DougFace color={w?.color} size={22} />
              <View style={styles.grow}>
                <Text variant="footnote" numberOfLines={1} style={styles.strong}>
                  {dougName(w, t("dougCentral.dougFallback"))}
                </Text>
                <Text variant="caption" tone={r.ok ? "muted" : "danger"} numberOfLines={2}>
                  {r.ok
                    ? `${w?.name ?? ""} · ${t("dougCentral.composer.results.sent")}`
                    : `${w?.name ?? ""} · ${t("dougCentral.composer.results.failed")} · ${codeText(t, r.code, i18n.language)}`}
                </Text>
              </View>
              {r.ok ? (
                <Button
                  variant="text"
                  size="sm"
                  label={t("dougCentral.composer.results.openChat")}
                  onPress={() => onOpenChat(r.orgId)}
                />
              ) : (
                <Icon name="info" size={16} color={colors.danger} />
              )}
            </View>
          );
        })}
      </View>
    </GlassCard>
  );
}

const styles = StyleSheet.create({
  chip: { alignSelf: "flex-start", height: 28, borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, maxWidth: 260 },
  chipIn: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 10 },
  chipText: { flexShrink: 1, fontWeight: "600" },
  results: { padding: 14, gap: 10 },
  resultsHead: { flexDirection: "row", alignItems: "center", gap: 8 },
  resultList: { gap: 10 },
  result: { flexDirection: "row", alignItems: "center", gap: 10 },
  grow: { flex: 1, minWidth: 0 },
  strong: { fontWeight: "600" },
});
