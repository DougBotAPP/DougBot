import type { Message, MessageVoice } from "@dougbot/client";
import { VOICE_WAITING, voiceLocalUrl } from "@dougbot/client";
import { voiceAudioGone, voiceAudioUrl, voiceExpired, voiceFixLine, voiceParts } from "@dougbot/client/lib/voice";
import { Icon, VoicePlayer } from "@dougbot/ui";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { voicePlayerLabels } from "@/lib/voice-labels";
import { setVoiceSpeed, useVoiceSpeed } from "@/lib/voice-speed";
import "./voice-review.css";

/**
 * A voice message (ADR 0100): the recording's player, with its words alone (the text typed beside it shows above it,
 * as the message's text). Its words stay closed until opened there; one still on its way
 * plays from this device. An expired one says so, by its date or by the server's 410.
 */
export function ChatVoice({ message, voice }: { message: Message; voice: MessageVoice }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const url = message.local ? voiceLocalUrl(message.clientId) : voiceAudioUrl(org.id, voice.clipId);
  const speed = useVoiceSpeed();
  const isGone = useCallback(() => (url ? voiceAudioGone(url) : Promise.resolve(false)), [url]);
  if (!url) return null;
  // The voice eraser (ADR 0100, addendum 2026-12-15): what its sender put right; the audio still says it as recorded.
  const fixed = voiceFixLine(voice);
  const player = (
    <VoicePlayer
      src={url}
      peaks={voice.peaks}
      durationMs={voice.durationMs}
      expired={voiceExpired(voice)}
      isGone={message.local ? undefined : isGone}
      words={voiceParts(message).words}
      speed={speed}
      onSpeed={setVoiceSpeed}
      note={
        message.meta?.[VOICE_WAITING] === true ? (
          <>
            <Icon name="clock" size={14} /> {t("voice.waiting")}
          </>
        ) : undefined
      }
      labels={voicePlayerLabels(t)}
    />
  );
  if (!fixed) return player;
  return (
    <div className="chat-voice">
      {player}
      <p className="chat-voice__fixed" title={t("voiceReview.fixedHint")}>
        <Icon name="edit" size={14} />
        <span>{t("voiceReview.fixedLine", { fixes: fixed })}</span>
      </p>
    </div>
  );
}
