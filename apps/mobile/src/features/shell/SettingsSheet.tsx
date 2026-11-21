import { useSetChatPrefs } from "@dougbot/client";
import { showsAdvanced } from "@dougbot/client/lib/simple-mode";
import { modeKey } from "@dougbot/client/lib/workspace-mode";
import { useTranslation } from "react-i18next";
import { Alert, Text as RNText, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { DB_FONTES } from "@/brand/tokens";
import { signOut } from "@/features/account";
import { useOrg } from "@/providers/org";
import { PersonAvatar, useTheme, useToast } from "@/ui";
import { GlassCard } from "@/ui/GlassCard";
import { GlassMenu, GlassMenuRow } from "@/ui/GlassMenu";
import { glassInk } from "@/ui/glass-look";
import { goBack, router } from "@/ui/navigation";
import { PressScale } from "@/ui/PressScale";
import { simpleSections, visibleSections } from "../settings/logic";
import { useAreaValues } from "../settings/WorkspaceScreen";
import { useMyFace } from "../shared/tabHeader";
import { devSectionShown, sheetSections } from "./settings-sheet";

/**
 * Settings from the person's face (rule 4 of the redesign): a sheet with who you are and "Trocar" (the workspaces),
 * Sua conta and Notificações, the four sections of the workspace (Geral, Pessoas e agentes, Apps conectados, IA e
 * plano), the Modo Dev switch and, while it is on, Desenvolvedor with every technical setting (connectors, keys,
 * webhooks, computers, tools per agent, audit, skills, databases, vault), then Sair. Modo Dev is each person's own
 * choice in the workspace, kept on the server with their other choices (`chatPrefs.advanced`, the same "Mostrar opções
 * avançadas" of docs/adr/doug-0045-simple-mode.md), off by default, so the web and the phone show the same. Every row
 * opens the screen it always opened: nothing here changes what anyone may open.
 */
export function SettingsSheet() {
  const { t } = useTranslation();
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  const safe = useSafeAreaInsets();
  const toast = useToast();
  const { org, orgId } = useOrg();
  const me = useMyFace();
  const prefs = useSetChatPrefs(orgId);
  const { main } = simpleSections(org);
  const values = useAreaValues(main);
  const sections = sheetSections(main);
  // Geral: the workspace's own page for who opens it, else the person's choices.
  const generalHref = visibleSections(org).some((s) => s.id === "general") ? "/settings/general" : "/me";
  const dev = showsAdvanced(org);
  // A server from before the choice sends no `chatPrefs` and can't keep it: no switch, every option already shows.
  const canSwitch = org?.chatPrefs !== undefined;
  const role = org ? t(modeKey(org, `mobile.me.role.${org.role}`)) : "";
  const sub = [role, org?.name].filter(Boolean).join(" · ");
  // Closes the sheet, then opens what was asked over the screen behind it.
  const open = (href: string) => {
    goBack();
    setTimeout(() => router.push(href as never), 0);
  };
  const confirmSignOut = () =>
    Alert.alert(t("mobile.me.signOutConfirm"), t("mobile.me.signOutConfirmText"), [
      { text: t("mobile.common.cancel"), style: "cancel" },
      {
        text: t("mobile.me.signOut"),
        style: "destructive",
        onPress: () => {
          goBack();
          void signOut();
        },
      },
    ]);
  const flipDev = () =>
    prefs.mutate({ advanced: !dev }, { onError: () => toast({ title: t("simpleMode.toggle.failed"), icon: "x" }) });

  return (
    <ScrollView
      contentContainerStyle={[styles.sheet, { paddingBottom: Math.max(safe.bottom, 16) + 14 }]}
      showsVerticalScrollIndicator={false}
    >
      <View style={styles.who}>
        <PersonAvatar name={me.name} size={50} radius={25} photo={me.photo} />
        <View style={styles.whoWords}>
          <RNText numberOfLines={1} style={[styles.name, { color: ink.ink }]}>
            {me.name}
          </RNText>
          {sub ? (
            <RNText numberOfLines={1} style={[styles.role, { color: ink.ink3 }]}>
              {sub}
            </RNText>
          ) : null}
        </View>
        <PressScale
          onPress={() => open("/workspaces-sheet")}
          accessibilityRole="button"
          accessibilityLabel={t("mobile.vidro.sheet.switch")}
        >
          <GlassCard kind="clear" radius={999} style={styles.switch}>
            <RNText style={[styles.switchWords, { color: ink.ink }]}>{t("mobile.vidro.sheet.switch")}</RNText>
          </GlassCard>
        </PressScale>
      </View>
      <GlassMenu>
        <GlassMenuRow key="account" icon="person" label={t("mobile.vidro.sheet.account")} onPress={() => open("/me")} />
        <GlassMenuRow
          key="notifications"
          icon="bell"
          label={t("mobile.me.notifications")}
          onPress={() => open("/me/notifications")}
        />
      </GlassMenu>
      <GlassMenu>
        <GlassMenuRow
          key="general"
          icon="home"
          label={t("mobile.vidro.sheet.general")}
          onPress={() => open(generalHref)}
        />
        {sections.map((s) => (
          <GlassMenuRow
            key={s.id}
            icon={s.icon}
            label={t(`mobile.vidro.sheet.${s.id}`)}
            {...(values[s.id] ? { value: values[s.id] } : {})}
            onPress={() => open(s.href)}
          />
        ))}
      </GlassMenu>
      {canSwitch ? (
        <GlassMenu>
          <GlassMenuRow
            key="dev"
            icon="code"
            label={t("mobile.vidro.sheet.devMode")}
            sub={t("mobile.vidro.sheet.devModeHint")}
            toggle={dev}
            disabled={prefs.isPending}
            onPress={flipDev}
          />
          {devSectionShown(org) ? (
            <GlassMenuRow
              key="developer"
              icon="sliders"
              label={t("mobile.vidro.sheet.developer")}
              onPress={() => open("/settings/advanced")}
            />
          ) : null}
        </GlassMenu>
      ) : (
        <GlassMenu>
          <GlassMenuRow
            key="developer"
            icon="sliders"
            label={t("mobile.vidro.sheet.developer")}
            onPress={() => open("/settings/advanced")}
          />
        </GlassMenu>
      )}
      <GlassMenu>
        <GlassMenuRow key="signOut" label={t("mobile.me.signOut")} danger onPress={confirmSignOut} />
      </GlassMenu>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  sheet: { paddingHorizontal: 18, paddingTop: 22, gap: 14 },
  who: { flexDirection: "row", alignItems: "center", gap: 12 },
  whoWords: { flex: 1, minWidth: 0 },
  name: { fontFamily: DB_FONTES.titulo800, fontSize: 18, lineHeight: 24, letterSpacing: -0.4 },
  role: { fontFamily: DB_FONTES.texto400, fontSize: 12.5, lineHeight: 17 },
  switch: { height: 34, paddingHorizontal: 14, alignItems: "center", justifyContent: "center" },
  switchWords: { fontFamily: DB_FONTES.texto600, fontSize: 13 },
});
