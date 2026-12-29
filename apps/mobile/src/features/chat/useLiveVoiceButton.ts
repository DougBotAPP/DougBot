import { useLiveVoice } from "@dougbot/client";
import { useCallback, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Alert } from "react-native";
import { useCallAction } from "../call/CallButton";
import { useOrgId } from "../shared/hooks";
import { useVoiceCredits } from "../voice/useVoiceCredits";
import { liveVoiceReady } from "./live-voice";

function useLatest(fn: () => void): () => void {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback(() => ref.current(), []);
}

/**
 * The composer's green waveform button (rule 12 of the redesign, and the owner's "Voz ao vivo" must ship): it starts
 * the conversation's live voice through the call code that already exists (`useCallAction`: an agent's DM calls the
 * agent, a group starts or joins its voice room, a call on already opens). Where the workspace has no voice on, it says
 * why in lay words and how to turn it on: who may configure it is told where, anyone else whom to ask.
 */
export function useLiveVoiceButton(channelId: string, title: string, dmAgentId: string | null) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const status = useLiveVoice(orgId).data;
  const call = useCallAction(channelId, title, dmAgentId);
  const label = dmAgentId ? t("mobile.vidro.chat.liveVoiceWith", { name: title }) : t("mobile.vidro.chat.liveVoice");
  const onPress = useLatest(() => {
    if (liveVoiceReady(status)) {
      call.run();
      return;
    }
    Alert.alert(
      t("mobile.vidro.chat.voiceOffTitle"),
      status?.editable ? t("mobile.vidro.chat.voiceOffOwner") : t("mobile.vidro.chat.voiceOffAsk"),
    );
  });
  return useMemo(() => ({ label, onPress }), [label, onPress]);
}

/**
 * The composer's green microphone where voice messages are off here (the server has nothing that makes out words, or
 * the workspace turned them off): a tap says so instead of recording. Off for want of credits, it says that, with the
 * balance, and offers to add them where this phone may. The green button records a voice message; live voice is the
 * waveform in the bar.
 */
export function useVoiceMessagesOffHint() {
  const { t } = useTranslation();
  const credits = useVoiceCredits();
  const label = t("voice.record");
  const onPress = useLatest(() => {
    if (!credits) {
      Alert.alert(t("voice.settings.noEngine"));
      return;
    }
    const { title, body, add } = credits;
    const buttons = add
      ? [
          { text: t("common.cancel"), style: "cancel" as const },
          { text: t("wallet.add"), onPress: add },
        ]
      : [{ text: t("common.close") }];
    Alert.alert(title, body, buttons);
  });
  return useMemo(() => ({ label, onPress }), [label, onPress]);
}
