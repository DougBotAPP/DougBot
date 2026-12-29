import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent } from "@testing-library/react";
import { ADA_ID, createFakeApi, ORG_ID, seedDm, seedState } from "./fake-api";
import { renderApp, settle } from "./render";

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  localStorage.clear();
});

// f5be39309a. Every tab, including the original DM, has its own channel.
// The result must select that channel even if a different tab was active.
for (const index of [1, 0, 2])
  test(`opening a search result selects its own conversation (channel ${index})`, async () => {
    const state = seedState();
    const base = seedDm(state, { type: "agent", id: ADA_ID }, { body: "zebrabase" });
    const first = state.messages.find((m) => m.channelId === base);
    const dm = state.dms.find((d) => d.channelId === base);
    if (!first || !dm) throw new Error("Missing DM");
    const ids = [base, "tab-one", "tab-two"];
    const titles = ["zebrabase", "zebraone", "zebratwo"];
    Object.assign(dm, { tabs: ids.slice(1).map((channelId) => ({ channelId, unread: 0, lastMessage: null })) });
    for (const [i, channelId] of ids.entries())
      if (i > 0) {
        state.messages.push({ ...first, id: `m-${channelId}`, body: titles[i] ?? "", channelId });
      }
    const api = createFakeApi(state);
    const at = new Date().toISOString();
    api.dms.tabs = async () => ({
      tabs: ids.map((id, i) => ({
        id,
        name: null,
        title: titles[i] ?? "",
        used: true,
        startedAt: at,
        lastAt: i === (index + 1) % 3 ? at : null,
      })),
    });
    const { router } = await renderApp(`/org/${ORG_ID}/search?q=zebra`, { api });
    await settle(8);
    const title = titles[index] ?? "";
    const hit = [...document.querySelectorAll(".search-context__link")].find((a) => a.textContent?.includes(title));
    expect(hit).toBeTruthy();
    if (!hit) return;
    await act(async () => fireEvent.click(hit));
    await settle(12);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/dm/agent/${ADA_ID}`);
    expect(router.state.location.search).toMatchObject({ m: `m-${ids[index]}` });
    expect(document.querySelector(".ac-msg--focus")?.textContent ?? "").toContain(title);
  });
