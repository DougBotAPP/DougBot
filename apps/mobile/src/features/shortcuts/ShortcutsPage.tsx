import { useTranslation } from "react-i18next";
import { Platform, StyleSheet, View } from "react-native";
import { openLink } from "@/lib/open-link";
import { usePlace, usePlaceAccounts, useSignedInServers } from "@/lib/server";
import { useOrg } from "@/providers/org";
import { GroupedFooter, GroupedHeader, GroupedList, GroupedRow } from "@/ui";
import { Page } from "../me/parts";
import { pickOne } from "../shared/PickerSheet";
import { AndroidSteps } from "./AndroidSteps";
import type { TalkAgent } from "./logic";
import { talkEntry } from "./native";
import { pressTalk } from "./pending";
import { setTalkSettings, useTalkAgents, useTalkSettings } from "./store";

const keyOf = (a: TalkAgent) => `${a.place} ${a.orgId} ${a.id}`;
/** No agent chosen: the right hand of the workspace that is open. */
const NOBODY = "default";

/**
 * Atalhos (docs/adr/doug-0126-talk-from-the-button.md), pushed from Você: whether the phone's own buttons call an agent,
 * which one, whether they talk or record a message, a test, and where each button is set up on this phone.
 */
export function ShortcutsPage() {
  const { t } = useTranslation();
  const settings = useTalkSettings();
  const agents = useTalkAgents();
  const { orgId } = useOrg();
  const place = usePlace();
  const accounts = usePlaceAccounts();
  const severalPlaces = useSignedInServers().length > 1;
  const several = severalPlaces || agents.some((a) => a.orgId !== orgId || a.place !== place);
  const where = (a: TalkAgent) =>
    [a.workspace, severalPlaces ? accounts[a.place]?.email : null].filter(Boolean).join(", ");

  const pick = () =>
    void pickOne({
      title: t("mobile.shortcuts.agent"),
      value: settings.agent ? keyOf(settings.agent) : NOBODY,
      options: [
        {
          key: NOBODY,
          label: t("mobile.shortcuts.agentDefault"),
          sub: t("mobile.shortcuts.agentDefaultSub"),
          subLines: 2,
        },
        ...agents.map((a) => ({
          key: keyOf(a),
          label: a.name,
          ...(several ? { sub: where(a) } : {}),
          ...(a.orgId === orgId && a.place === place ? { leading: { kind: "agent" as const, agentId: a.id } } : {}),
        })),
      ],
    }).then((key) => {
      if (key) setTalkSettings({ agent: agents.find((a) => keyOf(a) === key) ?? null });
    });

  return (
    <Page title={t("mobile.shortcuts.title")}>
      <View style={styles.gap} />
      <GroupedList>
        <GroupedRow
          key="on"
          icon="mic"
          label={t("mobile.shortcuts.on")}
          labelLines={2}
          toggle={settings.enabled}
          onPress={() => setTalkSettings({ enabled: !settings.enabled })}
        />
        {settings.enabled ? (
          <GroupedRow
            key="agent"
            icon="agent"
            label={t("mobile.shortcuts.agent")}
            value={settings.agent?.name ?? t("mobile.shortcuts.agentDefault")}
            {...(settings.agent && several ? { sub: where(settings.agent) } : {})}
            menu
            onPress={pick}
          />
        ) : null}
      </GroupedList>
      {settings.enabled ? (
        <>
          <GroupedHeader>{t("mobile.shortcuts.modeTitle")}</GroupedHeader>
          <GroupedList>
            <GroupedRow
              key="voice"
              icon="waveform"
              label={t("mobile.shortcuts.modeVoice")}
              sub={t("mobile.shortcuts.modeVoiceSub")}
              subLines={3}
              checked={settings.mode === "voice"}
              onPress={() => setTalkSettings({ mode: "voice" })}
            />
            <GroupedRow
              key="dictate"
              icon="mic"
              label={t("mobile.shortcuts.modeDictate")}
              sub={t("mobile.shortcuts.modeDictateSub")}
              subLines={3}
              checked={settings.mode === "dictate"}
              onPress={() => setTalkSettings({ mode: "dictate" })}
            />
          </GroupedList>
          <View style={styles.gap} />
          <GroupedList>
            {/* A tap in the app is the person's own: it starts as a button would. */}
            <GroupedRow key="test" label={t("mobile.shortcuts.test")} onPress={() => pressTalk({}, true)} />
          </GroupedList>
          {!talkEntry.available() ? null : Platform.OS === "android" ? <AndroidSteps /> : <IosSteps />}
        </>
      ) : null}
    </Page>
  );
}

/**
 * Where each iPhone button is set up: the phone's own places, in order. The Action Button first, both ways
 * (docs/adr/doug-0155-iphone-action-button-dictation.md): iOS 18's control (pressed again, it sends what it recorded),
 * then a shortcut, for older iPhones or a Shortcuts automation.
 */
const IOS_STEPS = ["control", "action", "lock", "siri", "backTap"] as const;

function IosSteps() {
  const { t } = useTranslation();
  return (
    <>
      <GroupedHeader>{t("mobile.shortcuts.ios.title")}</GroupedHeader>
      <GroupedList>
        {IOS_STEPS.map((step) => (
          <GroupedRow
            key={step}
            label={t(`mobile.shortcuts.ios.${step}`)}
            labelLines={2}
            sub={t(`mobile.shortcuts.ios.${step}Steps`)}
            subLines={0}
          />
        ))}
        <GroupedRow
          key="open"
          label={t("mobile.shortcuts.ios.openApp")}
          chevron
          onPress={() => openLink("shortcuts://")}
        />
      </GroupedList>
      <GroupedFooter>{t("mobile.shortcuts.ios.locked")}</GroupedFooter>
    </>
  );
}

const styles = StyleSheet.create({ gap: { height: 16 } });
