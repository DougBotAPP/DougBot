import type { ComposerVoice, VoicePlayerLabels } from "@dougbot/ui";
import type { TFunction } from "i18next";

export function voicePlayerLabels(t: TFunction): VoicePlayerLabels {
  return {
    play: t("voice.play"),
    pause: t("voice.pausePlay"),
    seek: t("voice.seek"),
    speed: (speed) => t("voice.speedAt", { speed }),
    expired: t("voice.expired"),
    showText: t("voice.showText"),
    hideText: t("voice.hideText"),
    cantPlay: t("voice.cantPlay"),
    retry: t("common.retry"),
  };
}

export function voiceLabels(t: TFunction): ComposerVoice["labels"] {
  return {
    record: t("voice.record"),
    recording: t("voice.recording"),
    finish: t("voice.finish"),
    attachment: t("voice.word"),
    player: voicePlayerLabels(t),
    pause: t("voice.pause"),
    resume: t("voice.resume"),
    discard: t("voice.discard"),
    send: t("voice.send"),
    listen: t("voice.listen"),
    stopListening: t("voice.stopListening"),
    left: (seconds) => t("voice.left", { seconds }),
    askDiscard: t("voice.askDiscard"),
    askDelete: t("voice.askDelete"),
    askKeep: t("voice.askKeep"),
  };
}
