import { expect, test } from "bun:test";
import { serverText as catalogText, en, ptBR } from "@dougbot/i18n";
import { LOCALE_CODES } from "@dougbot/i18n/locale";
import { serverText } from "@dougbot/i18n/server";
import { CONNECTION_TEMPLATES, PROACTIVE_TOPICS } from "@dougbot/ui/proactivity";
import { FOLLOW_THROUGH } from "../src/conduct-policy";
import { reviewInstructions } from "../src/connection-review";
import { specialistRondaBrief } from "../src/right-hand-ronda";
import { PROACTIVITY_LEVELS } from "../src/ronda";
import { autoMovedText, autoUpdateText } from "../src/works";

// 10c512c999, 419407ae09, e1cfe9ce01. Background work speaks the reader's language and the anchor promises no ETA.
test("every work anchor and update agrees with the app even with an unknown activity", () => {
  for (const locale of LOCALE_CODES) {
    const anchor = catalogText(locale, "chat.body.work_auto_movedOver");
    expect(anchor).not.toContain("{{");
    expect(anchor).not.toBe("chat.body.work_auto_movedOver");
    for (const minutes of [0, 1, 2, 5, 11, 21, 22, 101, 1000, 1000000]) {
      expect(autoMovedText(locale, minutes)).toBe(anchor);
      const duration = catalogText(locale, "work.duration.minutes", { count: String(minutes) });
      const expected = catalogText(locale, "work.autoUpdate", { duration });
      expect(expected).not.toContain("{{");
      expect(autoUpdateText(locale, minutes)).toBe(expected);
      for (const kind of ["", "unknown", "constructor", "__proto__"])
        expect(autoUpdateText(locale, minutes, { kind, subject: "private" })).toBe(expected);
    }
  }
});

test("legacy connection review matching still uses the exact names persisted in both languages", () => {
  const keys = Object.keys(CONNECTION_TEMPLATES) as (keyof typeof CONNECTION_TEMPLATES)[];
  for (const key of [...keys, "inbox"] as const) {
    const path = `routines.presets.${key}.name`;
    expect(serverText("en", path)).toBe(en.routines.presets[key].name);
    expect(serverText("pt-BR", path)).toBe(ptBR.routines.presets[key].name);
  }
});

// 45f1d863f1. Anticipating follow-up belongs to a scoped review. Preparing a draft confers no right to send it.
test("proactive instructions stay within the assigned review and retain approval limits", () => {
  const proactive = /anticipate the next blocker/i;
  expect(FOLLOW_THROUGH).not.toMatch(proactive);
  for (const kind of ["mail", "connectors", "database", "whatsapp"] as const)
    for (const first of [true, false])
      for (const disabledTopics of [[], ...PROACTIVE_TOPICS.map((t) => [t]), [...PROACTIVE_TOPICS]]) {
        const text = reviewInstructions({ kind, id: "private-id", disabledTopics }, first);
        expect(text).toMatch(proactive);
        expect(text).toContain("Never send, modify, delegate or execute a proposal");
        expect(text).not.toContain("private-id");
        for (const topic of disabledTopics) expect(text).toContain(topic);
      }
  for (const level of PROACTIVITY_LEVELS)
    for (const sources of [{}, { boards: ["private-id"], channels: ["private-id"] }]) {
      const text = specialistRondaBrief({ who: "Ana", agentName: "Ada", level, sources });
      expect(text).toMatch(proactive);
      expect(text).toContain("Never execute external sends or destructive actions without approval");
      expect(text).not.toContain("private-id");
    }
});
