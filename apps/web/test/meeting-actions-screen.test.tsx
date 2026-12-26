import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ApiClient, MeetingHubRules, MeetingSessionItem } from "@dougbot/client";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp } from "./render";

afterEach(cleanup);

test("follow-up is off until chosen, shows current task status and links, and folds large lists", async () => {
  const api = createFakeApi(seedState()) as ApiClient;
  let rules: MeetingHubRules = {
    autoJoinMode: "manual",
    skipPrivate: true,
    skipOneOnOne: false,
    leadMinutes: 2,
    defaultChannelId: null,
    followUpDays: 0,
  };
  const sessionId = "00000000-0000-4000-8000-000000000022";
  const meetings: Partial<NonNullable<ApiClient["meetings"]>> = {
    list: async () => ({
      sessions: [{ id: sessionId, platform: "computer", title: "Semanal", status: "live" } as MeetingSessionItem],
    }),
    upcoming: async () => ({
      meetings: [],
      rules,
      bridgeAvailable: false,
      connections: [],
      syncedAt: null,
      syncErrors: [],
    }),
    updateHubRules: async (_org, patch) => {
      rules = { ...rules, ...patch };
      return rules;
    },
    progress: async () =>
      Array.from({ length: 6 }, (_, i) => ({
        sessionId,
        itemId: String(i),
        title: i === 0 ? "Enviar orçamento" : "Documento" + "x".repeat(180) + i,
        issueNumber: i + 1,
        status: i === 5 ? "done" : "todo",
        assignees: [],
        dueDate: null,
      })),
  };
  api.meetings = meetings as NonNullable<ApiClient["meetings"]>;
  await renderApp(`/org/${ORG_ID}/meetings`, { api });
  const body = within(document.body);
  const control = await body.findByRole("combobox", { name: "Acompanhar combinados" });
  expect(control.textContent).toContain("Sem acompanhamento");
  fireEvent.click(control);
  fireEvent.click(await body.findByRole("option", { name: "Após 3 dias" }));
  await waitFor(() => expect(rules.followUpDays).toBe(3));
  const progress = within(await body.findByRole("region", { name: "Combinados das reuniões" }));
  expect(progress.getByText("5 em aberto · 1 de 6 com conclusão registrada")).toBeTruthy();
  expect(progress.getAllByRole("listitem")).toHaveLength(3);
  expect(progress.getByRole("link", { name: /Enviar orçamento/ }).getAttribute("href")).toContain("/issues/1");
  fireEvent.click(progress.getByRole("button", { name: "Ver todas as tarefas" }));
  expect(progress.getAllByRole("listitem")).toHaveLength(6);
});
