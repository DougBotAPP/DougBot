import { expect, test } from "bun:test";
import { defaultVoiceOf, groupedVoices, type VoiceWords, voiceLine } from "../src/lib/whatsapp-voices";
import type { WhatsAppVoice } from "../src/whatsapp/types";

const words: VoiceWords = {
  genders: { male: "masculina", female: "feminina" },
  tones: { natural: "natural", calm: "calma", clear: "clara", lively: "animada", confident: "firme" },
};
const voice = (id: string, more: Partial<WhatsAppVoice> = {}): WhatsAppVoice => ({ id, name: id, labels: [], ...more });

test("the recommended voices come first, then the account's own, Portuguese, and the rest", () => {
  const groups = groupedVoices([
    voice("en", { group: "other", language: "en" }),
    voice("pt", { group: "other", language: "pt" }),
    voice("mine", { group: "own" }),
    voice("best", { group: "recommended", language: "pt" }),
    // A server of before the groups says none: it is listed still.
    voice("old"),
  ]);
  expect(groups.map((g) => `${g.group}:${g.voice.id}`)).toEqual([
    "recommended:best",
    "own:mine",
    "portuguese:pt",
    "other:en",
    "other:old",
  ]);
});

test("a voice is said in the reader's words, never the provider's", () => {
  expect(voiceLine(voice("Ana", { gender: "female", tone: "calm", labels: ["brazilian"] }), words)).toBe(
    "Ana, feminina, calma",
  );
  expect(voiceLine(voice("Ana", { labels: ["american"] }), words)).toBe("Ana");
});

test("with none picked, the voice goes with the agent's name, as the server speaks", () => {
  const voices = { on: true, default: "m", defaultFemale: "f", voices: [] };
  expect([defaultVoiceOf(voices, "Sofia"), defaultVoiceOf(voices, "Léo"), defaultVoiceOf(voices, "")]).toEqual([
    "f",
    "m",
    "m",
  ]);
  expect(defaultVoiceOf({ on: true, default: "m", voices: [] }, "Sofia")).toBe("m");
});
