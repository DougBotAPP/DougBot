import { instanceQuery, useApi } from "@dougbot/client";
import { LICENSE_URL } from "@dougbot/client/lib/about";
import { shownAddress } from "@dougbot/client/lib/sites";
import { useQuery } from "@tanstack/react-query";
import Constants from "expo-constants";
import { Trans, useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { buildNumber } from "@/lib/error-reports";
import { openLink } from "@/lib/open-link";
import { Assinatura, GroupedFooter, GroupedList, GroupedRow, Text, useToast } from "@/ui";
import { androidUpdateCopy, androidUpdateErrorMessage } from "../updates/android-update-logic";
import { useLiveUpdate } from "../updates/live-update";
import { useAndroidAppUpdate } from "../updates/useAndroidAppUpdate";
import { Page } from "./parts";

/**
 * DougBot's own source (AGPL-3.0 §13: whoever uses it over a network is offered the source); the server's
 * `sourceUrl` wins when it says one. Mirrors `PUBLIC_SOURCE_URL` in `@dougbot/client/lib/about`.
 */
export const DOUGBOT_SOURCE_URL = "https://github.com/DougBotAPP/dougbot";

const link = (href: string) => (
  <Text variant="footnote" accessibilityRole="link" style={styles.link} onPress={() => openLink(href)} />
);

/**
 * Sobre o DougBot, pushed from Você: DougBot's signature, "Baseado no agentes.chat da Codari Global, LLC · AGPL-3.0" and
 * the link to the fork's source, then AGPL-3.0's Appropriate Legal Notices and the attribution the license's
 * section 7(b) term in NOTICE requires. Shown on every self-hosted server, with no setting that hides it (`showsAbout`).
 */
export function AboutPage() {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const instance = useQuery(instanceQuery(useApi()));
  const { enabled, snapshot, installed, checkNow, startUpdate, cancelUpdate } = useAndroidAppUpdate();
  const live = useLiveUpdate();
  const w = androidUpdateCopy(i18n.language);

  // Before the server answers there is no address to open: the public repository's is by invitation.
  const source = instance.data ? (instance.data.sourceUrl ?? DOUGBOT_SOURCE_URL) : null;
  const appVer = installed?.versionName || Constants.expoConfig?.version || "";
  const appBuild = installed?.versionCode ? String(installed.versionCode) : (buildNumber() ?? "");
  const appSub = appVer ? (appBuild ? `${appVer} (${appBuild})` : appVer) : appBuild || "…";

  const { phase, release, errorCode } = snapshot;
  const updateError = phase === "error" ? androidUpdateErrorMessage(errorCode, i18n.language) : undefined;
  const updateLabel =
    phase === "downloading"
      ? w.downloading(snapshot.progressPercent)
      : release
        ? w.aboutAvailableSub(release.versionName, release.versionCode)
        : phase === "checking"
          ? w.aboutCheckingLabel
          : w.aboutCheckLabel;
  const updateValue =
    phase === "downloading"
      ? w.cancel
      : phase === "needs_permission"
        ? w.allowInstall
        : phase === "ready"
          ? w.installNow
          : phase === "error"
            ? w.retry
            : release
              ? w.update
              : undefined;

  const onUpdateRowPress = () => {
    if (phase === "downloading") {
      cancelUpdate();
      return;
    }
    if (release) {
      startUpdate();
      return;
    }
    void checkNow().then((result) => {
      if (result === "up_to_date") {
        toast({ title: w.aboutUpToDateToast, icon: "check" });
      } else if (result === "error") {
        toast({ title: w.aboutCheckErrorToast, icon: "x" });
      }
    });
  };

  return (
    <Page title={t("settings.section.about")}>
      <View style={styles.mark}>
        <Assinatura size={28} />
      </View>
      <GroupedList>
        {/* A deploy's version can be long (its `APP_VERSION`): under the label, whole. */}
        <GroupedRow label={t("settings.about.version")} sub={instance.data?.version ?? "…"} subLines={2} />
        <GroupedRow label={w.aboutRowLabel} sub={appSub} />
        {live.ready ? <GroupedRow label={w.liveReady} value={w.liveRestart} chevron onPress={live.restart} /> : null}
        {enabled ? (
          <GroupedRow
            label={updateLabel}
            sub={updateError}
            subLines={2}
            value={updateValue}
            disabled={phase === "checking"}
            chevron={phase !== "downloading" && phase !== "checking"}
            onPress={onUpdateRowPress}
          />
        ) : null}
        {/* The address under its label: side by side both were cut with "…" (ui-polish 17). */}
        <GroupedRow
          label={t("mobile.brand.source")}
          sub={source ? shownAddress(source) : "…"}
          subLines={2}
          chevron
          onPress={() => source && openLink(source)}
        />
      </GroupedList>
      <GroupedFooter>
        {t("mobile.brand.basedOn")}
        {"\n\n"}
        <Trans i18nKey="settings.about.license" components={{ license: link(LICENSE_URL) }} />
        {"\n\n"}
        {t("settings.about.copyright")}
      </GroupedFooter>
    </Page>
  );
}

const styles = StyleSheet.create({
  mark: { alignItems: "center", paddingVertical: 24 },
  link: { textDecorationLine: "underline" },
});
