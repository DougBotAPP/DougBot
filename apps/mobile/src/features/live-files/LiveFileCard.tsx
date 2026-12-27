import { type ArtifactDetail, useLivePresence } from "@dougbot/client";
import { useIsFocused } from "expo-router";
import { memo, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useAppActive } from "@/lib/useAppActive";
import { Icon, PressScale, Sky, Text, useTheme } from "@/ui";
import { router } from "@/ui/navigation";
import { useDirectory, useOrgId } from "../shared/hooks";
import { agentLook } from "../shared/logic";
import { LIVE_ICON, liveRoute } from "./routes";
import { PresentFaces } from "./shared/HereFaces";
import { LiveCover, liveCoverContent } from "./shared/LiveCover";
import { SheetList } from "./shared/SheetList";

/** The cover's height on a message, and on a message holding nothing else. */
const COVER = 132;

/** Mounted only while this screen is focused and the app is in front so 15 s presence polling pauses off screen. */
const LiveFilePresence = memo(function LiveFilePresence({
  orgId,
  detail,
  ring,
}: {
  orgId: string;
  detail: ArtifactDetail;
  ring: string;
}) {
  const presence = useLivePresence(orgId, [detail.id]);
  return <PresentFaces present={presence.data?.[detail.id]} ring={ring} />;
});

/**
 * A live file on its message (ADR 0196 §9), as a block's card is (a hairline, the bottom-left corner cut, the agent's
 * sky along its top when an agent made it): what it holds drawn small from its preview (never the document itself, so
 * a conversation opens no file), its name, its kind and size, and the faces of who is in it now. A tap opens it on its
 * own screen, as it is now.
 */
export const LiveFileCard = memo(function LiveFileCard({ detail, width }: { detail: ArtifactDetail; width: number }) {
  const { t } = useTranslation();
  const { colors: c } = useTheme();
  const orgId = useOrgId();
  const dir = useDirectory();
  const focused = useIsFocused();
  const appActive = useAppActive();
  const content = useMemo(() => liveCoverContent(detail.content), [detail.content]);
  const open = useCallback(() => {
    if (content) router.push(liveRoute(content.kind, detail.id));
  }, [content, detail.id]);
  if (!content) return null;
  const kind = content.kind;
  // A document (ADR 0200) says only what it is; the others how big they are.
  const meta =
    content.kind === "spreadsheet"
      ? t("mobile.live.card.sheets", { count: content.preview.sheets })
      : content.kind === "slides"
        ? t("mobile.live.card.slides", { count: content.preview.count })
        : content.kind === "canvas"
          ? t("mobile.live.card.shapes", { count: content.preview.count })
          : null;
  const label = meta ? `${t(`artifacts.kind.${kind}`)} · ${meta}` : t(`artifacts.kind.${kind}`);
  const byAgent = detail.createdBy.type === "agent" ? detail.createdBy.id : null;
  return (
    <PressScale
      haptic={false}
      onPress={open}
      accessibilityRole="button"
      accessibilityLabel={`${detail.title}, ${label}`}
      style={[styles.card, { width, backgroundColor: c.raised, borderColor: c.line2 }]}
    >
      {/* A spreadsheet is read, not glanced at: its rows as a list, the card as tall as they are. */}
      <View
        style={[styles.cover, { height: kind === "spreadsheet" ? undefined : COVER, borderBottomColor: c.line }]}
        accessible={false}
        importantForAccessibility="no-hide-descendants"
      >
        {content.kind === "spreadsheet" ? (
          <SheetList preview={content.preview} />
        ) : (
          <LiveCover content={content} width={width} height={COVER} />
        )}
        {byAgent ? (
          <Sky
            color={agentLook(dir.agentById.get(byAgent)).color}
            surface="raised"
            depth={0.95}
            fade={0}
            style={styles.sky}
          />
        ) : null}
      </View>
      <View style={styles.foot}>
        <Icon name={LIVE_ICON[kind]} size={16} color={c.faint} />
        <View style={styles.words}>
          <Text variant="footnote" numberOfLines={2} style={styles.title}>
            {detail.title}
          </Text>
          <Text variant="caption" tone="faint" numberOfLines={1}>
            {label}
          </Text>
        </View>
        {focused && appActive ? <LiveFilePresence orgId={orgId} detail={detail} ring={c.raised} /> : null}
      </View>
    </PressScale>
  );
});

const styles = StyleSheet.create({
  // A block's card: rounded, the bottom-left corner cut, a hairline.
  card: {
    overflow: "hidden",
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    borderBottomLeftRadius: 4,
  },
  cover: { overflow: "hidden", borderBottomWidth: StyleSheet.hairlineWidth },
  sky: { position: "absolute", top: 0, left: 0, right: 0, height: 6, opacity: 0.7 },
  foot: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 10 },
  words: { flex: 1, minWidth: 0 },
  title: { fontWeight: "600" },
});
