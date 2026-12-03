import { useTranslation } from "react-i18next";
import { Text as RNText, StyleSheet, View } from "react-native";
import { DB_FONTES } from "@/brand/tokens";
import { Icon, Text } from "@/ui";
import { DougLogo } from "@/ui/DougLogo";
import { PressScale } from "@/ui/PressScale";
import { useTheme } from "@/ui/theme";

/**
 * The brand over the question: the name as the signature writes it (Doug in Manrope 800, Bot in 500, IDENTIDADE.md §3),
 * what DougBot is in one line, then the question.
 */
export function WhereBrand() {
  const { t } = useTranslation();
  const { colors } = useTheme();
  return (
    <View style={styles.brand}>
      <RNText allowFontScaling={false} style={[styles.word, { color: colors.ink }]} accessibilityRole="header">
        <RNText allowFontScaling={false} style={styles.doug}>
          Doug
        </RNText>
        Bot
      </RNText>
      <Text variant="subhead" tone="muted" style={styles.center}>
        {t("mobile.auth.where.tagline")}
      </Text>
      <Text variant="title" tone="ink" style={[styles.center, styles.ask]} accessibilityRole="header">
        {t("mobile.auth.where.title")}
      </Text>
    </View>
  );
}

/** The brand's lime: the Doug's own color, on the Cloud card's dark glass in both themes. */
const LIME = "#9CFA05";
/** The Cloud card is the identity's black glass in both themes: the one choice most people make, in the brand. */
const CARD_DARK = "#0D0E0C";
const CARD_RADIUS = 22;
/** The faces on the cards: 40, the tile's corner 28% as the app icon's. */
const FACE = 40;
/** The round arrow at the Cloud card's end. */
const GO = 32;

/**
 * The first question on a new phone, "Where is your DougBot?" (docs/adr/doug-0060-animations.md, addendum
 * 2026-11-30): the Doug's server as the one featured card, the identity's black glass with the lime's light, its
 * three reasons in a line under it; one's own server as a quiet row under it. Each is one press target.
 */
export function WhereChoice({ onCloud, onOwn }: { onCloud: () => void; onOwn: () => void }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const cloud = t("mobile.auth.where.cloud");
  const cloudText = t("mobile.auth.where.cloudText");
  const own = t("mobile.auth.where.own");
  const ownText = t("mobile.auth.where.ownText");
  const perks = [
    t("mobile.auth.where.perkReady"),
    t("mobile.auth.where.perkUpdated"),
    t("mobile.auth.where.perkNoInstall"),
  ];
  return (
    <View style={styles.list}>
      <PressScale
        to={0.98}
        onPress={onCloud}
        accessibilityRole="button"
        accessibilityLabel={`${cloud}. ${t("mobile.auth.where.recommended")}. ${cloudText}`}
        style={styles.cloud}
        contentStyle={styles.pad}
      >
        <View style={styles.row}>
          <DougLogo size={FACE} />
          <View style={styles.name}>
            {/* No line limit: at the largest text size the name wraps whole instead of being cut ("On Doug'…"). */}
            <Text variant="callout" style={[styles.cloudName, { fontFamily: DB_FONTES.titulo800 }]}>
              {cloud}
            </Text>
            <View style={styles.badge}>
              <Text variant="caption" style={styles.badgeText}>
                {t("mobile.auth.where.recommended")}
              </Text>
            </View>
          </View>
          <View style={styles.go}>
            <Icon name="right" size={14} color={CARD_DARK} />
          </View>
        </View>
        <View style={styles.rule} />
        <View style={styles.perks}>
          {perks.map((perk) => (
            <View key={perk} style={styles.perk}>
              <View style={styles.perkTick}>
                <Icon name="check" size={12} color={LIME} />
              </View>
              <Text variant="footnote" style={styles.perkText}>
                {perk}
              </Text>
            </View>
          ))}
        </View>
      </PressScale>

      <PressScale
        to={0.98}
        onPress={onOwn}
        accessibilityRole="button"
        accessibilityLabel={`${own}. ${ownText}`}
        style={[styles.own, { borderColor: colors.line2, backgroundColor: colors.plateSoft }]}
        contentStyle={styles.pad}
      >
        <View style={styles.row}>
          <View style={[styles.ownFace, { backgroundColor: colors.raised, borderColor: colors.line }]}>
            <Icon name="server" size={20} color={colors.ink} />
          </View>
          <View style={styles.ownWords}>
            <Text variant="callout" tone="ink" style={styles.ownName}>
              {own}
            </Text>
            <Text variant="footnote" tone="muted">
              {ownText}
            </Text>
          </View>
          <Icon name="right" size={14} color={colors.faint} />
        </View>
      </PressScale>
    </View>
  );
}

const styles = StyleSheet.create({
  brand: { alignItems: "center", gap: 4 },
  word: {
    fontFamily: DB_FONTES.titulo500,
    fontWeight: "500",
    fontSize: 40,
    lineHeight: 48,
    letterSpacing: -1.4,
    textAlign: "center",
  },
  doug: { fontFamily: DB_FONTES.titulo800, fontWeight: "800" },
  center: { textAlign: "center" },
  ask: { marginTop: 16 },
  list: { gap: 12 },
  pad: { padding: 16 },
  cloud: {
    borderRadius: CARD_RADIUS,
    borderCurve: "continuous",
    backgroundColor: CARD_DARK,
    borderWidth: 1,
    borderColor: "rgba(156, 250, 5, 0.32)",
    boxShadow:
      "0px 14px 34px rgba(110, 190, 0, 0.22), 0px 2px 6px rgba(13, 14, 12, 0.18), inset 0px 1px 0px rgba(255, 255, 255, 0.08)",
  },
  row: { flexDirection: "row", alignItems: "center", gap: 12 },
  name: { flex: 1, minWidth: 0, alignItems: "flex-start", gap: 4 },
  cloudName: { color: "#FFFFFF", fontSize: 17, fontWeight: "800", letterSpacing: -0.3 },
  badge: {
    // Its own width at the start of its line, whatever the name's lines: never stretched or centered under them.
    alignSelf: "flex-start",
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    backgroundColor: "rgba(156, 250, 5, 0.16)",
  },
  badgeText: { color: LIME, fontWeight: "700", letterSpacing: 0.2 },
  go: {
    width: GO,
    height: GO,
    borderRadius: GO / 2,
    backgroundColor: LIME,
    alignItems: "center",
    justifyContent: "center",
    boxShadow: "0px 0px 14px rgba(156, 250, 5, 0.45)",
  },
  rule: { height: StyleSheet.hairlineWidth, backgroundColor: "rgba(255, 255, 255, 0.12)", marginTop: 16 },
  perks: { flexDirection: "row", flexWrap: "wrap", columnGap: 16, rowGap: 8, marginTop: 12 },
  // A reason that wraps keeps its tick on its first line, and none is wider than the card.
  perk: { flexDirection: "row", alignItems: "flex-start", gap: 4, maxWidth: "100%" },
  perkTick: { marginTop: 3 },
  perkText: { color: "rgba(255, 255, 255, 0.82)", fontWeight: "600", flexShrink: 1 },
  own: { borderRadius: CARD_RADIUS, borderCurve: "continuous", borderWidth: 1 },
  ownFace: {
    width: FACE,
    height: FACE,
    borderRadius: 12,
    borderCurve: "continuous",
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  ownWords: { flex: 1, gap: 2 },
  ownName: { fontWeight: "600" },
});
