import { instanceQuery, useApi } from "@dougbot/client";
import { CLOUD_SERVER, serverHost } from "@dougbot/client/lib/server";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { accountLabel, setServer, useServer, useServerToReturn } from "@/lib/server";
import { useTheme } from "@/ui/theme";
import { Icon } from "../Icon";
import { Text } from "../Text";
import { AuthLink } from "./AuthLink";

/** Whether the phone's server now is the Cloud: what the server says, its host until it answered. */
export function useOnCloud(): boolean {
  const server = useServer();
  const cloud = useQuery(instanceQuery(useApi())).data?.cloud;
  return cloud ?? serverHost(server) === serverHost(CLOUD_SERVER);
}

/**
 * Where this sign-in goes, over the question (docs/adr/doug-0060-animations.md, addendum 2026-12-06): "DougBot Cloud"
 * or the team's host, with its mark. A label, never pressed: the foot's "Trocar de servidor" changes it. A team's
 * host is cut in the middle (its end says which team).
 */
export function ServerTag() {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const server = useServer();
  const onCloud = useOnCloud();
  const name = onCloud ? t("mobile.auth.where.cloud") : serverHost(server);
  return (
    <View
      style={[styles.tag, { backgroundColor: colors.plateSoft, borderColor: colors.line2 }]}
      accessible
      accessibilityLabel={onCloud ? name : t("mobile.auth.server.footOn", { host: name })}
    >
      <Icon name={onCloud ? "cloud" : "server"} size={16} color={colors.ink2} />
      <Text variant="label" tone="ink2" numberOfLines={1} ellipsizeMode="middle" style={styles.tagName}>
        {name}
      </Text>
    </View>
  );
}

/**
 * The foot of the sign-in: "Trocar de servidor" back to the first question (`onSwitch`), and, signed in on another server
 * (this one added from Workspaces), "Voltar para …", still signed in there. The language follows the phone's (and its
 * per-app setting in iOS Settings); signed in, it changes in Você (ADR 0122).
 */
export function AuthFootLine({ onSwitch }: { onSwitch?: () => void }) {
  const { t } = useTranslation();
  const back = useServerToReturn();
  if (!onSwitch && !back) return null;
  return (
    <View style={styles.foot}>
      {onSwitch ? <AuthLink label={t("mobile.auth.server.down.switchServer")} onPress={onSwitch} /> : null}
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
  // A label 32 high (the kit's small height), its words 12 from the rims, the mark 8 from them.
  tag: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 32,
    paddingHorizontal: 12,
    borderRadius: 16,
    borderWidth: 1,
    maxWidth: "100%",
  },
  tagName: { flexShrink: 1 },
});
