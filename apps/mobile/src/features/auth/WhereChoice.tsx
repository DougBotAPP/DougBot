import { CLOUD_SERVER, serverHost } from "@dougbot/client/lib/server";
import { useTranslation } from "react-i18next";
import { Text as RNText, StyleSheet, View } from "react-native";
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

/** The panel's face: 40, the tile's corner 28% as the app icon's. */
const FACE = 40;
const RADIUS = 22;

/**
 * The first question on a new phone, "Where is your DougBot?" (docs/adr/doug-0060-animations.md, addendum
 * 2026-12-05): DougBot is launched self-hosted, so the one way offered is one's own server, by the QR code its
 * computer shows or by its address. DougBot's own server is neither recommended nor offered as a place to make an
 * account: a quiet line at the end signs in who already has one there.
 */
export function WhereChoice({
  onScan,
  onAddress,
  onGet,
  onHaveAccount,
}: {
  onScan: () => void;
  onAddress: () => void;
  /** How to install a server of one's own. */
  onGet: () => void;
  /** Sign in on DougBot's own server, for who has an account there. */
  onHaveAccount: () => void;
}) {
  const { t } = useTranslation();
  const { colors, scheme } = useTheme();
  const dark = scheme === "dark";
  const bevelRim = {
    borderTopColor: dark ? "rgba(182, 255, 74, 0.34)" : "rgba(63, 133, 0, 0.24)",
    borderLeftColor: dark ? "rgba(156, 250, 5, 0.20)" : "rgba(63, 133, 0, 0.16)",
    borderRightColor: colors.line2,
    borderBottomColor: colors.line2,
  };
  return (
    <View style={styles.list}>
      <View style={[styles.own, bevelRim, { backgroundColor: colors.plateSoft }]}>
        <View style={styles.row}>
          <View style={[styles.ownFace, { backgroundColor: colors.raised, borderColor: colors.line }]}>
            <Icon name="server" size={20} color={colors.ink} />
          </View>
          <View style={styles.ownWords}>
            {/* No line limit: at the largest text size the name wraps whole instead of being cut. */}
            <Text variant="callout" tone="ink" style={styles.ownName} accessibilityRole="header">
              {t("mobile.auth.where.own")}
            </Text>
            <Text variant="footnote" tone="muted">
              {t("mobile.auth.where.ownText")}
            </Text>
          </View>
        </View>
        <Button variant="primary" wide glow label={t("mobile.auth.qr.scan")} onPress={onScan} />
        <Button variant="secondary" wide label={t("mobile.auth.scan.typeAddress")} onPress={onAddress} />
        <Text variant="footnote" tone="muted" style={styles.center}>
          {t("mobile.auth.qr.where", { settings: t("shell.settings"), pair: t("shell.openOnPhone") })}
        </Text>
      </View>
      <View style={styles.links}>
        <AuthLink label={t("auth.flow.getServer")} onPress={onGet} />
        <AuthLink quiet label={t("hosting.haveAccount", { host: serverHost(CLOUD_SERVER) })} onPress={onHaveAccount} />
      </View>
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
  list: { gap: 24 },
  own: { borderRadius: RADIUS, borderCurve: "continuous", borderWidth: 1, padding: 16, gap: 12 },
  row: { flexDirection: "row", alignItems: "center", gap: 12 },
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
  // 24 apart: each link's target is 44 and they never share it.
  links: { gap: 24 },
});
