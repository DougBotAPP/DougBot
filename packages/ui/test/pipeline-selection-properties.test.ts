import { expect, test } from "bun:test";
import {
  buildPipelineSteps,
  CONTENT_KINDS,
  formatPortalWeekLabel,
  PIPELINE_STAGES,
  PIPELINE_STATE,
  pipelineWords,
  readPipelineState,
} from "../src/blocks/pipeline";

test("week labels keep the right language across year boundaries and repeated reads", () => {
  for (const year of [2000, 2026, 2100]) {
    for (let month = 0; month < 12; month++) {
      for (const start of [1, 25, 28]) {
        const date = (offset: number) => new Date(Date.UTC(year, month, start + offset));
        const iso = (offset: number) => date(offset).toISOString().slice(0, 10);
        const week = { from: iso(0), to: iso(6) };
        for (const locale of ["pt-BR", "en", "PT", "es"]) {
          const pt = locale.toLowerCase().startsWith("pt");
          const fmt = new Intl.DateTimeFormat(pt ? "pt-BR" : "en-US", { month: "short", timeZone: "UTC" });
          const name = (offset: number) => fmt.format(date(offset)).replace(/\.$/, "");
          const crosses = date(0).getUTCMonth() !== date(6).getUTCMonth();
          const range = pt
            ? `${iso(0).slice(-2)}${crosses ? ` ${name(0)}` : ""} a ${iso(6).slice(-2)} ${name(6)}`
            : `${name(0)} ${start} to ${crosses ? `${name(6)} ` : ""}${date(6).getUTCDate()}`;
          const label = formatPortalWeekLabel({ name: "A", week }, locale);
          expect(label).toBe(`A · ${range}`);
          expect(formatPortalWeekLabel({ name: label, week }, locale)).toBe(label);
        }
      }
    }
  }
});

test("each content kind has the right four labels and a single advancing frontier", () => {
  for (const locale of ["pt", "en"]) {
    const w = pipelineWords(locale).steps;
    for (const kind of CONTENT_KINDS) {
      const startsEarly = kind === "ideas" || kind === "schedule";
      const expected = startsEarly
        ? [kind === "ideas" ? w.idea : w.schedule, w.copy, w.production, w.portal]
        : kind === "reel"
          ? [w.script, w.edit, w.review, w.portal]
          : [w.copy, w.production, w.review, w.portal];
      for (const stage of PIPELINE_STAGES) {
        const steps = buildPipelineSteps(kind, stage, false, locale);
        expect(steps.map((s) => s.label)).toEqual(expected);
        const cursor = steps.findIndex((s) => s.status === "current");
        expect(cursor).toBeGreaterThanOrEqual(0);
        const next = buildPipelineSteps(kind, stage, true, locale);
        expect(next.map((s) => s.status)).toEqual(
          steps.map((_, i) => (i <= cursor ? "done" : i === cursor + 1 ? "current" : "upcoming")),
        );
      }
    }
  }
});

test("pipeline and execution links accept the same string fields and preserve absence", () => {
  const keys = ["cardId", "client", "listId", "listName", "taskId", "agentId", "agentName", "postId"];
  for (const key of keys) {
    for (const value of ["", "id", null, 0, true, {}, []]) {
      const execution = { id: "x", at: "y", by: "z", action: "create_card_only", [key]: value };
      const raw = { contentKind: "image", stage: "copy", executions: [execution], [key]: value };
      const state = readPipelineState({ [PIPELINE_STATE]: raw });
      for (const row of [state, state?.executions[0]]) {
        expect(row).toHaveProperty(key, typeof value === "string" ? value : null);
        expect(keys.filter((field) => row && field in row)).toEqual([key]);
      }
    }
  }
});
