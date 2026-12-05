import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { cleanup } from "@testing-library/react";
import { ADA_ID, createFakeApi, ORG_ID, seedState, withChatPrefs } from "./fake-api";
import { renderApp, screen, settle } from "./render";

// A Doug team agent's instructions are protected (doug-0063): its profile says they are the team's, never that
// nothing is there.

afterEach(() => cleanup());

test("a Doug team agent's profile says its instructions are the Doug team's, never \"Nada ainda\"", async () => {
  const state = withChatPrefs(seedState(), {});
  const ada = state.agents.find((a) => a.id === ADA_ID);
  if (ada) Object.assign(ada, { instructions: "", houseInstructions: true });
  await renderApp(`/org/${ORG_ID}/agents/${ADA_ID}`, { api: createFakeApi(state) });
  await settle(8);
  const row = screen().getByRole("button", { name: /^Instruções/ });
  expect(row.textContent).toContain("Do Time Doug");
  expect(row.textContent).not.toContain("Nada ainda");
});

test("the phone's profile, settings and info sheet say it too", async () => {
  for (const file of ["AgentProfileScreen", "AgentSettingsScreen", "AgentInfoSheet"]) {
    const source = await Bun.file(new URL(`../../mobile/src/features/agents/${file}.tsx`, import.meta.url)).text();
    expect([file, source.includes('"agent.houseInstructions"')]).toEqual([file, true]);
  }
});
