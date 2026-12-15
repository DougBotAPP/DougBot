import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ApiClient, MeetingJoinInput, MeetingSettingsInfo, MeetingSettingsPatch } from "@dougbot/client";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp } from "./render";

// DougBot's own bot in a self-hosted server's calls (docs/adr/doug-0126-meeting-bot.md, addendum 2026-12-15): whoever
// sends it reads where the audio passes before sending, and the workspace can turn it off.

afterEach(cleanup);

const SETTINGS: MeetingSettingsInfo = {
  available: true,
  workersOnline: 2,
  workersBusy: 0,
  speechMode: "chain",
  defaultSpeechMode: "chain",
  speechAvailable: true,
  localSpeechFirst: false,
  egressMode: "direct",
  fixedIpAvailable: false,
  platforms: { google_meet: true, microsoft_teams: true },
  displayName: "DougBot Notes",
  useLogoCamera: true,
  relay: { on: true, next: true },
  canConfigure: true,
};

async function open(relay: MeetingSettingsInfo["relay"]) {
  let settings: MeetingSettingsInfo = { ...SETTINGS, relay };
  const patches: MeetingSettingsPatch[] = [];
  const api = createFakeApi(seedState());
  api.meetings = {
    status: async () => settings,
    list: async () => [],
    updateSettings: async (_org: string, patch: MeetingSettingsPatch) => {
      patches.push(patch);
      settings = { ...settings, relay: { on: patch.relay === true, next: patch.relay === true } };
      return settings;
    },
    join: async (_org: string, _input: MeetingJoinInput) => ({}),
  } as unknown as NonNullable<ApiClient["meetings"]>;
  await renderApp(`/org/${ORG_ID}/settings/voice`, { api });
  return { patches };
}
const PASSES = /áudio passa pelo dougbot\.app até chegar aqui/;

async function typeLink(url: string) {
  fireEvent.click(await screen.findByRole("button", { name: "Entrar em reunião" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText(/Link da reunião/), { target: { value: url } });
  return dialog;
}

test("whoever sends the bot reads that the audio passes through dougbot.app, only where it does", async () => {
  await open({ on: true, next: true });
  const dialog = await typeLink("https://meet.google.com/abc-defg-hij");
  expect(within(dialog).getByText(PASSES)).toBeTruthy();
  fireEvent.change(within(dialog).getByLabelText(/Link da reunião/), {
    target: { value: "https://teams.live.com/meet/9392232431496" },
  });
  expect(within(dialog).queryByText(PASSES)).toBeNull();
});

test("the workspace turns it off in Settings › Voice, and the line goes with it", async () => {
  const { patches } = await open({ on: true, next: true });
  const row = await screen.findByRole("radiogroup", { name: "Bot do DougBot no Google Meet" });
  fireEvent.click(within(row).getByText("Desligada"));
  await waitFor(() => expect(patches).toEqual([{ relay: false }]));
  const dialog = await typeLink("https://meet.google.com/abc-defg-hij");
  await waitFor(() => expect(within(dialog).queryByText(PASSES)).toBeNull());
});

test("a server it isn't offered to says nothing of it", async () => {
  await open(null);
  const dialog = await typeLink("https://meet.google.com/abc-defg-hij");
  expect(within(dialog).queryByText(PASSES)).toBeNull();
  expect(screen.queryByText("Bot do DougBot no Google Meet")).toBeNull();
});
