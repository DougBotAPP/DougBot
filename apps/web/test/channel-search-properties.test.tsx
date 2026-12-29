import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { type AgentStatus, keys, useChannelRef } from "@dougbot/client";
import { trackInput } from "@dougbot/ui";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ChannelRef } from "@/chat/ChannelRef";
import { useAgentLines, useAgentsWorking, usePresences } from "@/hooks/usePresence";
import { ADA_ID, createFakeApi, ENG_ID, GENERAL_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, renderPage, screen, settle } from "./render";

afterEach(cleanup);

const links = [
  { id: ENG_ID, name: "eng", original: "eng" },
  { id: GENERAL_ID, name: "general", original: "old" },
];

async function mount({ name, original, id }: (typeof links)[number]) {
  const { router } = await renderPage(
    <ChannelRef name={original} text={`#${original}`} refs={name === original ? undefined : { [original]: id }} />,
    { api: createFakeApi(seedState()), org: true },
  );
  await settle(5);
  const link = screen().getByRole("link", { name: `Grupo #${name}` });
  return { router, link };
}

test("62594a0272 both keyboard shortcuts move focus into the card for live and renamed channels", async () => {
  trackInput();
  for (const row of links) {
    for (const key of ["ArrowDown", " "]) {
      const { link } = await mount(row);
      await act(async () => {
        fireEvent.keyDown(document.body, { key: "Tab" });
        link.focus();
        fireEvent.keyUp(document.body, { key: "Tab" });
      });
      await settle(4);
      await act(async () => fireEvent.keyDown(link, { key }));
      await settle(5);
      const card = screen().getByRole("dialog", { name: `Sobre #${row.name}` });
      expect(card.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).toBe(within(card).getByRole("button", { name: "Abrir" }));
      cleanup();
    }
  }
});

test("12a6bf27ab a click follows the channel id while its hover card is open", async () => {
  for (const row of links) {
    const { router, link } = await mount(row);
    await act(async () => fireEvent.pointerEnter(link, { pointerType: "mouse" }));
    await act(() => new Promise((resolve) => setTimeout(resolve, 450)));
    await settle(4);
    expect(screen().getByRole("dialog", { name: `Sobre #${row.name}` })).toBeTruthy();
    await act(async () => fireEvent.click(link, { button: 0 }));
    await settle(6);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/c/${row.id}`);
    expect(screen().queryByRole("dialog", { name: `Sobre #${row.name}` })).toBeNull();
    cleanup();
  }
});

test("438a710c17 picking an outside agent in a DM never suggests adding a member", async () => {
  for (const query of ["@atl", "@Atlas"]) {
    const state = seedState();
    await renderApp(`/org/${ORG_ID}/dm/agent/${ADA_ID}`, { api: createFakeApi(state) });
    await settle(8);
    const box = document.querySelector<HTMLTextAreaElement>('textarea[role="combobox"]');
    if (!box) throw new Error("Missing DM composer");
    await act(async () =>
      fireEvent.change(box, { target: { value: query, selectionStart: query.length, selectionEnd: query.length } }),
    );
    const list = screen().getByRole("listbox", { name: "Pessoas e agentes" });
    await act(async () => fireEvent.click(within(list).getByRole("option", { name: /Atlas/ })));
    expect(box.value).toBe("@atlas ");
    expect(document.querySelector(".mention-offer")).toBeNull();
    expect(state.calls.some((c) => c.method === "chat.addMember")).toBe(false);
    cleanup();
  }
});

test("known links ignore unrelated changes and subscribe to the card only while their saved id is missing", async () => {
  const state = seedState();
  const api = createFakeApi(state);
  const refs = { old: ENG_ID };
  let renders = 0;
  let latest: ReturnType<typeof useChannelRef> = null;
  function Probe() {
    latest = useChannelRef(ORG_ID, "old", refs);
    renders++;
    return <span>{latest?.target.name}</span>;
  }
  const { services, container } = await renderPage(<Probe />, { api, org: true });
  const qc = services.queryClient;
  const card = keys.channelCard(ORG_ID, ENG_ID);
  const observers = () => qc.getQueryCache().find({ queryKey: card })?.getObserversCount() ?? 0;
  await settle(5);
  const initial = renders;
  const update = async (rows: typeof state.channels) => {
    await act(async () => {
      qc.setQueryData(keys.channels(ORG_ID), rows);
    });
    await settle(4);
  };
  for (let i = 0; i < 5; i++) {
    await update(state.channels.map((c) => (c.id === ENG_ID ? c : { ...c, name: `old${i}` })));
    expect(renders).toBe(initial);
    expect(observers()).toBe(0);
  }
  const reused = state.channels.filter((c) => c.id !== ENG_ID).map((c) => ({ ...c, name: "old" }));
  for (const name of ["renamed", "eng"]) {
    await update(reused);
    expect(observers()).toBe(1);
    expect(container.textContent).toBe("eng");
    await update([...reused, ...state.channels.filter((c) => c.id === ENG_ID).map((c) => ({ ...c, name }))]);
    expect(observers()).toBe(0);
    expect(container.textContent).toBe(name);
  }
});

test("presence summaries ignore timestamps but preserve whole working ids and live status changes", async () => {
  let renders = 0;
  let working!: ReadonlySet<string>;
  let lines!: ReturnType<typeof useAgentLines>;
  let presences!: ReturnType<typeof usePresences>;
  function Probe() {
    working = useAgentsWorking();
    lines = useAgentLines();
    presences = usePresences();
    renders++;
    return null;
  }
  const api = createFakeApi(seedState());
  const { services } = await renderPage(<Probe />, { api, org: true });
  const people = await api.orgs.people(ORG_ID);
  const qc = services.queryClient;
  await settle(5);
  for (const id of ["a,b", "a", "b,c"]) {
    const status: AgentStatus = {
      agentId: id,
      presence: "busy",
      working: true,
      activeAt: null,
      status: { by: "self", text: id, kind: null, subject: null, emoji: null, until: null },
      work: {
        state: "working",
        ask: null,
        since: new Date().toISOString(),
        runId: "run",
        channelId: GENERAL_ID,
        channelKind: "channel",
        channelName: "general",
        threadId: null,
        messageId: null,
        forAgentId: null,
        routine: false,
        count: 1,
      },
    };
    const update = async (next: AgentStatus) => {
      await act(async () => {
        qc.setQueryData(keys.agentStatus(ORG_ID), [next]);
      });
      await settle(4);
    };
    await update(status);
    expect([...working]).toEqual([id]);
    expect(lines.get(id)?.text).toBe(id);
    const initial = renders;
    for (const activeAt of ["2025-01-01", "2026-07-14"]) {
      await update({ ...status, activeAt });
      await act(async () => {
        qc.setQueryData(
          keys.people(ORG_ID),
          people.map((p) => ({ ...p, lastSeenAt: activeAt })),
        );
      });
      await settle(3);
      expect(renders).toBe(initial);
    }
    await update({ ...status, work: null, status: null });
    expect(working.size).toBe(0);
    expect(lines.get(id)).toBeNull();
  }
  for (const presence of ["away", "busy"] as const) {
    await act(async () => {
      qc.setQueryData(
        keys.people(ORG_ID),
        people.map((p) => ({ ...p, presence })),
      );
    });
    await settle(3);
    expect([...presences.values()]).toEqual(people.map(() => presence));
  }
});
