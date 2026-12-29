import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ApiClient } from "@dougbot/client";
import { cleanup } from "@testing-library/react";
import { draftOf, parseTypedNumber } from "@/components/live/slides/ChartDialog";
import { splitTrailingNote } from "@/components/PlanUsage";
import { compileWhatsAppMentions } from "@/components/whatsapp/mentions";
import { HomeWidgets } from "@/components/widgets/HomeWidgets";
import { inlineMarkdown } from "@/lib/wiki-rich";
import { createFakeApi, seedState } from "./fake-api";
import { renderPage, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("wiki-rich inline wrap", () => {
  test("moves edge spaces outside formatting marks and keeps whitespace-only unchanged", () => {
    const el = document.createElement("p");
    el.innerHTML = "<b>  texto central  </b><i>   </i><s> fim </s>";
    expect(inlineMarkdown(el)).toBe("  **texto central**      ~~fim~~ ");
  });

  test("handles long whitespace runs in linear time without regex backtracking", () => {
    const spaces = " ".repeat(50_000);
    const el = document.createElement("p");
    el.innerHTML = `<b>${spaces}palavra${spaces}</b><i>${spaces}</i>`;
    const started = performance.now();
    const md = inlineMarkdown(el);
    const elapsed = performance.now() - started;
    expect(md).toBe(`${spaces}**palavra**${spaces}${spaces}`);
    expect(elapsed).toBeLessThan(200);
  });
});

describe("PlanUsage splitTrailingNote", () => {
  const reference = /^(.*\S)\s+(\(.+\))$/;

  test("matches the trailing parenthetical split across normal and edge cases", () => {
    const cases = [
      "US$ 0,32 de US$ 50,00 (padrão do workspace)",
      "a (b)",
      "a   (b)",
      "a (um) (dois)",
      "a (um (dois))",
      "a (um) ()",
      "a ()",
      "sem nota",
      "colado(nota)",
      "   (so espacos antes)",
      "linha um\n(nota)",
      "a\n   (b) (c)",
      "a (b)\n   (c)",
      "a\nb (c)",
      "\n(b)",
      "",
    ];
    for (const input of cases) {
      const ref = reference.exec(input);
      const expected: [string, string] | null = ref ? [ref[1] ?? "", ref[2] ?? ""] : null;
      expect(splitTrailingNote(input)).toEqual(expected);
    }

    // Exhaustive parity check over short alphabet strings containing spaces, newlines and parens.
    const alphabet = ["a", " ", "\n", "(", ")"];
    const checkDepth = (prefix: string, left: number) => {
      if (left === 0) {
        const ref = reference.exec(prefix);
        const expected: [string, string] | null = ref ? [ref[1] ?? "", ref[2] ?? ""] : null;
        expect(splitTrailingNote(prefix)).toEqual(expected);
        return;
      }
      for (const ch of alphabet) checkDepth(prefix + ch, left - 1);
    };
    checkDepth("", 5);
  });

  test("handles adversarial whitespace strings in linear time", () => {
    const noClose = `US$ 1${" ".repeat(50_000)}x`;
    const emptyParens = `US$ 1${" ".repeat(50_000)}()`;
    const withNote = `US$ 1${" ".repeat(50_000)}(nota)`;
    const started = performance.now();
    expect(splitTrailingNote(noClose)).toBeNull();
    expect(splitTrailingNote(emptyParens)).toBeNull();
    expect(splitTrailingNote(withNote)).toEqual(["US$ 1", "(nota)"]);
    expect(performance.now() - started).toBeLessThan(200);
  });
});

describe("ChartDialog number parsing and drafts", () => {
  test("parses localized numbers and handles dot decimals in comma locales", () => {
    expect(parseTypedNumber("1.234,5", "pt-BR")).toBe(1234.5);
    expect(parseTypedNumber("2.5", "pt-BR")).toBe(2.5);
    expect(parseTypedNumber("1,234.5", "en-US")).toBe(1234.5);
    expect(parseTypedNumber("   ", "pt-BR")).toBeNull();
    expect(parseTypedNumber("abc", "en-US")).toBeNull();
    expect(parseTypedNumber("1234.5", "invalid-locale-@@@")).toBe(1234.5);
  });

  test("formats initial and existing drafts consistently across repeated calls", () => {
    const fresh = draftOf(null, "pt-BR", { item: "Item", series: "Série" });
    expect(fresh.labels).toEqual(["Item 1", "Item 2", "Item 3"]);
    expect(fresh.series[0]?.values).toEqual(["3", "5", "2"]);
    expect(fresh.value).toBe("42");

    const existing = draftOf(
      {
        type: "bar",
        title: "Vendas",
        labels: ["Jan", "Fev"],
        series: [{ name: "Meta", values: [1234.5, 0.25] }],
      },
      "pt-BR",
      { item: "Item", series: "Série" },
    );
    expect(existing.series[0]?.values).toEqual(["1234,5", "0,25"]);
  });
});

describe("WhatsApp mentions single-pass compilation", () => {
  test("prefers longer overlapping prefixes and deduplicates JIDs in one pass", () => {
    const jidLong = "5511911110001@s.whatsapp.net";
    const jidShort = "5511911110002@s.whatsapp.net";
    const res = compileWhatsAppMentions(
      "Oi @Ana Maria, @Ana e @Ana Maria!",
      [
        { token: "Ana", jid: jidShort },
        { token: "Ana Maria", jid: jidLong },
        { token: "Ana Maria", jid: jidShort },
      ],
      [],
    );
    expect(res.text).toBe("Oi @5511911110001, @5511911110002 e @5511911110001!");
    expect(res.mentions).toEqual([jidLong, jidShort]);
  });

  test("compiles large picked mention lists efficiently", () => {
    const picked = Array.from({ length: 200 }, (_, i) => ({
      token: `Contato ${i}`,
      jid: `551190000${String(i).padStart(4, "0")}@s.whatsapp.net`,
    }));
    const body = "Aviso para @Contato 12, @Contato 199 e @Contato 0 sobre a entrega.";
    const started = performance.now();
    const res = compileWhatsAppMentions(body, picked, []);
    const elapsed = performance.now() - started;
    expect(res.text).toBe("Aviso para @5511900000012, @5511900000199 e @5511900000000 sobre a entrega.");
    expect(res.mentions).toHaveLength(3);
    expect(elapsed).toBeLessThan(200);
  });
});

describe("HomeWidgets query gating", () => {
  test("does not request disabled widget endpoints on Home load", async () => {
    const state = seedState({ authConfig: { approvalPortal: true } });
    state.approvals = [];
    if (state.me?.organizations[0]) {
      state.me.organizations[0].chatPrefs = {
        ...state.me.organizations[0].chatPrefs,
        homeWidgets: ["decisions", "working"],
      };
    }
    const api = createFakeApi(state);
    let videoReviewCalls = 0;
    api.videoReviews = {
      ...(api.videoReviews ?? ({} as NonNullable<ApiClient["videoReviews"]>)),
      list: async () => {
        videoReviewCalls += 1;
        return { reviews: [] };
      },
    };
    const calendarSpy = spyOn(api.calendar, "range");
    const missionsSpy = spyOn(api.missions, "list");
    const routinesSpy = spyOn(api.routines, "list");
    const approvalsSpy = spyOn(api.approvals, "list");
    const portalSpy = api.portal ? spyOn(api.portal, "overview") : null;

    await renderPage(
      <div className="page page--list home">
        <HomeWidgets />
      </div>,
      { api, org: true },
    );
    await settle(6);

    expect(videoReviewCalls).toBe(0);
    expect(calendarSpy).toHaveBeenCalledTimes(0);
    expect(missionsSpy).toHaveBeenCalledTimes(0);
    expect(routinesSpy).toHaveBeenCalledTimes(0);
    expect(approvalsSpy).toHaveBeenCalledTimes(0);
    expect(portalSpy).not.toBeNull();
    expect(portalSpy?.mock.calls.length).toBe(0);
  });

  test("fetches review, agenda, tasks, routines, and portal endpoints when those widgets are enabled", async () => {
    const state = seedState({ authConfig: { approvalPortal: true } });
    state.approvals = [];
    if (state.me?.organizations[0]) {
      state.me.organizations[0].chatPrefs = {
        ...state.me.organizations[0].chatPrefs,
        homeWidgets: ["review", "agenda", "tasks", "routines", "portal"],
      };
    }
    const api = createFakeApi(state);
    let videoReviewCalls = 0;
    api.videoReviews = {
      ...(api.videoReviews ?? ({} as NonNullable<ApiClient["videoReviews"]>)),
      list: async () => {
        videoReviewCalls += 1;
        return { reviews: [] };
      },
    };
    const calendarSpy = spyOn(api.calendar, "range");
    const missionsSpy = spyOn(api.missions, "list");
    const routinesSpy = spyOn(api.routines, "list");
    const portalSpy = api.portal ? spyOn(api.portal, "overview") : null;

    await renderPage(
      <div className="page page--list home">
        <HomeWidgets />
      </div>,
      { api, org: true },
    );
    await settle(6);

    expect(videoReviewCalls).toBeGreaterThan(0);
    expect(calendarSpy.mock.calls.length).toBeGreaterThan(0);
    expect(missionsSpy.mock.calls.length).toBeGreaterThan(0);
    expect(routinesSpy.mock.calls.length).toBeGreaterThan(0);
    expect(portalSpy).not.toBeNull();
    expect(portalSpy?.mock.calls.length).toBeGreaterThan(0);
  });
});
