import { mayAsk } from "@dougbot/client/lib/audience";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import { GroupedFooter, GroupedHeader, GroupedList, GroupedRow, useToast } from "@/ui";
import { Page } from "../me/parts";
import { useDirectory } from "../shared/hooks";
import { pickOne } from "../shared/PickerSheet";
import { WATCH_NAME, watchStateOf } from "./logic";
import { watchBridge } from "./native";
import { setWatchSettings, useWatchSettings } from "./store";
import { syncWatchNow } from "./WatchInbox";

/** No agent chosen: the right hand of the workspace that is open. */
const NOBODY = "default";

/** The setup tips, in the order the watch shows each place. */
const TIPS = ["complication", "smartStack", "actionButton", "standalone"] as const;

const WATCH_VARS = { watch: WATCH_NAME } as const;

/** How the watch stands, read again when it comes or goes. */
function useWatchStatus() {
  const [status, setStatus] = useState(watchBridge.status);
  useEffect(() => {
    const sub = watchBridge.onReachability(() => setStatus(watchBridge.status()));
    return () => sub?.remove();
  }, []);
  const refresh = useCallback(() => {
    const next = watchBridge.status();
    setStatus(next);
    return next;
  }, []);
  return [status, refresh] as const;
}

/**
 * Apple Watch, pushed from Você: whether the watch is there and has the app, a sync now, which agent the wrist opens
 * on, whether approvals show there, and where each way in is set up on the watch.
 */
export function WatchPage() {
  const { t } = useTranslation();
  const toast = useToast();
  const { org } = useOrg();
  const dir = useDirectory();
  const settings = useWatchSettings();
  const [status, refresh] = useWatchStatus();
  const state = watchStateOf(status);
  const ready = state === "connected" || state === "away";
  const agents = useMemo(() => dir.agents.filter((a) => mayAsk(org, a)), [dir.agents, org]);
  const chosen = useMemo(
    () => agents.find((a) => a.id === settings.defaultAgentId) ?? null,
    [agents, settings.defaultAgentId],
  );

  const sync = () => {
    const latest = refresh();
    syncWatchNow();
    toast(
      latest.watchAppInstalled
        ? { title: t("mobile.watch.synced"), icon: "check" }
        : { title: t("mobile.watch.notSynced"), icon: "x" },
    );
  };

  const pick = () =>
    void pickOne({
      title: t("mobile.watch.agent"),
      value: chosen?.id ?? NOBODY,
      options: [
        {
          key: NOBODY,
          label: t("mobile.watch.agentDefault"),
          sub: t("mobile.watch.agentDefaultSub"),
          subLines: 2,
        },
        ...agents.map((a) => ({ key: a.id, label: a.name, leading: { kind: "agent" as const, agentId: a.id } })),
      ],
    }).then((key) => {
      if (key) setWatchSettings({ defaultAgentId: key === NOBODY ? null : key });
    });

  return (
    <Page title={t("mobile.watch.title", WATCH_VARS)}>
      <View style={styles.gap} />
      <GroupedList>
        <GroupedRow
          key="state"
          icon="clock"
          label={t(`mobile.watch.state.${state}`)}
          labelLines={2}
          sub={t(`mobile.watch.stateSub.${state}`)}
          subLines={0}
          {...(state === "connected" ? { checked: true } : {})}
        />
        {ready ? <GroupedRow key="sync" icon="replay" label={t("mobile.watch.syncNow")} onPress={sync} /> : null}
      </GroupedList>

      <GroupedHeader>{t("mobile.watch.onWatch")}</GroupedHeader>
      <GroupedList>
        <GroupedRow
          key="agent"
          icon="agent"
          label={t("mobile.watch.agent")}
          value={chosen?.name ?? t("mobile.watch.agentDefault")}
          menu
          onPress={pick}
        />
        <GroupedRow
          key="approvals"
          icon="shield"
          label={t("mobile.watch.approvals", WATCH_VARS)}
          labelLines={2}
          sub={t("mobile.watch.approvalsSub")}
          subLines={0}
          toggle={settings.approvalsOnWatch}
          onPress={() => setWatchSettings({ approvalsOnWatch: !settings.approvalsOnWatch })}
        />
      </GroupedList>
      <GroupedFooter>{t("mobile.watch.approvalsFooter")}</GroupedFooter>

      <GroupedHeader>{t("mobile.watch.tipsTitle")}</GroupedHeader>
      <GroupedList>
        {TIPS.map((tip) => (
          <GroupedRow
            key={tip}
            label={t(`mobile.watch.tips.${tip}`)}
            labelLines={2}
            sub={t(`mobile.watch.tips.${tip}Steps`)}
            subLines={0}
          />
        ))}
      </GroupedList>
    </Page>
  );
}

const styles = StyleSheet.create({ gap: { height: 16 } });
