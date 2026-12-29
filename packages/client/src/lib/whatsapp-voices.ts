import { isFeminineName } from "@dougbot/i18n/names";
import type { WhatsAppVoice, WhatsAppVoices } from "../whatsapp/types";

/** Where a voice stands in the list, in the order it is shown. */
export type VoiceGroup = "recommended" | "own" | "portuguese" | "other";

/** The words a voice's line takes, the same on the web and the phone. */
export interface VoiceWords {
  genders: Record<NonNullable<WhatsAppVoice["gender"]>, string>;
  tones: Record<NonNullable<WhatsAppVoice["tone"]>, string>;
}

/** The voices in the order they are shown, each with the group it opens or goes on. */
export function groupedVoices(voices: WhatsAppVoice[]): { group: VoiceGroup; voice: WhatsAppVoice }[] {
  const recommended: { group: VoiceGroup; voice: WhatsAppVoice }[] = [];
  const own: { group: VoiceGroup; voice: WhatsAppVoice }[] = [];
  const portuguese: { group: VoiceGroup; voice: WhatsAppVoice }[] = [];
  const other: { group: VoiceGroup; voice: WhatsAppVoice }[] = [];
  for (let i = 0; i < voices.length; i++) {
    const voice = voices[i] as WhatsAppVoice;
    if (voice.group === "recommended") recommended.push({ group: "recommended", voice });
    else if (voice.group === "own") own.push({ group: "own", voice });
    else if (voice.language === "pt") portuguese.push({ group: "portuguese", voice });
    else other.push({ group: "other", voice });
  }
  for (let i = 0; i < own.length; i++) recommended.push(own[i] as { group: VoiceGroup; voice: WhatsAppVoice });
  for (let i = 0; i < portuguese.length; i++)
    recommended.push(portuguese[i] as { group: VoiceGroup; voice: WhatsAppVoice });
  for (let i = 0; i < other.length; i++) recommended.push(other[i] as { group: VoiceGroup; voice: WhatsAppVoice });
  return recommended;
}

/** "feminina, natural": how it sounds, in the reader's words, nothing the provider wrote. */
export const voiceSounds = (v: WhatsAppVoice, words: VoiceWords) =>
  [v.gender && words.genders[v.gender], v.tone && words.tones[v.tone]].filter(Boolean).join(", ");

/** "Ana Alice, feminina, natural": the name and how it sounds, on one line. */
export const voiceLine = (v: WhatsAppVoice, words: VoiceWords) =>
  [v.name, voiceSounds(v, words)].filter(Boolean).join(", ");

/** The voice a number speaks in when nobody picked one: the one that goes with its agent's name. */
export function defaultVoiceOf(voices: WhatsAppVoices, agentName: string) {
  return (isFeminineName(agentName) && voices.defaultFemale) || voices.default;
}
