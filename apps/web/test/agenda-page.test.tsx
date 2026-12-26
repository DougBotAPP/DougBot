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
async function go({ search = "", empty = false, meetings = [] as [start: string, end: string][] } = {}) {
  const state = seedState();
  const api = createFakeApi(state);
  const ids: Record<string, string> = {};
  const range = { from: at(0), to: at(0, 0, 15), lastDay: "2026-12-02" };
  // The workspace's own examples step aside: the day is only what is written here.
  for (const task of (await api.agenda.get(ORG_ID, range)).tasks) await api.issues.delete(ORG_ID, task.id);
  for (const item of (await api.agenda.get(ORG_ID, range)).team) await api.issues.delete(ORG_ID, item.id);
  for (const e of (await api.agenda.get(ORG_ID, range)).events) await api.calendar.remove(ORG_ID, e.id).catch(() => {});
  const meet = (title: string, start: string, end: string) =>
    api.calendar.create(ORG_ID, { title, start, end, recurrence: "none", participants: [] });
  for (const [start, end] of meetings) await meet("Reunião particular", start, end);
  if (!empty) {
    await meet("Alinhamento do time", at(9), at(9, 30));
    await meet("Reunião de pauta", at(11), at(12));
    await meet("Cliente novo", at(15), at(16));
    const task = async (title: string, day: string | null, time: string | null, minutes: number) => {
      ids[title] = (await api.agenda.create(ORG_ID, { title, day, at: time, minutes })).id;
    };
    await task("Enviar proposta revisada", "2026-11-17", null, 30);
    await task("Responder a contadora", today, null, 15);
    await task("Escolher fotos do cardápio", today, null, 45);
    await task("Ligar para a gráfica", today, at(14), 15);
    await task("Orçamento da reforma", "2026-11-19", at(14, 0, 1), 60);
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
      { title: "Ligar pro contador", day: today, at: at(12), minutes: 45 },
    ]);
    // What was being written leaves the day once it is a task of it.
    expect(document.querySelector(".agenda-ghost")).toBeNull();
    expect(input.value).toBe("");
    await click(button("Desfazer"));
    expect(state.calls.some((c) => c.method === "issues.delete")).toBe(true);
  });

  test("an empty day says how to begin, with the calendar one press away", async () => {
    await go({ empty: true });
    expect(screen().getByRole("heading", { level: 1 }).textContent).toBe("O dia é seu");
    expect(screen().getByText("Escreva a primeira tarefa aqui em cima, do jeito que você fala.")).toBeTruthy();
    expect(screen().getByRole("link", { name: "Conectar o calendário" })).toBeTruthy();
  });
});

describe("Agenda: a task for a future day", () => {
  const write = async (value: string) => {
    const input = screen().getByLabelText("Nova tarefa") as HTMLInputElement;
    await act(async () => fireEvent.change(input, { target: { value } }));
    await settle(4);
    return input;
  };
  const offer = () => screen().queryByRole("button", { name: /^Usar / });

  test("checks tomorrow in the loaded agenda, keeps the meeting private and waits for Add after taking the offer", async () => {
    const { state, api } = await go({
      empty: true,
      meetings: [
        [at(14), at(16)],
        [at(14, 0, 1), at(14, 30, 1)],
      ],
    });
    const get = api.agenda.get;
    let reads = 0;
    api.agenda.get = (...args) => {
      reads++;
      return get(...args);
    };
    const input = await write("Revisar a proposta amanhã às 14h por 30 min");
    const facts = document.querySelector(".agenda-write__facts") as HTMLElement;
    expect(facts.textContent).toContain("Você tem um compromisso até 14:30.");
    expect(facts.textContent).not.toContain("Reunião particular");
    await click(button("Usar 14:30"));
    expect(input.value).toBe("Revisar a proposta amanhã às 14:30 por 30 min");
    expect(facts.textContent).toContain("Amanhã às 14:30");
    expect(facts.textContent).not.toContain("compromisso");
    expect(offer()).toBeNull();
    expect(reads).toBe(0);
    expect(calls(state, "agenda.create")).toEqual([]);
    expect(calls(state, "agenda.plan")).toEqual([]);
    await click(button("Adicionar"));
    expect(calls(state, "agenda.create")).toMatchObject([
      { title: "Revisar a proposta", day: "2026-11-19", at: at(14, 30, 1), minutes: 30 },
    ]);
  });

  test("skips a gap too short before a planned task and never offers the next day", async () => {
    await go({
      meetings: [
        [at(13, 30, 1), at(13, 50, 1)],
        [at(23, 0, 1), at(23, 45, 1)],
      ],
    });
    await write("Revisar amanhã às 13h20 por 30 min");
    expect(offer()?.textContent).toBe("Usar 15:00");
    await write("Revisar amanhã às 13h30 por 10 min");
    expect(offer()?.textContent).toBe("Usar 13:50");
    await write("Revisar amanhã às 23h por 30 min");
    expect(screen().getByText("Você tem um compromisso até 23:45.")).toBeTruthy();
    expect(offer()).toBeNull();
    await write("Revisar depois de amanhã às 13h30");
    expect(offer()).toBeNull();
    expect(screen().queryByText(/Você tem um compromisso/)).toBeNull();
  });

  test("a distant date gets its own read and never uses the previous answer while it loads", async () => {
    const { api } = await go({
      empty: true,
      meetings: [
        [at(14, 0, 30), at(15, 0, 30)],
        [at(14, 0, 31), at(16, 0, 31)],
      ],
    });
    const get = api.agenda.get;
    const gate = Promise.withResolvers<void>();
    let reads = 0;
    api.agenda.get = async (...args) => {
      if (++reads === 2) await gate.promise;
      return get(...args);
    };
    await write("Revisar em 30 dias");
    await write("Revisar em 30 dias às 14h @ada");
    expect(reads).toBe(0);
    await write("Revisar em 30 dias às 14h");
    expect(offer()?.textContent).toBe("Usar 15:00");
    await write("Revisar em 31 dias às 14h");
    expect(screen().getByText("Conferindo sua agenda…")).toBeTruthy();
    expect(offer()).toBeNull();
    expect(screen().queryByText(/Você tem um compromisso/)).toBeNull();
    gate.resolve();
    await settle(4);
    expect(offer()?.textContent).toBe("Usar 16:00");
    expect(reads).toBe(2);
  });

  test("a failed check can be retried without losing or submitting the draft", async () => {
    const { state, api } = await go({ empty: true, meetings: [[at(14, 0, 30), at(15, 0, 30)]] });
    const get = api.agenda.get;
    api.agenda.get = async () => {
      api.agenda.get = get;
      throw new Error("offline");
    };
    const input = await write("Revisar em 30 dias às 14h");
    expect(screen().getByText("Não foi possível conferir sua agenda.")).toBeTruthy();
    expect(offer()).toBeNull();
    await click(button("Tentar de novo"));
    expect(offer()?.textContent).toBe("Usar 15:00");
    expect(input.value).toBe("Revisar em 30 dias às 14h");
    expect(calls(state, "agenda.create")).toEqual([]);
  });

  test("rejects a missing hour and keeps an offer in the second occurrence of a repeated hour", async () => {
    const zone = process.env.TZ;
    try {
      process.env.TZ = "Europe/Lisbon";
      const { state } = await go({
        empty: true,
        meetings: [["2027-10-31T00:00:00.000Z", "2027-10-31T01:30:00.000Z"]],
      });
      await write("Revisar 28/3 às 01h30");
      expect((button("Adicionar") as HTMLButtonElement).disabled).toBe(true);
      expect(screen().getByText(/Esse horário não existe/)).toBeTruthy();
      await write("Revisar 31/10 às 01h");
      await click(button("Usar 01:30"));
      await write("Revisar a proposta 31/10 às 01:30");
      expect(offer()).toBeNull();
      await click(button("Adicionar"));
      expect(calls(state, "agenda.create")).toMatchObject([
        { title: "Revisar a proposta", day: "2027-10-31", at: "2027-10-31T01:30:00.000Z" },
      ]);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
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
