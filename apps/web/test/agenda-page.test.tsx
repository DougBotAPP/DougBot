import { afterAll, afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { Issue } from "@dougbot/client";
import { toYmd } from "@dougbot/client/lib/format";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ADA_ID, createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

// A Wednesday at 10:20.
const NOW = new Date(2026, 10, 18, 10, 20);
setSystemTime(NOW);
afterAll(() => setSystemTime());
afterEach(() => cleanup());

const today = toYmd(NOW);
const at = (h: number, m = 0, day = 0) => new Date(2026, 10, 18 + day, h, m).toISOString();
const click = async (el: Element) => {
  await act(async () => fireEvent.click(el));
  await settle(4);
};
const button = (name: string | RegExp) => screen().getByRole("button", { name });
const line = (title: string) => document.querySelector(`[data-k="t:${title}"]`) as HTMLElement;

/** A day with meetings, tasks with and without a time, and one an agent has ready. */
async function go({ search = "", empty = false } = {}) {
  const state = seedState();
  const api = createFakeApi(state);
  const ids: Record<string, string> = {};
  const range = { from: at(0), to: at(0, 0, 15), lastDay: "2026-12-02" };
  // The workspace's own examples step aside: the day is only what is written here.
  for (const task of (await api.agenda.get(ORG_ID, range)).tasks) await api.issues.delete(ORG_ID, task.id);
  for (const item of (await api.agenda.get(ORG_ID, range)).team) await api.issues.delete(ORG_ID, item.id);
  for (const e of (await api.agenda.get(ORG_ID, range)).events) await api.calendar.remove(ORG_ID, e.id).catch(() => {});
  if (!empty) {
    const meet = (title: string, h: number, m: number, minutes: number, day = 0) =>
      api.calendar.create(ORG_ID, {
        title,
        start: at(h, m, day),
        end: at(h, m + minutes, day),
        recurrence: "none",
        participants: [],
      });
    await meet("Alinhamento do time", 9, 0, 30);
    await meet("Reunião de pauta", 11, 0, 60);
    await meet("Cliente novo", 15, 0, 60);
    await meet("Reunião com Lia", 14, 0, 30, 1);
    await meet("Planejamento mensal", 14, 0, 45, 28);
    const task = async (title: string, day: string | null, time: string | null, minutes: number) => {
      ids[title] = (await api.agenda.create(ORG_ID, { title, day, at: time, minutes })).id;
    };
    await task("Enviar proposta revisada", "2026-11-17", null, 30);
    await task("Responder a contadora", today, null, 15);
    await task("Escolher fotos do cardápio", today, null, 45);
    await task("Ligar para a gráfica", today, at(14), 15);
    await task("Orçamento da reforma", "2026-11-19", at(15, 0, 1), 60);
    await task("Arrumar o estoque", null, null, 30);
    const ready: Issue = await api.issues.create(ORG_ID, {
      title: "Capas da semana",
      assignees: [{ type: "agent", id: ADA_ID }],
    } as Parameters<typeof api.issues.create>[1]);
    await api.issues.update(ORG_ID, ready.id, { status: "in_review" });
  }
  state.calls.length = 0;
  await renderApp(`/org/${ORG_ID}/calendar${search}`, { api });
  await settle(8);
  return { state, api, ids };
}
const calls = (state: Awaited<ReturnType<typeof go>>["state"], method: string) =>
  state.calls.filter((c) => c.method === method).map((c) => c.args[0]);

describe("Agenda: today (docs/adr/doug-0222-agenda.md)", () => {
  test("says how long is free and the one thing to do now, the late one first", async () => {
    await go();
    expect(screen().getByRole("heading", { level: 1 }).textContent).toBe("40\u00a0min livres até 11:00");
    const now = document.querySelector(".agenda-now") as HTMLElement;
    expect(now.textContent).toContain("Enviar proposta revisada");
    expect(now.textContent).toContain("era para ontem");
    // The holes of the day are there to be used.
    expect(screen().getByText("Livre por 2h")).toBeTruthy();
    expect(screen().getByText("Livre até o fim do dia")).toBeTruthy();
    expect(screen().getByRole("link", { name: "Ver e aprovar: Capas da semana" })).toBeTruthy();
  });

  test("Concluir finishes it, the next one takes its place, and Desfazer brings it back", async () => {
    await go();
    await click(button("Concluir"));
    expect((document.querySelector(".agenda-now") as HTMLElement).textContent).toContain("Responder a contadora");
    await click(button("Desfazer"));
    expect((document.querySelector(".agenda-now") as HTMLElement).textContent).toContain("Enviar proposta revisada");
  });

  test("Depois puts it in the next hole", async () => {
    const { state, ids } = await go();
    await click(button("Depois"));
    expect(calls(state, "agenda.plan")).toEqual([
      [{ issueId: ids["Enviar proposta revisada"], day: today, at: at(12) }],
    ]);
  });

  test("Encaixar no dia gives every loose task an hour, once each", async () => {
    const { state, ids } = await go();
    await click(button("Encaixar no dia"));
    expect(calls(state, "agenda.plan")).toEqual([
      [
        { issueId: ids["Responder a contadora"], day: today, at: at(12) },
        { issueId: ids["Escolher fotos do cardápio"], day: today, at: at(12, 15) },
      ],
    ]);
    expect(screen().getByText("Tudo tem lugar no dia.")).toBeTruthy();
  });

  test("a task's name opens when, how long and who: tomorrow in one press", async () => {
    const { state, ids } = await go();
    await click(
      within(line(ids["Ligar para a gráfica"] as string)).getByRole("button", { name: "Ligar para a gráfica" }),
    );
    const when = screen().getByRole("group", { name: "Quando" });
    await click(within(when).getByRole("button", { name: "Amanhã" }));
    expect(calls(state, "agenda.plan")).toEqual([
      [{ issueId: ids["Ligar para a gráfica"], day: "2026-11-19", at: null }],
    ]);
  });

  test("carried with the mouse to a hole, it takes that hour; Esc gives it up", async () => {
    const { state, ids } = await go();
    const id = ids["Responder a contadora"] as string;
    const card = line(id).querySelector(".agenda-task") as HTMLElement;
    const gap = screen().getByText("Livre até o fim do dia");
    const under = document.elementFromPoint;
    document.elementFromPoint = () => gap;
    try {
      const carry = async (end: () => void) => {
        await act(async () => fireEvent.pointerDown(card, { clientX: 5, clientY: 5, button: 0 }));
        await act(async () => fireEvent.pointerMove(window, { clientX: 5, clientY: 60 }));
        expect(document.querySelector(".agenda-gap[data-over]")?.textContent).toStartWith("Soltar às");
        await act(async () => end());
        await settle(4);
      };
      await carry(() => fireEvent.keyDown(window, { key: "Escape" }));
      expect(calls(state, "agenda.plan")).toEqual([]);
      await carry(() => fireEvent.pointerUp(window));
      expect(calls(state, "agenda.plan")).toHaveLength(1);
      expect(document.querySelector(".agenda-fly")).toBeNull();
    } finally {
      document.elementFromPoint = under;
    }
  });

  test("written as it is said, with the taken hour offered another", async () => {
    const { state } = await go();
    const input = screen().getByLabelText("Nova tarefa") as HTMLInputElement;
    await act(async () => fireEvent.change(input, { target: { value: "Ligar pro contador às 15h por 45 min" } }));
    expect(screen().getByText("Nessa hora tem Cliente novo")).toBeTruthy();
    await click(button(/^Usar /));
    await click(button("Adicionar"));
    expect(calls(state, "agenda.create")).toMatchObject([
      { title: "Ligar pro contador", day: today, at: at(16), minutes: 45 },
    ]);
    // What was being written leaves the day once it is a task of it.
    expect(document.querySelector(".agenda-ghost")).toBeNull();
    expect(input.value).toBe("");
    await click(button("Desfazer"));
    expect(state.calls.some((c) => c.method === "issues.delete")).toBe(true);
  });

  test("the typed day sets both the conflict and the time actually saved, including a gap of exactly 30 min", async () => {
    const { state } = await go();
    const input = screen().getByLabelText("Nova tarefa") as HTMLInputElement;
    const write = async (value: string) => {
      await act(async () => fireEvent.change(input, { target: { value } }));
      await settle(4);
    };
    await write("Revisar fotos amanhã às 14h por 45 min");
    expect(screen().getByText("Nessa hora tem Reunião com Lia")).toBeTruthy();
    expect(button("Usar 16:00")).toBeTruthy();
    await write("Revisar fotos em 4 semanas às 14h por 30 min");
    expect(screen().getByText("Nessa hora tem Planejamento mensal")).toBeTruthy();
    expect(button("Usar 14:45")).toBeTruthy();
    await write("Revisar fotos depois de amanhã às 14h por 30 min");
    expect(screen().queryByText(/^Nessa hora tem/)).toBeNull();
    expect(screen().queryByRole("button", { name: /^Usar / })).toBeNull();
    await write("Revisar fotos amanhã às 14h por 30 min");
    await click(button("Usar 14:30"));
    expect(input.value).toBe("Revisar fotos amanhã às 14:30 por 30 min");
    expect(screen().queryByText(/^Nessa hora tem/)).toBeNull();
    await click(button("Adicionar"));
    expect(calls(state, "agenda.create")).toMatchObject([
      { title: "Revisar fotos", day: "2026-11-19", at: at(14, 30, 1), minutes: 30 },
    ]);
  });

  test("a failed check can retry, and a late answer cannot replace the suggestion for a different day", async () => {
    const { api } = await go();
    const input = screen().getByLabelText("Nova tarefa");
    const get = api.agenda.get;
    let release!: () => void;
    const wait = new Promise<void>((done) => {
      release = done;
    });
    let failed = false;
    api.agenda.get = async (orgId, range) => {
      if (range.from === at(0, 0, 28)) {
        if (!failed) {
          failed = true;
          throw new Error("Offline");
        }
        await wait;
      }
      return get(orgId, range);
    };
    const write = async (value: string) => {
      await act(async () => fireEvent.change(input, { target: { value } }));
      await settle(4);
    };
    await write("Revisar fotos em 4 semanas às 14h");
    expect(screen().getByText("Não deu para conferir os horários")).toBeTruthy();
    await click(button("Tentar de novo"));
    expect(screen().getByText("Conferindo horários…")).toBeTruthy();
    await write("Revisar fotos amanhã às 14h");
    expect(button("Usar 14:30")).toBeTruthy();
    release();
    await settle(4);
    expect(screen().getByText("Nessa hora tem Reunião com Lia")).toBeTruthy();
    expect(button("Usar 14:30")).toBeTruthy();
    expect(screen().queryByRole("button", { name: "Usar 14:45" })).toBeNull();
  });

  test("an empty day says how to begin, with the calendar one press away", async () => {
    await go({ empty: true });
    expect(screen().getByRole("heading", { level: 1 }).textContent).toBe("O dia é seu");
    expect(screen().getByText("Escreva a primeira tarefa aqui em cima, do jeito que você fala.")).toBeTruthy();
    expect(screen().getByRole("link", { name: "Conectar o calendário" })).toBeTruthy();
  });
});

describe("Agenda: the week and the calendar", () => {
  test("seven days from today, a task's choices over its card", async () => {
    const { state, ids } = await go({ search: "?view=week" });
    expect(document.querySelectorAll(".agenda-wday")).toHaveLength(7);
    await click(button(/^Orçamento da reforma/));
    await click(within(screen().getByRole("group", { name: "Quando" })).getByRole("button", { name: "Hoje" }));
    expect(calls(state, "agenda.plan")).toEqual([[{ issueId: ids["Orçamento da reforma"], day: today, at: null }]]);
  });

  test("Calendário keeps the calendar as it was, and a link to an event still opens there", async () => {
    await go();
    await click(screen().getByRole("radio", { name: "Calendário" }));
    expect(document.querySelector(".agenda")).toBeNull();
    expect(screen().getByRole("heading", { level: 1 }).textContent).toBe("Calendário");
    cleanup();
    await go({ search: `?day=${today}` });
    expect(document.querySelector(".agenda")).toBeNull();
  });
});
