import { useSetDougCentralColor } from "@dougbot/client";
import type { DougCentralWorkspace } from "@dougbot/client/lib/doug-central";
import { dougIsDimmed, dougIsLive, dougPulse } from "@dougbot/client/lib/doug-central-view";
import { DOUG_COLORS, type DougColor } from "@dougbot/ui/brand/doug-colors";
import { useTranslation } from "react-i18next";
import { ScrollView, StyleSheet, View } from "react-native";
import { haptics, Icon, PressScale, Text, useTheme, useToast } from "@/ui";
import { GlassCard } from "@/ui/GlassCard";
import { glassLook } from "@/ui/glass-look";
import { DougFace, DougId } from "./DougMark";
import type { CentralLayout } from "./layout";
import { TILE_GAP } from "./layout";
import { chatOpens, dougHex } from "./logic";
import { CentralSheet, SheetTitle, useKept } from "./Sheets";
import { dougName, pulseText } from "./words";

/**
 * Seus Dougs (docs/adr/doug-0212-doug-central.md, addendum of the phone): one card per workspace's Doug, its face in
 * the workspace's color with the presence dot while it works, its workspace small under it and what it has for the
 * person. On a phone a 2 × 2 grid for the thumb, a row that scrolls sideways past four; on a tablet four columns. A
 * press opens that Doug's conversation; a long press its actions (enter the workspace, change its color).
 */
export function Roster({
  workspaces,
  layout,
  chatting,
  onTalk,
  onActions,
}: {
  workspaces: DougCentralWorkspace[];
  layout: CentralLayout;
  /** The Doug whose conversation is open: its card is marked. */
  chatting: string | null;
  onTalk: (orgId: string) => void;
  onActions: (orgId: string) => void;
}) {
  const { t } = useTranslation();
  const tiles = workspaces.map((w) => (
    <DougTile
      key={w.orgId}
      w={w}
      width={layout.roster.tileWidth}
      chosen={chatting === w.orgId}
      onTalk={() => onTalk(w.orgId)}
      onActions={() => onActions(w.orgId)}
    />
  ));
  return (
    <View accessibilityLabel={t("dougCentral.roster.label")}>
      <Text variant="eyebrow" tone="muted" style={styles.label}>
        {t("dougCentral.yourDougs", { count: workspaces.length })}
      </Text>
      {layout.roster.scroll ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          // The row runs to the screen's edges, its first card on the page's line.
          style={{ marginHorizontal: -layout.gutter }}
          contentContainerStyle={[styles.row, { paddingHorizontal: layout.gutter }]}
        >
          {tiles}
        </ScrollView>
      ) : (
        <View style={styles.grid}>{tiles}</View>
      )}
    </View>
  );
}

function DougTile({
  w,
  width,
  chosen,
  onTalk,
  onActions,
}: {
  w: DougCentralWorkspace;
  width: number;
  chosen: boolean;
  onTalk: () => void;
  onActions: () => void;
}) {
  const { t } = useTranslation();
  const { colors, scheme } = useTheme();
  const card = glassLook(scheme, "card").solid;
  const pulse = dougPulse(w);
  const dim = dougIsDimmed(w);
  const name = dougName(w, t("dougCentral.dougFallback"));
  const opens = chatOpens(w);
  const pulseTone = pulse.kind === "decisions" ? colors.amber : colors.muted;
  return (
    <PressScale
      onPress={opens ? onTalk : onActions}
      onLongPress={() => {
        haptics.medium();
        onActions();
      }}
      delayLongPress={350}
      accessibilityRole="button"
      accessibilityLabel={`${name}, ${w.name}. ${pulseText(t, pulse)}`}
      accessibilityHint={t("dougCentral.roster.talk", { workspace: w.name })}
      accessibilityState={{ selected: chosen }}
      accessibilityActions={[
        { name: "activate", label: t("dougCentral.roster.talk", { workspace: w.name }) },
        { name: "longpress", label: t("dougCentral.roster.color") },
      ]}
      onAccessibilityAction={(e) => (e.nativeEvent.actionName === "longpress" ? onActions() : onTalk())}
      style={{ width }}
    >
      <GlassCard
        radius={18}
        style={[
          styles.tile,
          dim ? styles.dim : null,
          // The open conversation's Doug: its card ringed in its own color.
          chosen ? { borderColor: dougHex(w.color), borderWidth: 1.5 } : null,
        ]}
      >
        <DougId center color={w.color} name={name} workspace={w.name} size={24} live={dougIsLive(w)} ring={card} />
        <Text variant="caption" numberOfLines={1} style={[styles.pulse, { color: pulseTone }]}>
          {pulseText(t, pulse)}
        </Text>
      </GlassCard>
    </PressScale>
  );
}

/**
 * A Doug's actions, from a long press on its card: talk, enter its workspace, and its color in Doug Central (the
 * person's own choice, kept by the server: `useSetDougCentralColor`; "Padrão" gives the color back to the server's
 * rule that no two Dougs share one).
 */
export function DougActionsSheet({
  w: open,
  onClose,
  onTalk,
  onEnter,
}: {
  w: DougCentralWorkspace | null;
  onClose: () => void;
  onTalk: (orgId: string) => void;
  onEnter: (orgId: string) => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const toast = useToast();
  const setColor = useSetDougCentralColor();
  const pick = (orgId: string, color: DougColor | null) => {
    haptics.selection();
    setColor.mutate(
      { orgId, color },
      { onError: () => toast({ title: t("dougCentral.roster.colorFailed"), icon: "x" }) },
    );
  };
  const shown = useKept(open);
  const w = shown;
  const name = w ? dougName(w, t("dougCentral.dougFallback")) : "";
  return (
    <CentralSheet open={open !== null} onClose={onClose}>
      {w ? (
        <View style={styles.sheetBody}>
          <DougId color={w.color} name={name} workspace={w.name} size={28} />
          <View style={styles.actions}>
            {chatOpens(w) ? (
              <ActionRow
                icon="chat"
                label={t("dougCentral.roster.talk", { workspace: w.name })}
                onPress={() => {
                  onClose();
                  onTalk(w.orgId);
                }}
              />
            ) : null}
            <ActionRow
              icon="out"
              label={t("dougCentral.roster.enter", { workspace: w.name })}
              onPress={() => {
                onClose();
                onEnter(w.orgId);
              }}
            />
          </View>
          <SheetTitle title={t("dougCentral.roster.colorTitle")} />
          <View style={styles.swatches}>
            {DOUG_COLORS.map((c) => {
              const on = w.colorChosen && w.color === c;
              return (
                <PressScale
                  key={c}
                  onPress={() => pick(w.orgId, c)}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: on }}
                  accessibilityLabel={t(`dougCentral.roster.colors.${c}`)}
                  style={[styles.swatch, on ? { borderColor: colors.ink } : { borderColor: "transparent" }]}
                  contentStyle={styles.swatchIn}
                >
                  <DougFace color={c} size={36} />
                </PressScale>
              );
            })}
          </View>
          <PressScale
            onPress={() => pick(w.orgId, null)}
            accessibilityRole="radio"
            accessibilityState={{ selected: !w.colorChosen }}
            style={styles.defaultRow}
            contentStyle={styles.defaultIn}
          >
            <Icon name={w.colorChosen ? "circle" : "checkc"} size={18} color={colors.ink2} />
            <Text variant="callout">{t("dougCentral.roster.colorDefault")}</Text>
          </PressScale>
        </View>
      ) : null}
    </CentralSheet>
  );
}

function ActionRow({ icon, label, onPress }: { icon: "chat" | "out"; label: string; onPress: () => void }) {
  const { colors } = useTheme();
  return (
    <PressScale onPress={onPress} accessibilityRole="button" style={styles.actionRow} contentStyle={styles.actionIn}>
      <Icon name={icon} size={20} color={colors.ink2} />
      <Text variant="callout" numberOfLines={2} style={styles.actionText}>
        {label}
      </Text>
      <Icon name="chev" size={16} color={colors.faint} />
    </PressScale>
  );
}

const styles = StyleSheet.create({
  label: { marginBottom: 8 },
  grid: { flexDirection: "row", flexWrap: "wrap", gap: TILE_GAP },
  row: { gap: TILE_GAP },
  tile: { paddingVertical: 12, paddingHorizontal: 8, alignItems: "center", gap: 6, minHeight: 104 },
  // A Doug that can't act now (closed, unreadable) stays in its place, quieter, never hiding the others.
  dim: { opacity: 0.5 },
  pulse: { textAlign: "center" },
  sheetBody: { gap: 16, paddingTop: 4 },
  actions: { gap: 4 },
  actionRow: { minHeight: 46, borderRadius: 12 },
  actionIn: { flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 10 },
  actionText: { flex: 1 },
  swatches: { flexDirection: "row", flexWrap: "wrap", gap: 10 },
  swatch: { width: 46, height: 46, borderRadius: 14, borderWidth: 2 },
  swatchIn: { alignItems: "center", justifyContent: "center" },
  defaultRow: { minHeight: 44 },
  defaultIn: { flexDirection: "row", alignItems: "center", gap: 10 },
});
