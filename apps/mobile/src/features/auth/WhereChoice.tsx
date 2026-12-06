import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Text as RNText, StyleSheet, useWindowDimensions, View } from "react-native";
import { DB_FONTES } from "@/brand/tokens";
import { Button, Icon, Text } from "@/ui";
import { AuthLink } from "@/ui/auth/AuthLink";
import { useTheme } from "@/ui/theme";

/**
 * The brand over the question: the name as the signature writes it (Doug in Manrope 800, Bot in 500, IDENTIDADE.md §3),
 * what DougBot is in one line, then the question.
 */
export function WhereBrand() {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const short = useWindowDimensions().height < SHORT;
  if (short)
    return (
      <Text variant="title" tone="ink" style={styles.center} accessibilityRole="header">
        {t("mobile.auth.where.title")}
      </Text>
    );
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

/** A card's tile: 40, its corner 28% as the app icon's. */
const FACE = 40;
const FACE_RADIUS = 12;
/**
 * The height under which the brand's name and line give their room to the two doors: the logo above already says
 * DougBot, and the question and both doors fit with no scroll (an iPhone SE's 667, a large text size on 844).
 */
const SHORT = 760;
/** The card's corner: its buttons' (a 44 pill, 22) plus the 16 between them and its edge. */
const RADIUS = 38;

/**
 * The first question whenever someone signs in, "Where is your DougBot?" (docs/adr/doug-0060-animations.md, addendum
 * 2026-12-06): two doors of one size, one's own server and DougBot Cloud, so nobody types an e-mail on a server they
 * didn't choose. One's own comes first, as the launch is self-hosted. The Cloud says it is by invitation only, and the
 * line under both says what to do with neither (someone who found the app in a store): install one's own, free.
 */
export function WhereChoice({
  current,
  onContinue,
  onScan,
  onAddress,
  onOther,
  onGet,
  onCloud,
}: {
  /** One's own server this phone already points at: its door goes on there first. */
  current: string | null;
  onContinue: () => void;
  onScan: () => void;
  onAddress: () => void;
  /** Another server than `current`: the QR code, with its address under it. */
  onOther: () => void;
  /** How to install a server of one's own. */
  onGet: () => void;
  /** Sign in on DougBot Cloud, for who was invited there. */
  onCloud: () => void;
}) {
  const { t } = useTranslation();
  // On a short screen the doors stand 12 apart, so both and the line under them fit with no scroll.
  const short = useWindowDimensions().height < SHORT;
  return (
    <View style={[styles.list, short && styles.listShort]}>
      <Door icon="server" lime name={t("mobile.auth.where.own")} text={t("mobile.auth.where.ownText")}>
        {current ? (
          <>
            <Button
              variant="primary"
              wide
              glow
              label={t("mobile.auth.where.ownContinue", { host: current })}
              onPress={onContinue}
            />
            <Button variant="secondary" wide label={t("mobile.auth.where.ownOther")} onPress={onOther} />
          </>
        ) : (
          <>
            <Button variant="primary" wide glow label={t("mobile.auth.qr.scan")} onPress={onScan} />
            <Button variant="secondary" wide label={t("mobile.auth.scan.typeAddress")} onPress={onAddress} />
          </>
        )}
      </Door>
      <Door icon="cloud" name={t("mobile.auth.where.cloud")} text={t("mobile.auth.where.cloudText")}>
        <Button variant="secondary" wide label={t("mobile.auth.where.cloudSignIn")} onPress={onCloud} />
      </Door>
      {/* One line where it fits (the words, then the link), the link under them where it doesn't. */}
      <View style={styles.neither}>
        <Text variant="subhead" tone="muted" style={styles.center}>
          {t("mobile.auth.where.neither")}
        </Text>
        <AuthLink label={t("auth.flow.getServer")} onPress={onGet} />
      </View>
    </View>
  );
}

/** One way in, as large as the other: its tile and name on one line, what it is under them, then its buttons. */
function Door({
  icon,
  name,
  text,
  lime = false,
  children,
}: {
  icon: "server" | "cloud";
  name: string;
  text: string;
  /** The launch's way: the brand's green on its rim. */
  lime?: boolean;
  children: ReactNode;
}) {
  const { colors, scheme } = useTheme();
  const dark = scheme === "dark";
  const rim = lime
    ? {
        borderTopColor: dark ? "rgba(182, 255, 74, 0.34)" : "rgba(63, 133, 0, 0.24)",
        borderLeftColor: dark ? "rgba(156, 250, 5, 0.20)" : "rgba(63, 133, 0, 0.16)",
        borderRightColor: colors.line2,
        borderBottomColor: colors.line2,
      }
    : { borderColor: colors.line2 };
  return (
    <View style={[styles.door, rim, { backgroundColor: colors.plateSoft }]}>
      <View style={styles.row}>
        <View style={[styles.face, { backgroundColor: colors.raised, borderColor: colors.line }]}>
          <Icon name={icon} size={22} color={colors.ink} />
        </View>
        {/* No line limit: at the largest text size the name wraps whole instead of being cut. */}
        <Text variant="display2" tone="ink" style={styles.name} accessibilityRole="header">
          {name}
        </Text>
      </View>
      <Text variant="subhead" tone="muted">
        {text}
      </Text>
      <View style={styles.actions}>{children}</View>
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
  list: { gap: 16 },
  listShort: { gap: 12 },
  door: { borderRadius: RADIUS, borderCurve: "continuous", borderWidth: 1, padding: 16, gap: 12 },
  row: { flexDirection: "row", alignItems: "center", gap: 12 },
  face: {
    width: FACE,
    height: FACE,
    borderRadius: FACE_RADIUS,
    borderCurve: "continuous",
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  name: { flex: 1 },
  actions: { gap: 8 },
  neither: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "center",
    alignItems: "center",
    columnGap: 4,
  },
});
