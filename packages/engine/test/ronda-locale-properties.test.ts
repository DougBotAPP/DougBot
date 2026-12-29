import { expect, test } from "bun:test";
import { en, proactivityEn, proactivityPtBR, ptBR } from "@dougbot/i18n";
import { serverText } from "@dougbot/i18n/server";
import { PROACTIVE_SOURCES, PROACTIVE_TOPICS } from "@dougbot/ui/proactivity";

test("local notices keep every sector, topic and digest label in both languages", () => {
  for (const [code, words, activity] of [
    ["en", en, proactivityEn],
    ["pt-BR", ptBR, proactivityPtBR],
  ] as const) {
    for (const source of PROACTIVE_SOURCES)
      expect(serverText(code, `ronda.sectors.${source}`)).toBe(words.ronda.sectors[source]);
    for (const topic of PROACTIVE_TOPICS)
      expect(serverText(code, `proactivity.topics.${topic}`)).toBe(activity.topics[topic]);
    expect(serverText(code, "proactivity.follow")).toBe(activity.follow);
  }
});
