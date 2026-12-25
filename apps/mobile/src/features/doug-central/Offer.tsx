import { useDougCentral, useMe, useUpdateDougCentralPrefs } from "@dougbot/client";
import { centralWorkspaces, dougCentralCounts } from "@dougbot/client/lib/doug-central-view";
import type { Href } from "expo-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { Button, haptics, Text } from "@/ui";
import { router } from "@/ui/navigation";
import { useErrorToast } from "../shared/hooks";
import { DougFace } from "./DougMark";
import { CENTRAL_PATH, offerShown } from "./logic";
import { CentralSheet, Notice, SheetTitle } from "./Sheets";

/** Closed without an answer: not offered again while the app runs (the web's "this session"). */
let skippedThisRun = false;

/**
 * Doug Central offered on its own (docs/adr/doug-0212-doug-central.md §7, addendum of the phone): to someone in two
 * workspaces or more while the server says it is worth offering, with what waits on them now. "Ativar Doug Central"
 * turns it on and opens it; "Agora não" is kept by the server and not asked again; closed, it waits for the next run.
 */
export function DougCentralOfferHost() {
  const me = useMe().data;
  const [skipped, setSkipped] = useState(skippedThisRun);
  const shown = offerShown(me, skipped);
  return shown || skipped ? (
    <Offer
      open={shown}
      workspaces={me ? centralWorkspaces(me).length : 0}
      onSkip={() => {
        skippedThisRun = true;
        setSkipped(true);
      }}
    />
  ) : null;
}

function Offer({ open, workspaces, onSkip }: { open: boolean; workspaces: number; onSkip: () => void }) {
  const { t } = useTranslation();
  const failed = useErrorToast();
  // The overview only once the offer is on screen: what waits now, in each Doug's color.
  const overview = useDougCentral({ enabled: open, refetchInterval: false });
  const prefs = useUpdateDougCentralPrefs();
  const counts = dougCentralCounts(overview.data);
  const working = overview.data?.workspaces.reduce((n, w) => n + w.activity.working, 0) ?? 0;
  const colors = (overview.data?.workspaces ?? []).slice(0, 6);
  const answer = (patch: { enabled: true } | { offerDismissed: true }) => {
    haptics.light();
    prefs.mutate(patch, {
      onSuccess: () => {
        onSkip();
        if ("enabled" in patch) router.push(CENTRAL_PATH as Href);
      },
      onError: (error) => failed(error),
    });
  };
  return (
    <CentralSheet open={open} onClose={onSkip}>
      <View style={styles.body}>
        <View style={styles.marks} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          {colors.map((w) => (
            <DougFace key={w.orgId} color={w.color} size={40} />
          ))}
        </View>
        <SheetTitle title={t("dougCentral.offer.title")} />
        <Text variant="callout" tone="ink2">
          {t("dougCentral.offer.body", { count: workspaces })}
        </Text>
        {overview.data && (counts.decisions > 0 || working > 0) ? (
          <View style={styles.facts}>
            {counts.decisions > 0 ? (
              <Text variant="footnote" style={styles.fact}>
                {`• ${t("dougCentral.pending", { count: counts.decisions })}`}
              </Text>
            ) : null}
            {working > 0 ? (
              <Text variant="footnote" style={styles.fact}>
                {`• ${t("dougCentral.working", { count: working })}`}
              </Text>
            ) : null}
          </View>
        ) : null}
        <Notice icon="lock" text={t("dougCentral.offer.privacy")} />
        <View style={styles.foot}>
          <View style={styles.half}>
            <Button
              variant="secondary"
              wide
              disabled={prefs.isPending}
              label={t("dougCentral.offer.notNow")}
              onPress={() => answer({ offerDismissed: true })}
            />
          </View>
          <View style={styles.half}>
            <Button
              variant="primary"
              wide
              loading={prefs.isPending}
              label={t("dougCentral.offer.enable")}
              onPress={() => answer({ enabled: true })}
            />
          </View>
        </View>
      </View>
    </CentralSheet>
  );
}

const styles = StyleSheet.create({
  body: { gap: 14, paddingTop: 4 },
  marks: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  facts: { gap: 4 },
  fact: { fontWeight: "600" },
  foot: { flexDirection: "row", gap: 10, marginTop: 4 },
  half: { flex: 1 },
});
