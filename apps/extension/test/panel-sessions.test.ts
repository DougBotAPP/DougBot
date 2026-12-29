import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setupDom } from "../../../packages/ui/testing/dom";
import type { Agent, PanelSession } from "../src/api";
import { buildSessionMenuRow, formatSessionRow, sessionWhen } from "../src/panel-sessions";

setupDom();

const globals = globalThis as { chrome?: unknown };
const originalChrome = globals.chrome;

const messages: Record<string, string> = {
  sessionUntitled: "Sessão sem título",
  sessionNoAgent: "Agente removido",
  sessionHere: "esta aba",
  sessionWorking: "O agente ainda está trabalhando nesta sessão",
  sessionWaiting: "Esperando você",
};

const doug: Agent = { id: "doug", handle: "doug", name: "Doug", role: "Gerente da operação" };
const groupColors = { blue: "#8ab4f8", green: "#81c995" } as const;

beforeEach(() => {
  globals.chrome = { i18n: { getMessage: (key: string) => messages[key] ?? key } };
  document.documentElement.lang = "pt-BR";
});

afterEach(() => {
  if (originalChrome === undefined) delete globals.chrome;
  else globals.chrome = originalChrome;
});

function makeSession(over: Partial<PanelSession> = {}): PanelSession {
  return {
    id: "sess-1",
    channelId: "ch-1",
    agentId: doug.id,
    title: "Analisar o relatório financeiro trimestral completo e preparar resumo executivo detalhado para a diretoria",
    startedAt: "2026-12-15T10:00:00.000Z",
    lastAt: "2026-12-15T14:30:00.000Z",
    state: "idle",
    tabLink: null,
    openedByAgentId: null,
    ...over,
  };
}

describe("panel sessions menu formatting and rendering", () => {
  it("formats long titles with full hover text and keeps agent + metadata cleanly separated", () => {
    const now = new Date("2026-12-16T10:00:00.000Z");
    const session = makeSession({
      title: "Revisar   a apresentação\ncomercial com todos os cases de clientes enterprise e métricas de conversão",
    });
    const data = formatSessionRow(session, {
      agent: doug,
      held: { tabId: 7, color: "blue" },
      currentRoot: null,
      lang: "pt",
      groupColors,
      now,
    });
    expect(data.title).toBe(
      "Revisar a apresentação comercial com todos os cases de clientes enterprise e métricas de conversão",
    );
    expect(data.label.length).toBeGreaterThan(0);
    expect(data.sub).toBe(`Doug · ${sessionWhen(session.lastAt, now)}`);
    expect(data.color).toBe("#8ab4f8");
    expect(data.here).toBe(false);

    let clicked = 0;
    const row = buildSessionMenuRow(data, {
      face: document.createElement("span"),
      onclick: () => {
        clicked++;
      },
    });
    expect(row.classList.contains("menu__row")).toBe(true);
    expect(row.classList.contains("menu__row--two")).toBe(true);
    expect(row.classList.contains("menu__row--line")).toBe(true);
    expect(row.getAttribute("title")).toBe(data.title);
    expect(row.getAttribute("aria-checked")).toBe("false");
    expect(row.querySelector(".menu__text > .menu__label > .menu__color")).not.toBeNull();
    expect(row.querySelector(".menu__text > .menu__label > .menu__line")?.textContent).toBe(data.label);
    expect(row.querySelector(".menu__text > .menu__sub")?.textContent).toBe(data.sub);
    row.click();
    expect(clicked).toBe(1);
  });

  it("marks active, working, waiting and untitled/removed-agent rows without losing metadata", () => {
    const active = formatSessionRow(makeSession({ id: "sess-here", title: "   ", state: "working", agentId: null }), {
      agent: null,
      currentRoot: "sess-here",
      lang: "pt",
      groupColors,
    });
    expect(active.label).toBe("Sessão sem título");
    expect(active.sub).toBe("Agente removido · esta aba");
    expect(active.here).toBe(true);
    const activeRow = buildSessionMenuRow(active, { onclick: () => {} });
    expect(activeRow.getAttribute("aria-checked")).toBe("true");
    expect(activeRow.querySelector(".menu__working")).not.toBeNull();
    expect(activeRow.querySelector(".icon--check")).not.toBeNull();

    const waiting = formatSessionRow(makeSession({ id: "sess-wait", state: "waiting" }), {
      agent: doug,
      currentRoot: null,
      lang: "pt",
      groupColors,
      now: new Date("2026-12-15T16:00:00.000Z"),
    });
    const waitingRow = buildSessionMenuRow(waiting, { onclick: () => {} });
    expect(waitingRow.querySelector(".menu__waiting")).not.toBeNull();
    expect(waitingRow.querySelector(".menu__working")).toBeNull();
  });

  it("enforces narrow-width non-overlapping CSS rules in panel.css and vidro.css", () => {
    const panelCss = readFileSync(join(import.meta.dir, "../static/panel.css"), "utf8");
    const menuBlock = panelCss.slice(panelCss.indexOf(".menu {"), panelCss.indexOf(".menu:hover"));
    expect(menuBlock).toContain("overflow-x: hidden;");

    const rowBlock = panelCss.slice(panelCss.indexOf(".menu__row {"), panelCss.indexOf(".menu__row[hidden]"));
    expect(rowBlock).toContain("width: 100%;");
    expect(rowBlock).toContain("min-width: 0;");
    expect(rowBlock).toContain("height: auto;");

    const textBlock = panelCss.slice(panelCss.indexOf(".menu__text {"), panelCss.indexOf(".menu__ws"));
    expect(textBlock).toContain("gap: 2px;");
    expect(textBlock).toContain("min-width: 0;");

    const lineBlock = panelCss.slice(
      panelCss.indexOf(".menu__row--line .menu__label"),
      panelCss.indexOf(".menu__waiting"),
    );
    expect(lineBlock).toContain("-webkit-line-clamp: 2;");
    expect(lineBlock).toContain("overflow-wrap: anywhere;");
    expect(lineBlock).toContain("text-overflow: ellipsis;");

    const vidroCss = readFileSync(join(import.meta.dir, "../../../packages/ui/src/styles/vidro.css"), "utf8");
    const vdBlock = vidroCss.slice(vidroCss.indexOf(".vd-sessions__row {"), vidroCss.indexOf(".vd-sessionview {"));
    expect(vdBlock).toContain("gap: 2px;");
    expect(vdBlock).toContain("min-width: 0;");
    expect(vdBlock).toContain("-webkit-line-clamp: 2;");
    expect(vdBlock).toContain("overflow-wrap: anywhere;");
  });

  it("animates .connecting__face glow via composited ::after opacity and disables it under reduced motion", () => {
    const panelCss = readFileSync(join(import.meta.dir, "../static/panel.css"), "utf8");
    const faceIdx = panelCss.indexOf(".connecting__face {");
    const afterIdx = panelCss.indexOf(".connecting__face::after {");
    const glowIdx = panelCss.indexOf("@keyframes connecting-glow {");
    const reducedIdx = panelCss.indexOf("@media (prefers-reduced-motion: reduce) {", glowIdx);

    expect(faceIdx).toBeGreaterThan(-1);
    expect(afterIdx).toBeGreaterThan(faceIdx);
    expect(glowIdx).toBeGreaterThan(afterIdx);
    expect(reducedIdx).toBeGreaterThan(glowIdx);

    const faceBlock = panelCss.slice(faceIdx, afterIdx);
    expect(faceBlock).toContain("position: relative;");
    expect(faceBlock).toContain("box-shadow: 0 8px 24px rgba(197, 255, 82, 0.12);");
    expect(faceBlock).not.toContain("connecting-glow");

    const afterBlock = panelCss.slice(afterIdx, panelCss.indexOf(".connecting__face > img"));
    expect(afterBlock).toContain("inset: 0;");
    expect(afterBlock).toContain("border-radius: inherit;");
    expect(afterBlock).toContain("pointer-events: none;");
    expect(afterBlock).toContain("connecting-glow");

    const glowBlock = panelCss.slice(glowIdx, panelCss.indexOf("@keyframes connecting-dot"));
    expect(glowBlock).not.toContain("box-shadow");
    expect(glowBlock).toContain("opacity: 0;");
    expect(glowBlock).toContain("opacity: 1;");

    const reducedBlock = panelCss.slice(reducedIdx, panelCss.indexOf("}", reducedIdx + 40) + 1);
    expect(reducedBlock).toContain(".connecting__face::after");
    expect(reducedBlock).toContain("animation: none;");
  });

  it("formats sessionWhen identically to native locale formatting across languages and dates", () => {
    const now = new Date("2026-12-16T15:00:00.000Z");
    const today = "2026-12-16T10:45:00.000Z";
    const earlier = "2026-12-14T10:45:00.000Z";
    const prevYearSameDay = "2025-12-16T10:45:00.000Z";
    for (const lang of ["pt-BR", "en-US", ""]) {
      document.documentElement.lang = lang;
      const loc = lang || undefined;
      expect(sessionWhen(today, now)).toBe(
        new Date(today).toLocaleTimeString(loc, { hour: "2-digit", minute: "2-digit" }),
      );
      expect(sessionWhen(earlier, now)).toBe(
        new Date(earlier).toLocaleDateString(loc, { day: "numeric", month: "short" }),
      );
      expect(sessionWhen(prevYearSameDay, now)).toBe(
        new Date(prevYearSameDay).toLocaleDateString(loc, { day: "numeric", month: "short" }),
      );
      expect(sessionWhen("not-a-date", now)).toBe("");
    }
  });
});
