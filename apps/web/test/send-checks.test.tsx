import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { useState } from "react";
import { useSendChecks } from "@/chat/SendChecks";
import { createFakeApi, ORG_ID } from "./fake-api";
import { renderPage, screen, settle } from "./render";

afterEach(() => cleanup());

const CHANNEL = "00000000-0000-4000-8000-0000000000c1";

/** A draft and what the checks say over it, as the composer's dock draws them. */
function Draft({ initial, links = true }: { initial: string; links?: boolean }) {
  const [draft, setDraft] = useState(initial);
  const checks = useSendChecks({ orgId: ORG_ID, channelId: CHANNEL, draft, onDraft: setDraft, links });
  return (
    <div>
      <button type="button" onClick={() => setDraft("https://changed.example")}>
        Replace draft
      </button>
      <output data-testid="draft">{draft}</output>
      {checks}
    </div>
  );
}

function tomorrowName() {
  return new Intl.RelativeTimeFormat("pt-BR", { numeric: "auto" }).format(1, "day");
}

function ymd(days: number) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

test("a promise on a full day: one quiet line, and a tap moves only the deadline", async () => {
  const api = createFakeApi();
  const asked: unknown[] = [];
  api.sendChecks.promise = async (_org, input) => {
    asked.push(input);
    return {
      conflict: { kind: "busy_day", day: input.day, tasks: 2, cards: 1, meetings: 1 },
      alternative: { day: ymd(2) },
    };
  };
  await renderPage(<Draft initial="Entrego a arte amanhã, combinado?" />, { api, org: true });
  await waitFor(() => expect(screen().getByText(/4 compromissos/)).toBeTruthy(), { timeout: 3000 });
  expect(screen().getByText(/4 compromissos/).textContent).toMatch(new RegExp(tomorrowName(), "i"));
  expect(asked).toEqual([{ day: ymd(1), time: null, timezone: expect.any(String) }]);
  const offer = screen().getByRole("button", { name: /Prometer/ });
  await act(async () => fireEvent.click(offer));
  await settle(4);
  const draft = screen().getByTestId("draft").textContent ?? "";
  expect(draft.startsWith("Entrego a arte ")).toBe(true);
  expect(draft.endsWith(", combinado?")).toBe(true);
  expect(draft).not.toContain("amanhã");
});

test("Manter quiets the line for that deadline", async () => {
  const api = createFakeApi();
  api.sendChecks.promise = async (_org, input) => ({
    conflict: { kind: "meeting", day: input.day, title: "Reunião de pauta", until: "14:45" },
    alternative: null,
  });
  await renderPage(<Draft initial="te mando amanhã às 15h" />, { api, org: true });
  await waitFor(() => expect(screen().getByText(/Reunião de pauta/)).toBeTruthy(), { timeout: 3000 });
  expect(screen().getByText(/Nenhum dia mais leve/)).toBeTruthy();
  await act(async () => fireEvent.click(screen().getByRole("button", { name: "Manter" })));
  await settle(4);
  expect(screen().queryByText(/Reunião de pauta/)).toBeNull();
});

test("outside links are opened only when asked, and what asks for access is said", async () => {
  const api = createFakeApi();
  const asked: string[][] = [];
  api.sendChecks.links = async (_org, _channel, urls) => {
    asked.push(urls);
    return urls.map((url) => ({ url, verdict: url.includes("docs") ? ("asks_access" as const) : ("open" as const) }));
  };
  await renderPage(<Draft initial="Segue a proposta: https://docs.example/d/1 e https://site.example" />, {
    api,
    org: true,
  });
  const test = await waitFor(() => screen().getByRole("button", { name: /Testar os 2 links/ }), { timeout: 3000 });
  // Typing a link never visits it on its own.
  expect(asked).toEqual([]);
  await act(async () => fireEvent.click(test));
  await settle(4);
  expect(asked).toEqual([["https://docs.example/d/1", "https://site.example"]]);
  expect(screen().getByText("docs.example pede acesso ou login.")).toBeTruthy();
});

test("a DM with an agent: no link line at all", async () => {
  const api = createFakeApi();
  await renderPage(<Draft initial="olha https://docs.example/d/1" links={false} />, { api, org: true });
  await settle(6);
  expect(screen().queryByRole("button", { name: /Testar/ })).toBeNull();
});

test("the Drive's link is checked as a path, and an unchecked file never gets an all-open receipt", async () => {
  const api = createFakeApi();
  const calls: string[][] = [];
  api.sendChecks.links = async (_org, _channel, urls) => {
    calls.push(urls);
    return urls.map((url) => ({ url, verdict: "unchecked" as const }));
  };
  const path = `/org/${CHANNEL}/drive?artifact=00000000-0000-4000-8000-0000000000a1&v=2`;
  await renderPage(<Draft initial={`${window.location.origin}${path}#detail`} />, { api, org: true });
  await waitFor(() => expect(screen().getByText(/Não deu para testar/)).toBeTruthy());
  expect(calls).toEqual([[path]]);
  expect(screen().queryByText(/abre para quem receber/)).toBeNull();
});

test("an edit immediately retires an old receipt and its action, even during the typing delay", async () => {
  const api = createFakeApi();
  api.sendChecks.links = async (_org, _channel, urls) => urls.map((url) => ({ url, verdict: "open" as const }));
  await renderPage(<Draft initial="https://first.example" />, { api, org: true });
  await act(async () => fireEvent.click(screen().getByRole("button", { name: /Testar/ })));
  await waitFor(() => expect(screen().getByText(/abre para quem receber/)).toBeTruthy());
  await act(async () => fireEvent.click(screen().getByRole("button", { name: "Replace draft" })));
  expect(screen().queryByText(/abre para quem receber/)).toBeNull();
  expect(screen().queryByRole("button", { name: /Testar/ })).toBeNull();
});
