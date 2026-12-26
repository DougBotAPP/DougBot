import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { keys } from "@dougbot/client";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { ADA_ID, createFakeApi, ENG_ID, ORG_ID, seedLegacyState, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const box = () => screen().getByRole("combobox", { name: "Buscar" }) as HTMLInputElement;
const typeIn = async (value: string) => {
  await act(async () => fireEvent.change(box(), { target: { value } }));
  // The search runs a beat after the last key.
  await act(() => new Promise((r) => setTimeout(r, 300)));
  await settle(4);
};
const lastSearch = (state: ReturnType<typeof seedState>) =>
  state.calls.filter((c) => c.method === "search.query").at(-1)?.args[1] as {
    q: string;
    kinds: string[];
    filters?: Record<string, unknown>;
  };
const text = () => document.body.textContent ?? "";

describe("search filters (ADR 0123)", () => {
  test("an empty type tab can show all kinds for those words and undo returns to that tab", async () => {
    const state = seedState();
    const { router } = await renderApp(`/org/${ORG_ID}/search?q=achei&kind=action`, { api: createFakeApi(state) });
    const offer = await screen().findByRole("button", { name: "Ver 1 resultado sem o filtro de tipo" });
    expect(lastSearch(state)).toMatchObject({ q: "achei", kinds: ["action", "message", "context_item"], limit: 50 });
    await act(async () => fireEvent.click(offer));
    await settle(5);
    expect(text()).toContain("Achei a causa");
    expect(router.state.location.search).toEqual({ q: "achei" });
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "Desfazer" })));
    await settle(5);
    expect(router.state.location.search).toEqual({ q: "achei", kind: "action" });
    expect(text()).not.toContain("Achei a causa");
  });

  test("the empty page counts matches without the date, keeps the author and words, and restores the date", async () => {
    const state = seedState();
    const ada = state.messages.find((m) => m.author.id === ADA_ID);
    if (!ada) throw new Error("Missing message");
    state.messages.push(
      { ...ada, id: "proposal-1", body: "Proposta comercial" },
      { ...ada, id: "proposal-2", body: "Proposta de capa" },
    );
    const api = createFakeApi(state);
    const query = api.search.query;
    const read = spyOn(api.search, "query").mockImplementation(async (org, input) =>
      input.filters?.before ? [] : query(org, input),
    );
    await renderApp(`/org/${ORG_ID}/search?sort=oldest`, { api });
    await settle(6);
    await typeIn("proposta de:ada durante:2026-12 ");
    const button = (name: string | RegExp) => screen().getByRole("button", { name });
    const offer = await screen().findByRole("button", { name: "Ver 2 resultados sem a data" });
    expect(text()).toContain("Sem resultados em dezembro de 2026.");
    expect(text()).not.toContain("Proposta comercial");
    expect(read.mock.calls.at(-1)?.[1]).toEqual({
      q: "proposta",
      kinds: ["message"],
      limit: 100,
      filters: { fromAgents: [ADA_ID], sort: "oldest" },
    });
    expect(screen().getByText("Limpar busca")).toBeTruthy();
    await act(async () => fireEvent.click(offer));
    await settle(5);
    expect(screen().queryByRole("button", { name: /Remover durante:/ })).toBeNull();
    expect(button("Remover de: Ada")).toBeTruthy();
    expect(box().value.trim()).toBe("proposta");
    expect(text()).toContain("Proposta comercial");
    expect(text()).toContain("Proposta de capa");
    await act(async () => fireEvent.click(button("Desfazer")));
    await settle(5);
    expect(button(/Remover durante: dezembro de 2026/)).toBeTruthy();
    expect(button("Remover de: Ada")).toBeTruthy();
    expect(box().value.trim()).toBe("proposta");
    expect(text()).not.toContain("Proposta comercial");
    expect(screen().queryByRole("button", { name: "Desfazer" })).toBeNull();
    await act(async () => fireEvent.click(screen().getByText("Limpar busca")));
    await settle(5);
    expect(box().value).toBe("");
    expect(screen().queryByRole("button", { name: "Remover de: Ada" })).toBeNull();
  });

  test("editing while a suggestion is loading cancels it immediately, even before the next search starts", async () => {
    const api = createFakeApi(seedState());
    const query = api.search.query;
    let finish = () => {};
    const read = spyOn(api.search, "query").mockImplementation(async (org, input, signal) => {
      if (signal)
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      return query(org, input);
    });
    await renderApp(`/org/${ORG_ID}/search`, { api });
    await settle(6);
    await typeIn("de:ada login ");
    await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
    const signal = read.mock.calls.at(-1)?.[2];
    expect(signal?.aborted).toBe(false);
    await act(async () => fireEvent.change(box(), { target: { value: "achei" } }));
    expect(signal?.aborted).toBe(true);
    await act(async () => finish());
    await settle(4);
    expect(screen().queryByRole("button", { name: /resultado sem/ })).toBeNull();
    await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
    await settle(4);
    expect(text()).toContain("Achei a causa");
    expect(read.mock.calls.filter(([, , s]) => s)).toHaveLength(1);
  });

  test("a failed recheck after accepting never reveals an old cached message and still allows Undo", async () => {
    const api = createFakeApi(seedState());
    const read = spyOn(api.search, "query");
    const { services } = await renderApp(`/org/${ORG_ID}/search`, { api });
    await settle(6);
    await typeIn("de:ada login ");
    const offer = await screen().findByRole("button", { name: "Ver 1 resultado sem “de: Ada”" });
    const key = [...keys.search(ORG_ID, "login", "message"), { sort: "relevance" }];
    services.queryClient.setQueryData(key, [
      {
        kind: "message",
        sourceId: "old",
        channelIds: [ENG_ID],
        snippet: "Texto antigo",
        title: "",
        createdAt: new Date().toISOString(),
      },
    ]);
    read.mockRejectedValueOnce(new Error("offline"));
    await act(async () => fireEvent.click(offer));
    await settle(5);
    expect(text()).not.toContain("Texto antigo");
    expect(screen().getByRole("button", { name: "Tentar de novo" })).toBeTruthy();
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "Desfazer" })));
    await settle(4);
    expect(screen().getByRole("button", { name: "Remover de: Ada" })).toBeTruthy();
  });

  test("typing de: opens the people and agents picker; a pick is a chip, results are by channel and open at the message", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    const { router } = await renderApp(`/org/${ORG_ID}/search`, { api });
    await settle(4);
    await act(async () => fireEvent.focus(box()));
    // The empty box offers the filters, in the person's language.
    expect(screen().getByRole("option", { name: /de: De uma pessoa ou agente/ })).toBeTruthy();

    await typeIn("de:ad");
    const ada = screen().getByRole("option", { name: /Ada/ });
    await act(async () => fireEvent.click(ada));
    await act(() => new Promise((r) => setTimeout(r, 300)));
    await settle(4);
    expect(screen().getByRole("button", { name: "Remover de: Ada" })).toBeTruthy();
    expect(box().value).toBe("");
    expect(lastSearch(state)).toEqual({
      q: "",
      kinds: ["message"],
      limit: 100,
      filters: { fromAgents: [ADA_ID], sort: "newest" },
    } as never);
    expect(text()).toContain("#eng");
    expect(text()).toContain("Achei a causa");
    expect(text()).not.toContain("o login está devolvendo 401");

    // English operators work too, turned into chips by a space; Enter remembers the search.
    await typeIn("in:eng ");
    expect(screen().getByRole("button", { name: "Remover em: #eng" })).toBeTruthy();
    expect(lastSearch(state).filters).toEqual({ fromAgents: [ADA_ID], in: [ENG_ID], sort: "newest" });
    await act(async () => fireEvent.keyDown(box(), { key: "Enter" }));

    const hit = screen().getByRole("link", { name: /Achei a causa/ });
    await act(async () => fireEvent.click(hit));
    await settle(4);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/c/${ENG_ID}`);
    expect(router.state.location.search).toEqual({ m: "m-2" });
  });

  test("opened from a conversation it starts scoped to it; recent searches come back and clear", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    await renderApp(`/org/${ORG_ID}/search?in=${ENG_ID}`, { api });
    await settle(6);
    expect(screen().getByRole("button", { name: "Remover em: #eng" })).toBeTruthy();
    await typeIn("deploy");
    expect(lastSearch(state)).toEqual({
      q: "deploy",
      kinds: ["message"],
      limit: 100,
      filters: { in: [ENG_ID], sort: "relevance" },
    } as never);
    await act(async () => fireEvent.keyDown(box(), { key: "Enter" }));
    // Emptied, the box lists it under the recent searches; picking it searches it again.
    await act(async () => fireEvent.keyDown(box(), { key: "Backspace" }));
    await typeIn("");
    await act(async () => fireEvent.focus(box()));
    const recent = screen().getByRole("option", { name: "in:eng deploy" });
    await act(async () => fireEvent.click(recent));
    await settle(4);
    expect(box().value).toBe("deploy");
    expect(screen().getByRole("button", { name: "Remover em: #eng" })).toBeTruthy();

    await typeIn("");
    await act(async () => fireEvent.keyDown(box(), { key: "Backspace" }));
    await act(async () => fireEvent.focus(box()));
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "Limpar" })));
    expect(screen().queryByRole("option", { name: "in:eng deploy" })).toBeNull();
  });

  test("a DM's message opens in the DM and a thread reply in its thread, each at the message", async () => {
    const state = seedLegacyState();
    state.dms.push({ channelId: "dm-ada", with: { type: "agent", id: ADA_ID, name: "Ada", handle: "ada" } });
    state.channelMembers["dm-ada"] = [
      { type: "person", id: state.me?.user.id ?? "" },
      { type: "agent", id: ADA_ID },
    ];
    const at = new Date().toISOString();
    state.messages.push(
      {
        id: "m-dm",
        channelId: "dm-ada",
        threadId: null,
        author: { type: "agent", id: ADA_ID },
        body: "zebra no privado",
        mentionedAgentIds: [],
        agentRunId: null,
        createdAt: at,
      },
      {
        id: "m-reply",
        channelId: ENG_ID,
        threadId: "m-1",
        author: { type: "agent", id: ADA_ID },
        body: "zebra na resposta",
        mentionedAgentIds: [],
        agentRunId: null,
        createdAt: at,
      },
    );
    const api = createFakeApi(state);
    const { router } = await renderApp(`/org/${ORG_ID}/search?in=dm-ada`, { api });
    await settle(6);
    await typeIn("zebra");
    expect(screen().queryByText("zebra na resposta")).toBeNull();
    await act(async () => fireEvent.click(screen().getByRole("link", { name: /zebra no privado/ })));
    await settle(6);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/dm/agent/${ADA_ID}`);
    expect(router.state.location.search).toEqual({ m: "m-dm" });
    expect(text()).not.toContain("Este grupo não existe");
    expect(text()).toContain("zebra no privado");

    await act(() => router.navigate({ to: "/org/$orgId/search", params: { orgId: ORG_ID } }));
    await settle(6);
    await typeIn("zebra");
    await act(async () => fireEvent.click(screen().getByRole("link", { name: /zebra na resposta/ })));
    await settle(4);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/threads/m-1`);
    expect(router.state.location.search).toEqual({ m: "m-reply" });
  });

  test("inline context can be retried without losing the filters or navigating away from the search", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    const { router } = await renderApp(`/org/${ORG_ID}/search?in=${ENG_ID}`, { api });
    await settle(6);
    await typeIn("achei");
    const location = router.state.location.href;
    const click = async (name: string) => {
      await act(async () => fireEvent.click(screen().getByRole("button", { name })));
      await settle(4);
    };
    const read = spyOn(api.search, "query");
    read.mockRejectedValueOnce(new Error("offline"));
    await click("Ver contexto");
    expect(text()).toContain("Não foi possível carregar o contexto.");
    await click("Tentar de novo");
    expect(text()).toContain("login está devolvendo 401");
    expect(router.state.location.href).toBe(location);
    expect(box().value).toBe("achei");
    expect(screen().getByRole("button", { name: "Remover em: #eng" })).toBeTruthy();
    await click("Ocultar contexto");
    read.mockResolvedValueOnce([]);
    await click("Ver contexto");
    expect(text()).not.toContain("login está devolvendo 401");
    expect(text()).toContain("O contexto desta mensagem não está disponível.");
    await act(async () => fireEvent.click(screen().getByRole("link", { name: "Ir para" })));
    await settle(4);
    expect(router.state.location.search).toEqual({ m: "m-2" });
  });

  test("a removed scope chip stays removed when the channel list refetches", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    const { services } = await renderApp(`/org/${ORG_ID}/search?in=${ENG_ID}`, { api });
    await settle(6);
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "Remover em: #eng" })));
    // A new message anywhere rewrites the channel list (a new array).
    await act(async () =>
      services.queryClient.setQueryData(keys.channels(ORG_ID), (cs: { topic: string }[] | undefined) =>
        cs?.map((c) => ({ ...c, topic: `${c.topic} ` })),
      ),
    );
    await settle(6);
    expect(screen().queryByRole("button", { name: "Remover em: #eng" })).toBeNull();
  });

  test("the empty box's filters and recent searches are picked from the keyboard", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    await renderApp(`/org/${ORG_ID}/search`, { api });
    await settle(4);
    await act(async () => fireEvent.focus(box()));
    // Enter with nothing highlighted just searches.
    await act(async () => fireEvent.keyDown(box(), { key: "Enter" }));
    expect(box().value).toBe("");
    await act(async () => fireEvent.focus(box()));
    await act(async () => fireEvent.keyDown(box(), { key: "ArrowDown" }));
    expect(box().getAttribute("aria-activedescendant")).toBeTruthy();
    await act(async () => fireEvent.keyDown(box(), { key: "Enter" }));
    expect(box().value).toBe("de:");
  });
});
