import { expect, test } from "bun:test";
import type { ProposedRoutine } from "@dougbot/client";
import { timezoneName } from "@dougbot/client/lib/routines";
import { ptBR, STRINGS } from "@dougbot/i18n";
import i18next from "i18next";
import { proposedRoutineWhen as phone } from "../../mobile/src/features/routines/rule";
import { defaultRule, toApiRule, proposedRoutineWhen as web } from "../src/lib/recurrence";

// The team card and a proposed agent's card say a routine's schedule in words, never the cron the agent wrote.

const routine = (cron: string): ProposedRoutine => ({
  name: "Pesquisa",
  prompt: "p",
  schedule: cron,
  rule: null,
  cron,
  timezone: "America/Sao_Paulo",
  description: "cron",
  report: "channel" as ProposedRoutine["report"],
  access: "read" as ProposedRoutine["access"],
});

test("a cron no rule holds is said in Portuguese on both apps", async () => {
  const i18n = i18next.createInstance();
  await i18n.init({ lng: "pt-BR", resources: { "pt-BR": { translation: ptBR } }, initAsync: false });
  for (const say of [web, phone]) {
    for (const [cron, time] of [
      ["0 9 */2 * *", "09:00"],
      ["0 8-20 * * *", "08:00"],
    ] as const) {
      const line = say(i18n.t, "pt-BR", routine(cron));
      expect(line).not.toContain("*");
      expect(line).toContain(time);
    }
  }
});

test("375d76252b: hiding the zone in a team proposal removes only its zone label in every language", async () => {
  const now = new Date();
  for (const [locale, translation] of Object.entries(STRINGS)) {
    const i18n = i18next.createInstance();
    await i18n.init({ lng: locale, resources: { [locale]: { translation } }, initAsync: false });
    for (const zone of ["America/Sao_Paulo", "UTC", "Pacific/Kiritimati"]) {
      const rule = toApiRule(defaultRule(zone, now));
      const proposal = { rule, cron: "", schedule: "" };
      for (const say of [web, phone]) {
        const label = say(i18n.t, locale, proposal, now, false);
        expect(label).toContain(rule.times?.[0] ?? "09:00");
        expect(say(i18n.t, locale, proposal, now)).toBe(`${label} (${timezoneName(zone, locale)})`);
      }
    }
  }
});
