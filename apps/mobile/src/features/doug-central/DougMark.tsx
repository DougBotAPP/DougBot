import { memo, useId, useMemo } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { SvgXml } from "react-native-svg";
import { PresenceBadge, Text, useTheme } from "@/ui";
import { scopeSvgIds } from "@/ui/DougLogo";
import { dougLogoXml } from "./logic";

interface DougFaceMarkProps {
  color: unknown;
  size: number;
  live?: boolean;
  /** The surface behind the dot (the card's), drawn as its ring. */
  ring?: string | null;
}

function DougFaceMark({
  xml,
  size,
  live = false,
  ring,
}: {
  xml: string;
  size: number;
  live?: boolean;
  ring?: string | null;
}) {
  // The dot is 11 cells with its ring: about a third of a small face, never larger than the system's own badges.
  const cell = Math.min(1.1, Math.max(0.7, size / 32));
  return (
    <View
      style={{ width: size, height: size }}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <View style={[styles.face, { width: size, height: size, borderRadius: Math.round(size * 0.28) }]}>
        <SvgXml xml={xml} width={size} height={size} />
      </View>
      {live ? (
        <View style={styles.dot} pointerEvents="none">
          <PresenceBadge presence="working" cell={cell} ring={ring} />
        </View>
      ) : null}
    </View>
  );
}

const DougFaceWeb = memo(function DougFaceWeb({ color, size, live = false, ring }: DougFaceMarkProps) {
  const scope = useId().replace(/[^a-zA-Z0-9]/g, "");
  const xml = useMemo(() => scopeSvgIds(dougLogoXml(color), scope), [color, scope]);
  return <DougFaceMark xml={xml} size={size} live={live} ring={ring} />;
});

const DougFaceNative = memo(function DougFaceNative({ color, size, live = false, ring }: DougFaceMarkProps) {
  return <DougFaceMark xml={dougLogoXml(color)} size={size} live={live} ring={ring} />;
});

/**
 * A workspace's Doug as Doug Central draws it (docs/adr/doug-0212-doug-central.md, addendum of the phone): the app
 * icon's peeking Doug in that workspace's color (`iconSvg`, the same drawing as the logo), and while it works a
 * presence dot in the corner above its head, never over its eyes (docs/adr/doug-0057-redesign-vidro-celular.md, rule
 * 7). Decorative: the row around it says who it is and what it does in words.
 */
export const DougFace = Platform.OS === "web" ? DougFaceWeb : DougFaceNative;

/**
 * A Doug's face, its name and, very small under it, its workspace's name: the one look of every Doug in Doug Central
 * (the roster, the triage, the round, the conversation's bar).
 */
export const DougId = memo(function DougId({
  color,
  name,
  workspace,
  size = 24,
  live = false,
  ring,
  center = false,
}: {
  color: unknown;
  name: string;
  workspace: string;
  size?: number;
  live?: boolean;
  ring?: string | null;
  /** Under the face, centered (a card of the grid); beside it otherwise (a row). */
  center?: boolean;
}) {
  const { colors } = useTheme();
  return (
    <View style={center ? styles.stack : styles.row}>
      <DougFace color={color} size={size} live={live} ring={ring} />
      <View style={[styles.words, center ? styles.wordsCenter : null]}>
        <Text variant="small" numberOfLines={1} style={[styles.name, center ? styles.centerText : null]}>
          {name}
        </Text>
        <Text
          numberOfLines={1}
          maxFontSizeMultiplier={1.3}
          style={[styles.workspace, { color: colors.muted }, center ? styles.centerText : null]}
        >
          {workspace}
        </Text>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  face: { overflow: "hidden" },
  // The corner above the head: the face's top right, half outside it.
  dot: { position: "absolute", top: -3, right: -3 },
  row: { flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 },
  stack: { alignItems: "center", gap: 6, minWidth: 0 },
  words: { flexShrink: 1, minWidth: 0 },
  wordsCenter: { alignItems: "center", alignSelf: "stretch" },
  name: { fontWeight: "600" },
  // The workspace under its Doug: very small and soft, so the Dougs lead and the names only tell them apart.
  workspace: { fontSize: 10, lineHeight: 13 },
  centerText: { textAlign: "center" },
});
