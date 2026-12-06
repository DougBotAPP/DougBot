import { instanceQuery, useApi } from "@dougbot/client";
import { CLOUD_SERVER, serverHost } from "@dougbot/client/lib/server";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import { accountLabel, setServer, useServer, useServerToReturn } from "@/lib/server";
import { router } from "@/ui/navigation";
import { useTheme } from "@/ui/theme";
import { Icon } from "../Icon";
import { Text } from "../Text";
import { AuthLink } from "./AuthLink";

/** The text size past which the line no longer fits a phone in one row. */
const LARGE_TEXT = 1.35;

/** Whether the phone's server now is the Cloud: what the server says, its host until it answered. */
export function useOnCloud(): boolean {
  const server = useServer();
  const cloud = useQuery(instanceQuery(useApi())).data?.cloud;
  return cloud ?? serverHost(server) === serverHost(CLOUD_SERVER);
}

/**
 * The quiet line under the sign-in: where it goes, "Entrando no agentes.chat Cloud · Trocar" (the server says whether
 * it is the Cloud) or "Entrando em <host> · Trocar", as on the web. Trocar opens the way to one's own server, the
 * QR code with the address under it (docs/adr/doug-0060-animations.md, addendum 2026-12-05). The language follows the phone's (and its per-app setting in iOS Settings); signed in,
 * it changes in Você (ADR 0122). Signed in on another server (this one added from Workspaces): "Voltar para …" goes
 * back to it, still signed in there.
 */
export function AuthFootLine() {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const server = useServer();
  const back = useServerToReturn();
  // With the system's larger text, one line would leave the host no room: the sentence wraps, the action under it.
  const large = useWindowDimensions().fontScale > LARGE_TEXT;
  const onCloud = useOnCloud();
  const where = onCloud
    ? t("mobile.auth.server.footCloud")
    : t("mobile.auth.server.footOn", { host: serverHost(server) });
  return (
    <View style={styles.foot}>
      <Pressable
        onPress={() => router.push("/scan")}
        accessibilityRole="button"
        accessibilityLabel={`${where}. ${t("mobile.auth.server.footSwitch")}`}
        // An 18-point line: 12 of slop above and below reaches the 44-point target.
        hitSlop={12}
        style={({ pressed }) => [styles.line, large && styles.lineLarge, pressed && styles.pressed]}
      >
        <Icon name={onCloud ? "cloud" : "globe"} size={14} color={colors.faint} />
        {/* A team's host is cut in the middle (its end says which team); the action never. */}
        <Text
          variant="footnote"
          tone="faint"
          numberOfLines={large ? undefined : 1}
          ellipsizeMode="middle"
          style={[styles.host, large && styles.center]}
        >
          {large ? where : ` ${where} · `}
        </Text>
        <Text
          variant="footnote"
          tone="ink2"
          numberOfLines={large ? undefined : 1}
          style={[styles.bold, large && styles.center]}
        >
          {t("mobile.auth.server.footSwitch")}
        </Text>
      </Pressable>
      {back ? (
        <AuthLink
          label={t("mobile.auth.server.backTo", { host: accountLabel(back) ?? serverHost(back) })}
          onPress={() => void setServer(back)}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  foot: { alignItems: "center", gap: 12, alignSelf: "stretch" },
  line: { flexDirection: "row", alignItems: "center", maxWidth: "100%" },
  lineLarge: { flexDirection: "column", gap: 4 },
  center: { textAlign: "center" },
  host: { flexShrink: 1 },
  bold: { fontWeight: "600" },
  pressed: { opacity: 0.6 },
});

/** The old name, for anything still importing it: the same line. */
export const ServerLine = AuthFootLine;
