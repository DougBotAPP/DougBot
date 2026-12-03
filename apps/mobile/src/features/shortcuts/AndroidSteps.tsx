import { useState } from "react";
import { useTranslation } from "react-i18next";
import { GroupedFooter, GroupedHeader, GroupedList, GroupedRow, useToast } from "@/ui";
import { androidTalk } from "./android";

/**
 * Where each Android button is set up (docs/adr/doug-0126-talk-from-the-button.md). What the app can ask the system to
 * add is one tap; the keys, whose settings no app can open, are steps.
 */
export function AndroidSteps() {
  const native = androidTalk;
  const { t } = useTranslation();
  const toast = useToast();
  const [state, setState] = useState(() => native?.state() ?? null);
  if (!native || !state) return null;
  const failed = () => toast({ title: t("mobile.app.failed"), icon: "x" });
  const addTile = () =>
    void native.addTile().then((result) => {
      if (result === "there") toast({ title: t("mobile.talkAndroid.tileThere"), icon: "check" });
      else if (result === "failed") failed();
    }, failed);
  const run = (what: () => Promise<unknown>) =>
    void what().then(() => setState(native.state()), failed);
  return (
    <>
      <GroupedHeader>{t("mobile.talkAndroid.title")}</GroupedHeader>
      <GroupedList>
        <GroupedRow
          key="long"
          label={t("mobile.talkAndroid.longPress")}
          labelLines={2}
          sub={t("mobile.talkAndroid.longPressSteps")}
          subLines={0}
        />
        <GroupedRow
          key="tile"
          label={t("mobile.talkAndroid.tile")}
          labelLines={2}
          sub={t(`mobile.talkAndroid.${state.canAddTile ? "tileAdd" : "tileSteps"}`)}
          subLines={0}
          {...(state.canAddTile ? { chevron: true, onPress: addTile } : {})}
        />
        <GroupedRow
          key="widget"
          label={t("mobile.talkAndroid.widget")}
          labelLines={2}
          sub={t(`mobile.talkAndroid.${state.canAddWidget ? "widgetAdd" : "widgetSteps"}`)}
          subLines={0}
          {...(state.canAddWidget ? { chevron: true, onPress: () => run(() => native.addWidget()) } : {})}
        />
      </GroupedList>
      <GroupedHeader>{t("mobile.talkAndroid.keys")}</GroupedHeader>
      <GroupedList>
        <GroupedRow
          key="icon"
          label={t("mobile.talkAndroid.icon")}
          labelLines={2}
          sub={t(`mobile.talkAndroid.${state.samsung ? "iconSamsung" : "iconSub"}`)}
          subLines={0}
          toggle={state.icon}
          onPress={() => run(() => native.setIcon(!state.icon))}
        />
        <GroupedRow
          key="gesture"
          label={t(`mobile.talkAndroid.${state.samsung ? "routines" : "gesture"}`)}
          labelLines={2}
          sub={t(`mobile.talkAndroid.${state.samsung ? "routinesSteps" : "gestureSteps"}`)}
          subLines={0}
        />
        <GroupedRow
          key="assistant"
          label={t("mobile.talkAndroid.assistant")}
          labelLines={2}
          sub={t("mobile.talkAndroid.assistantSub")}
          subLines={0}
          toggle={state.assistant}
          onPress={() => run(() => native.setAssistant(!state.assistant))}
        />
        {state.assistant ? (
          <GroupedRow
            key="choose"
            label={t("mobile.talkAndroid.choose")}
            labelLines={2}
            chevron
            onPress={() => run(() => native.openAssistantSettings())}
          />
        ) : null}
      </GroupedList>
      <GroupedFooter>{t("mobile.talkAndroid.locked")}</GroupedFooter>
    </>
  );
}
