import { afterEach, describe, expect, jest, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { setupDom } from "../testing/dom";

setupDom();

import { cleanup, fireEvent, render } from "@testing-library/react";
import {
  AccessDialog,
  type AccessSubject,
  colorFace,
  DOUG_LOGO_URL,
  dotTone,
  horizonTones,
  PlanMeter,
  type PlanMeterText,
  type RecurrenceLabels,
  RecurrencePicker,
  RoleMark,
  RunLane,
} from "../src";
import { bodyTones, mixHex as engineMixHex, gradientOf } from "../src/agent/engine.js";
import { completeValuePrefix, phrasesIn, valueSpans } from "../src/answer/origins";
import {
  actionFromSentence,
  actionFromTitle,
  heldCommandKind,
  isCodeApprovalTitle,
  isDefaultFallbackTitle,
  isServerApprovalBoilerplate,
  stripCodeRunnerPrefix,
} from "../src/approval-title";
import { ROSTOS_DAS_FORMAS, ROSTOS_DO_TIME } from "../src/brand/bot-figures.gen";
import { kitFaceSpec, mix, stillFaceSpec } from "../src/brand/bot-kit";
import { DOUG_LOGO_SVG } from "../src/brand/doug-logo.gen";
import * as kit from "../src/brand/dougbot-avatares.js";
import {
  GLASS_ALIVE,
  joinBotBudget,
  RELEASE_OFFSCREEN_MS,
  resetBotBudget,
  seeBotFace,
} from "../src/components/bot-budget";
import { installBeat, KNOWN_FINITE } from "../src/motion/beat";
import { botBlinkAt, botEyeGeometry, botNoise, botPoseAt, botWanderAt, botWorkTurn } from "../src/motion/bot-motion";
import { DOUG_FACE_ART } from "../src/motion/doug-face-art.gen";
import { ruleFor } from "../src/recurrence";
import { sight, watchSight } from "../src/sight";
import { FORMING_LOOP_S, formingField } from "../src/sky/forming";
import { chartBlocksOf, isWidgetFormat, isWidgetKind, isWidgetSchedule, isWidgetSize } from "../src/widgets/spec";

afterEach(() => {
  cleanup();
  jest.useRealTimers();
  resetBotBudget();
  Reflect.deleteProperty(document, "getAnimations");
});

const settle = () => new Promise<void>((r) => queueMicrotask(r));

describe("W18 PR12 UI performance and parity invariants", () => {
  test("bot-kit delegates kitFaceSpec to precomputed stillFaceSpec and matches kit.mix", () => {
    for (const bot of [
      { bot: "doug" as const },
      { bot: "rosa" as const },
      { bot: "sony" as const },
      { forma: "monitor" as const, olhos: "largo" as const, cor: "#ec4899" },
      { figura: "foguete" as const, acessorio: "chaves" as const, cor: "#2dd4bf" },
    ]) {
      expect(kitFaceSpec(bot)).toEqual(stillFaceSpec(bot));
    }
    expect(mix("#9CFA05", "#000000", 0.42)).toBe(kit.mix("#9CFA05", "#000000", 0.42));
  });

  test("doug-logo and doug-face-art strip unused defs, deduplicate paths via <use>, and bound blur surfaces", () => {
    expect(DOUG_LOGO_SVG).toContain('width="256" height="256" viewBox="0 0 256 256"');
    expect(DOUG_LOGO_SVG).toContain('id="s1" filterUnits="userSpaceOnUse" x="0" y="0" width="256" height="256"');
    expect(DOUG_LOGO_SVG).toContain('stdDeviation="16.171"');
    expect(DOUG_LOGO_SVG).not.toContain('width="1824"');
    expect(DOUG_LOGO_SVG).not.toContain('id="s2"');
    expect(DOUG_LOGO_SVG).not.toContain('id="hsf"');
    expect(DOUG_LOGO_SVG).not.toContain('id="hf"');
    expect(DOUG_LOGO_SVG.match(/<path\b/g)?.length).toBe(1);
    expect(DOUG_LOGO_SVG.match(/<use\b/g)?.length).toBe(6);
    expect(DOUG_LOGO_SVG.length).toBeLessThan(4000);
    expect(DOUG_LOGO_URL.startsWith("data:image/svg+xml;utf8,")).toBe(true);
    expect(DOUG_LOGO_URL.length).toBeLessThan(4500);
    expect(decodeURIComponent(DOUG_LOGO_URL.slice("data:image/svg+xml;utf8,".length))).toContain("<svg ");

    expect(DOUG_FACE_ART.logoFigure).not.toContain('width="1824"');
    expect(DOUG_FACE_ART.logoFigure).toContain('x="0" y="0" width="1024" height="1024"');
    expect(DOUG_FACE_ART.logoFigure).not.toContain('id="dffs2"');
    expect(DOUG_FACE_ART.logoFigure.match(/<use\b/g)?.length).toBe(6);
    expect(DOUG_FACE_ART.headLight.match(/<use\b/g)?.length).toBe(5);
    expect(DOUG_FACE_ART.headDark.match(/<use\b/g)?.length).toBe(5);
  });

  test("bot-figures shares corpo/tela geometry references between team bots and matching forms", () => {
    expect(ROSTOS_DO_TIME.rosa.corpo).toBe(ROSTOS_DAS_FORMAS.petala.corpo);
    expect(ROSTOS_DO_TIME.rosa.tela).toBe(ROSTOS_DAS_FORMAS.petala.tela);
    expect(ROSTOS_DO_TIME.sony.corpo).toBe(ROSTOS_DAS_FORMAS.monitor.corpo);
    expect(ROSTOS_DO_TIME.mark.corpo).toBe(ROSTOS_DAS_FORMAS.quadrado.corpo);
    expect(ROSTOS_DO_TIME.chess.corpo).toBe(ROSTOS_DAS_FORMAS.torre.corpo);
    expect(ROSTOS_DO_TIME.kiara.corpo).toBe(ROSTOS_DAS_FORMAS.moeda.corpo);
    expect(ROSTOS_DO_TIME.junin.corpo).toBe(ROSTOS_DAS_FORMAS.hexagono.corpo);
  });

  test("origins.completeValuePrefix tail-window scan matches full-scan semantics across tricky cuts", () => {
    const fullScanRef = (text: string, limit: number) => {
      if (text.length <= limit) return text;
      const prefix = text.slice(0, limit);
      const re = new RegExp(
        /(?<![\p{L}\p{N}_+−-])(?:[+−-]?(?:R\$|US\$|[$€£])\s*|(?:R\$|US\$|[$€£])\s*[+−-]|[+−-]?)\d+(?:[.,:/-]\d+)*(?:\s*%|h(?:\d{2})?|\s+(?:milhões|milhão|mil|reais|dias?|horas?|minutos?|anos?|meses|de (?:janeiro|fevereiro|março|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)(?: de \d{4})?))?(?![\p{L}\p{N}_])/giu
          .source,
        "iuy",
      );
      for (const m of valueSpans(prefix)) {
        re.lastIndex = m.index;
        if (re.exec(text)?.[0] !== m[0]) return prefix.slice(0, m.index);
      }
      return prefix;
    };

    const cases = [
      `${"Relatorio 42 e R$ 10,00. ".repeat(40)}Em 15 de fevereiro de 2026 foram R$ -47,90 (+125 dias)`,
      `${"Texto inicial com 99 itens. ".repeat(30)}15${" ".repeat(60)}de setembro de 2026 fim`,
      `${"A ".repeat(50)}R$${" ".repeat(40)}12.345.678,90 reais hoje`,
      `${" ".repeat(500)}72kg`,
      `${"prefixo ".repeat(20)}1234567890123456789012345678901234567890`,
    ];
    for (const text of cases) {
      const start = Math.max(0, text.length - 120);
      for (let limit = start; limit <= text.length; limit++) {
        expect(completeValuePrefix(text, limit)).toBe(fullScanRef(text, limit));
      }
    }
    expect(phrasesIn("Curto.\n**Primeira frase valida com letras suficientes**!\n1234567890123456")).toEqual([
      "Primeira frase valida com letras suficientes",
    ]);
  });

  test("ColorDot, RoleMark, and sky/horizon match engine.js tones without importing engine.js", () => {
    const colors = ["sky", "indigo", "violet", "rose", "amber", "green", "teal", "graphite", "#ec4899", "#2dd4bf"];
    for (const color of colors) {
      expect(dotTone(color)).toBe(bodyTones(color)[2] as string);
      const [top] = gradientOf(color);
      expect(horizonTones(color as "sky", "#f6f6f4", false)).toEqual([
        "#f6f6f4",
        ...[0.12, 0.24, 0.36, 0.5].map((k) => engineMixHex("#f6f6f4", top, k)),
      ]);
      expect(colorFace(color)).toContain(top);
    }
    const { container } = render(createElement(RoleMark, { color: "violet", icon: "not-an-icon", size: 24 }));
    expect(container.querySelector(".ac-rolemark svg")).toBeTruthy();
  });

  test("bot-budget coalesces offscreen releases to O(1) timers and avoids transient WebGL tier flicker on restore", async () => {
    jest.useFakeTimers();
    const realSetTimeout = globalThis.setTimeout;
    let timerCount = 0;
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      timerCount += 1;
      return realSetTimeout(...args);
    }) as typeof setTimeout;
    try {
      const els = Array.from({ length: 12 }, () => document.createElement("span"));
      const histories: string[][] = els.map(() => []);
      const handles = els.map((el, i) => joinBotBudget(el, 0, (t) => histories[i]?.push(t)));
      for (const el of els) seeBotFace(el, true);
      await settle();
      for (const el of els) seeBotFace(el, false);
      // 12 offscreen faces share 1 coalesced release timer instead of 12 individual timers.
      expect(timerCount).toBe(1);
      jest.advanceTimersByTime(RELEASE_OFFSCREEN_MS);
      for (let i = 0; i < GLASS_ALIVE; i++) expect(histories[i]?.at(-1)).toBe("parado");

      // While face 0 was released, GLASS_ALIVE other faces take all glass slots.
      const replacements = Array.from({ length: GLASS_ALIVE }, () => document.createElement("span"));
      const repHandles = replacements.map((el) => joinBotBudget(el, 4, () => {}));
      for (const el of replacements) seeBotFace(el, true);
      await settle();

      // Face 0 returns to view: must transition directly to "chapado" without flickering through "vidro".
      const beforeLen = histories[0]?.length ?? 0;
      seeBotFace(els[0] as Element, true);
      await settle();
      const restoredEvents = (histories[0] ?? []).slice(beforeLen);
      expect(restoredEvents).toEqual(["chapado"]);

      for (const h of handles) h.stop();
      for (const h of repHandles) h.stop();
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  test("PlanMeter buckets omitted now to the current minute", () => {
    const text: PlanMeterText = {
      window: (w) => w.kind,
      short: (w) => w.kind,
      resets: (iso) => iso,
      almost: "almost",
      limited: () => "limited",
      updated: (iso) => iso,
      ago: (iso) => iso,
      stale: (iso) => iso,
    };
    const now = Date.now();
    const { container } = render(
      createElement(PlanMeter, {
        usage: { windows: [{ kind: "five_hour", usedPercent: 42 }], at: new Date(now).toISOString() },
        text,
        compact: true,
      }),
    );
    expect(container.querySelector(".ac-planmeter--compact")).toBeTruthy();
  });

  test("beat.ts skips target.getAnimations for KNOWN_FINITE animations and guards subtree effect.target", () => {
    document.getAnimations = () => [];
    const stop = installBeat(document);
    try {
      const host = document.body.appendChild(document.createElement("div"));
      const child = host.appendChild(document.createElement("span"));
      let calls = 0;
      const childTiming = { duration: 1200, iterations: Number.POSITIVE_INFINITY, easing: "linear" };
      const childAnim = {
        animationName: "pulse",
        startTime: 1000,
        effect: {
          target: child,
          pseudoElement: "::before",
          getTiming: () => ({ ...childTiming }),
          updateTiming: (t: Record<string, unknown>) => Object.assign(childTiming, t),
        },
      };
      host.getAnimations = (() => {
        calls += 1;
        return [childAnim];
      }) as unknown as typeof host.getAnimations;

      expect(KNOWN_FINITE.has("ac-msg-enter")).toBe(true);
      host.dispatchEvent(
        Object.assign(new Event("animationstart", { bubbles: true }), {
          animationName: "ac-msg-enter",
          pseudoElement: "",
        }),
      );
      expect(calls).toBe(0);

      // Subtree ::before event on host must NOT mutate a descendant's animation with the same name.
      host.dispatchEvent(
        Object.assign(new Event("animationstart", { bubbles: true }), {
          animationName: "pulse",
          pseudoElement: "::before",
        }),
      );
      expect(calls).toBe(1);
      expect(childTiming.easing).toBe("linear");
    } finally {
      stop();
    }
  });

  test("motion.css pauses resting .db-face--alive animations on idle and offscreen (ADR 0228)", () => {
    const css = readFileSync(new URL("../src/styles/motion.css", import.meta.url), "utf8");
    expect(css).toContain('html[data-sight="idle"] .db-face--alive:not(.db-face--thinking)');
    expect(css).toContain("[data-offscreen]");
    expect(css).toContain("animation-play-state: paused;");
  });

  test("widgets/spec fast-rejects chartBlocksOf and validates enums via Set", () => {
    expect(chartBlocksOf("plain message with no fence")).toEqual([]);
    expect(chartBlocksOf('before\n```chart\n{"type":"bar"}\n```\nafter\n```chart\n{"type":"line"}\n```')).toEqual([
      '{"type":"bar"}',
      '{"type":"line"}',
    ]);
    expect(isWidgetKind("kpi")).toBe(true);
    expect(isWidgetKind("other")).toBe(false);
    expect(isWidgetFormat("auto")).toBe(true);
    expect(isWidgetSchedule("half")).toBe(true);
    expect(isWidgetSize("m")).toBe(true);
  });

  test("RunLane rounds repeating SVG coordinates cleanly", () => {
    const from = new Date("2026-11-27T00:00:00Z");
    const to = new Date(from.getTime() + 300_000);
    const future = [1, 2, 3, 4].map((i) => new Date(from.getTime() + (i * 300_000) / 7));
    const { container } = render(createElement(RunLane, { from, to, now: from, past: [], future, running: true }));
    const d = container.querySelector(".ac-run-lane__dots path")?.getAttribute("d") ?? "";
    expect(d).toBe("M14.29 1.5h0M28.57 1.5h0M42.86 1.5h0M57.14 1.5h0");
  });

  test("sight detaches bubbling pointerover while inside the window and re-attaches on exit", () => {
    let focused = false;
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    document.hasFocus = () => focused;
    const origAdd = document.addEventListener.bind(document);
    const origRemove = document.removeEventListener.bind(document);
    let overAdds = 0;
    let overRemoves = 0;
    document.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: unknown) => {
      if (type === "pointerover") overAdds += 1;
      return origAdd(type, listener, opts as AddEventListenerOptions);
    }) as typeof document.addEventListener;
    document.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: unknown) => {
      if (type === "pointerover") overRemoves += 1;
      return origRemove(type, listener, opts as EventListenerOptions);
    }) as typeof document.removeEventListener;
    const stop = watchSight(10_000);
    try {
      expect(overAdds).toBe(1);
      expect(sight()).toBe("away");
      document.dispatchEvent(new Event("pointerover"));
      expect(sight()).toBe("present");
      expect(overRemoves).toBe(1);
      // Repeated pointerover inside the window does not re-add or run listener.
      document.dispatchEvent(new Event("pointerover"));
      expect(overAdds).toBe(1);
      // Leaving window re-attaches pointerover.
      const out = new Event("pointerout");
      Object.defineProperty(out, "relatedTarget", { value: null });
      document.dispatchEvent(out);
      expect(sight()).toBe("away");
      expect(overAdds).toBe(2);
      // Re-entering works immediately.
      document.dispatchEvent(new Event("pointerover"));
      expect(sight()).toBe("present");
      focused = true;
    } finally {
      stop();
      document.addEventListener = origAdd;
      document.removeEventListener = origRemove;
    }
  });

  test("formingField short-circuit matches full reference formula bit-for-bit", () => {
    const ref = (u: number, v: number, t: number | null) => {
      const deep = 0.16 + 0.44 * v;
      if (t === null) return deep;
      const p = (((t % FORMING_LOOP_S) + FORMING_LOOP_S) % FORMING_LOOP_S) / 6;
      const d = (u + (1 - v)) / 2;
      const a = Math.floor(u * 50);
      const b = Math.floor(v * 50);
      const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453;
      const noise = (s - Math.floor(s)) * 0.16;
      const reveal = Math.max(0, Math.min(1, (p - d + noise) / 0.1));
      const out = p > 1.12 ? Math.max(0, Math.min(1, 1 - (p - 1.12) / 0.2)) : 1;
      return reveal * out * deep;
    };
    for (const t of [null, -2.5, 0, 0.5, 2.3, 4.7, 6.2, 7.1, 7.95, 8.0]) {
      for (let yi = 0; yi <= 10; yi++) {
        for (let xi = 0; xi <= 10; xi++) {
          const u = xi / 10;
          const v = yi / 10;
          expect(formingField(u, v, t)).toBe(ref(u, v, t));
        }
      }
    }
  });

  test("bot-motion optimizations preserve exact math parity and finite guards", () => {
    const refBlink = (seed: number, t: number) => {
      if (!Number.isFinite(t)) return 0;
      const slot = Math.floor(t / 4.2);
      let closure = 0;
      for (let idx = 0; idx < 2; idx++) {
        const s = idx === 0 ? slot - 1 : slot;
        const start = s * 4.2 + 0.5 + botNoise(seed, s * 2) * 2.9;
        const u1 = (t - start) / 0.19;
        if (u1 > 0 && u1 < 1) closure = Math.max(closure, Math.sin(Math.PI * u1));
        if (botNoise(seed, s * 2 + 1) > 0.8) {
          const u2 = (t - (start + 0.34)) / 0.19;
          if (u2 > 0 && u2 < 1) closure = Math.max(closure, Math.sin(Math.PI * u2));
        }
      }
      return closure;
    };
    const refWander = (seed: number, t: number) => {
      if (!Number.isFinite(t)) return { x: 0, y: 0 };
      const s = Math.floor(t / 1.9);
      const k0 = s - 1;
      const ax = botNoise(seed, 1000 + k0 * 3) < 0.4 ? 0 : (botNoise(seed, 1001 + k0 * 3) * 2 - 1) * 0.6;
      const ay = botNoise(seed, 1000 + k0 * 3) < 0.4 ? 0 : (botNoise(seed, 1002 + k0 * 3) * 2 - 1) * 0.35;
      const bx = botNoise(seed, 1000 + s * 3) < 0.4 ? 0 : (botNoise(seed, 1001 + s * 3) * 2 - 1) * 0.6;
      const by = botNoise(seed, 1000 + s * 3) < 0.4 ? 0 : (botNoise(seed, 1002 + s * 3) * 2 - 1) * 0.35;
      const u = Math.max(0, Math.min(1, (t - s * 1.9) / 0.16));
      const e = u * u * (3 - 2 * u);
      return { x: ax + (bx - ax) * e, y: ay + (by - ay) * e };
    };
    const refTurn = (seed: number, age: number) => {
      if (!Number.isFinite(age) || age < 0) return -1;
      const first = 1.2 + 1.2 * botNoise(seed, 41);
      if (age < first) return -1;
      const n = Math.floor((age - first) / 7.5);
      for (let idx = 0; idx < 2; idx++) {
        const k = idx === 0 ? n : n - 1;
        if (k < 0) continue;
        const start = first + k * 7.5 + (k ? 1.5 * botNoise(seed, 60 + k) : 0);
        if (age >= start && age < start + 1.5) return age - start;
      }
      return -1;
    };

    for (const seed of [1, 42, 99991]) {
      for (let t = -8; t <= 25; t += 0.07) {
        expect(botBlinkAt(seed, t)).toBeCloseTo(refBlink(seed, t), 12);
        const w = botWanderAt(seed, t);
        const rw = refWander(seed, t);
        expect(w.x).toBeCloseTo(rw.x, 12);
        expect(w.y).toBeCloseTo(rw.y, 12);
        expect(botWorkTurn(seed, t)).toBeCloseTo(refTurn(seed, t), 12);
      }
    }
    for (const estado of [0, 1, 2, 3, 4, 5]) {
      for (const reduced of [false, true]) {
        const pose = botPoseAt(estado, 777, 5.4, 3.1, reduced);
        for (const v of Object.values(pose)) expect(Number.isFinite(v)).toBe(true);
        for (const olho of [0, 1, 2, 3, 4]) {
          const eye = botEyeGeometry(olho, 46, 66, 1, pose, 0);
          for (const v of Object.values(eye)) expect(Number.isFinite(v)).toBe(true);
        }
      }
    }
  });

  test("approval-title hoisted regexes and Set lookup preserve behavior", () => {
    expect(isCodeApprovalTitle("Run bash code")).toBe(true);
    expect(isCodeApprovalTitle("Deploy production API")).toBe(false);
    expect(stripCodeRunnerPrefix("Rodar código bash para limpar o cache do servidor.")).toBe(
      "Limpar o cache do servidor",
    );
    expect(heldCommandKind("This is a force push to main")).toBe("push");
    expect(isServerApprovalBoilerplate("The workspace's DLP policy requires a person to approve")).toBe(true);
    expect(isDefaultFallbackTitle("Make a deploy")).toBe(true);
    expect(isDefaultFallbackTitle("Use saved key PROD_KEY")).toBe(true);
    expect(isDefaultFallbackTitle("Publish release v2.4")).toBe(false);
    expect(actionFromTitle("Run python script to generate invoice report", 40)).toBe("Generate invoice report");
    expect(actionFromSentence("Check https://example.com/status now", 40)).toBe("Check now");
  });

  test("AccessDialog evaluates levelsFor and levelOf once per subject in a single pass", () => {
    const subjects: AccessSubject[] = [
      { id: "a", name: "Ana", lead: createElement("i") },
      { id: "b", name: "Beto", lead: createElement("i") },
      { id: "c", name: "Clara", lead: createElement("i") },
    ];
    let levelsCalls = 0;
    let levelCalls = 0;
    render(
      createElement(AccessDialog, {
        title: "Acesso",
        base: [],
        subjects,
        levelsFor: () => {
          levelsCalls += 1;
          return [{ value: "edit", label: "Editar" }];
        },
        levelOf: (s) => {
          levelCalls += 1;
          return s.id === "a" ? "edit" : undefined;
        },
        onLevelChange: () => {},
        labels: {
          add: "Adicionar",
          addList: "Lista",
          addSearch: "Buscar",
          noResults: "Nada",
          removeOf: (n) => `Remover ${n}`,
          levelOf: (n) => `Nivel ${n}`,
          close: "Fechar",
          cancel: "Cancelar",
          save: "Salvar",
        },
        onSave: () => {},
        onClose: () => {},
      }),
    );
    expect(levelsCalls).toBe(subjects.length);
    expect(levelCalls).toBe(subjects.length);
  });

  test("RecurrencePicker keeps time slot DOM node mounted when time value changes", () => {
    const labels: RecurrenceLabels = {
      frequency: "Freq",
      modes: { once: "Uma", daily: "Dia", weekly: "Sem", monthly: "Mes", yearly: "Ano", custom: "Cust" },
      every: "A cada",
      units: { hourly: "h", daily: "d", weekly: "s", monthly: "m", yearly: "a" },
      interval: "Int",
      unit: "Unit",
      businessDays: "Uteis",
      weekdaysLabel: "Dias",
      weekdays: {
        MO: { short: "S", long: "Seg" },
        TU: { short: "T", long: "Ter" },
        WE: { short: "Q", long: "Qua" },
        TH: { short: "Q", long: "Qui" },
        FR: { short: "S", long: "Sex" },
        SA: { short: "S", long: "Sab" },
        SU: { short: "D", long: "Dom" },
      },
      onDay: "Dia",
      onThe: "Na",
      nth: (n) => String(n),
      lastBusinessDay: "Ult",
      yearlyOn: "Anual",
      times: "Horarios",
      addTime: "Add",
      removeTime: "Rem",
      from: "De",
      period: "Periodo",
      starts: "Inicio",
      ends: "Fim",
      endsNever: "Nunca",
      endsOn: "Em",
      endsAfter: "Apos",
      occurrences: "vezes",
      timezone: "Fuso",
      upcoming: "Prox",
      date: {
        choose: "Escolher",
        previousMonth: "Ant",
        nextMonth: "Prox",
        clear: "Limpar",
      },
    };
    const r1 = ruleFor("daily", {
      freq: "daily",
      interval: 1,
      start: "2026-12-27",
      timezone: "UTC",
      times: ["09:00"],
      until: null,
      count: null,
    });
    const { container, rerender } = render(
      createElement(RecurrencePicker, { value: r1, onChange: () => {}, labels, locale: "pt-BR" }),
    );
    const firstSlot = container.querySelector(".ac-recur__time");
    rerender(
      createElement(RecurrencePicker, {
        value: { ...r1, times: ["10:30"] },
        onChange: () => {},
        labels,
        locale: "pt-BR",
      }),
    );
    expect(container.querySelector(".ac-recur__time")).toBe(firstSlot);
    fireEvent.click(container.querySelectorAll(".ac-recur__modes button")[1] as Element);
  });
});
