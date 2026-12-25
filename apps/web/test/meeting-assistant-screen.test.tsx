import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type {
  ApiClient,
  MeetingJoinInput,
  MeetingSessionItem,
  MeetingSettingsInfo,
  MeetingSettingsPatch,
} from "@dougbot/client";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp } from "./render";

// Live interactive meeting assistant UI (docs/adr/doug-0238-meeting-live-assistant.md):
// Settings voice picker + Own API key vs Doug Wallet notice, Join dialog interactive + guest hint,
// and Live card Silence / Stop screen / assistant transcript rendering.

afterEach(cleanup);

const BASE_SETTINGS: MeetingSettingsInfo = {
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
  interactive: true,
  voice: null,
  voiceEngine: "gpt-live",
  voicePaidBy: "wallet",
  hasBotAccount: false,
  interactiveAvailable: true,
  canConfigure: true,
};

async function openVoiceSettings(overrides: Partial<MeetingSettingsInfo> = {}) {
  let settings: MeetingSettingsInfo = { ...BASE_SETTINGS, ...overrides };
  const patches: MeetingSettingsPatch[] = [];
  const joins: MeetingJoinInput[] = [];
  const api = createFakeApi(seedState());
  api.meetings = {
    status: async () => settings,
    list: async () => ({ sessions: [] }),
    updateSettings: async (_org: string, patch: MeetingSettingsPatch) => {
      patches.push(patch);
      settings = {
        ...settings,
        ...patch,
        platforms: { ...settings.platforms, ...patch.platforms },
        relay: patch.relay !== undefined && settings.relay ? { on: patch.relay, next: patch.relay } : settings.relay,
      };
      return settings;
    },
    join: async (_org: string, input: MeetingJoinInput) => {
      joins.push(input);
      return { session: {} as MeetingSessionItem, deduplicated: false };
    },
  } as unknown as NonNullable<ApiClient["meetings"]>;
  await renderApp(`/org/${ORG_ID}/settings/voice`, { api });
  return { patches, joins };
}

test("Settings › Voice shows voice selector, Doug Wallet vs own API key hint, and saves voice choice", async () => {
  const { patches } = await openVoiceSettings({ voicePaidBy: "wallet", voiceEngine: "gpt-live" });
  expect(await screen.findByText(/Cobrado pela Carteira Doug/)).toBeTruthy();

  const trigger = await screen.findByRole("combobox", { name: "Voz na chamada" });
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole("option", { name: "Bossa (PT-BR)" }));
  await waitFor(() => expect(patches).toEqual([{ voice: "bossa" }]));

  cleanup();
  await openVoiceSettings({ voicePaidBy: "own", voiceEngine: "gpt-live" });
  expect(await screen.findByText(/Usando sua própria chave de API/)).toBeTruthy();

  cleanup();
  await openVoiceSettings({
    interactive: false,
    interactiveAvailable: false,
    voiceEngine: "none",
    voicePaidBy: "none",
  });
  expect(await screen.findByText(/Adicione sua chave de API da OpenAI/)).toBeTruthy();

  cleanup();
  await openVoiceSettings({
    speechMode: "local_only",
    interactive: false,
    interactiveAvailable: false,
    interactiveUnavailableReason: "local_only",
    voiceEngine: "none",
    voicePaidBy: "none",
  });
  expect(await screen.findByText(/Voz ao vivo desativada em “Somente local”/)).toBeTruthy();

  cleanup();
  await openVoiceSettings({
    interactive: false,
    interactiveAvailable: false,
    interactiveUnavailableReason: "no_v2_worker",
    voiceEngine: "gpt-live",
    voicePaidBy: "wallet",
  });
  expect(screen.queryByText(/Adicione sua chave de API da OpenAI/)).toBeNull();
});

test("Join dialog swaps relay notice for guest hint when interactive mode is on and submits interactive flag", async () => {
  const { joins } = await openVoiceSettings({
    interactive: true,
    interactiveAvailable: true,
    hasBotAccount: false,
    relay: { on: true, next: true },
  });
  fireEvent.click(await screen.findByRole("button", { name: "Entrar em reunião" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText(/Link da reunião/), {
    target: { value: "https://meet.google.com/abc-defg-hij" },
  });
  // Interactive mode uses this installation's bot, never DougBot's shared relay.
  expect(within(dialog).queryByText(/áudio passa pelo dougbot\.app/)).toBeNull();
  expect(within(dialog).getByText(/bot próprio da instalação/)).toBeTruthy();

  // Toggling interactive off restores the shared relay notice.
  const toggle = within(dialog).getByRole("radiogroup", { name: "Assistente ao vivo (voz e tela)" });
  fireEvent.click(within(toggle).getByText("Desligada"));
  expect(within(dialog).getByText(/áudio passa pelo dougbot\.app/)).toBeTruthy();

  // Turn interactive back on and submit.
  fireEvent.click(within(toggle).getByText("Ligada"));
  fireEvent.click(within(dialog).getByRole("button", { name: "Entrar na reunião" }));
  await waitFor(() =>
    expect(joins).toEqual([
      {
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        title: undefined,
        channelId: undefined,
        interactive: true,
      },
    ]),
  );
});

test("Join dialog shows DougBot relay disclosure when interactive Google Meet routes via signed-in V2 relay", async () => {
  await openVoiceSettings({
    interactive: true,
    interactiveAvailable: true,
    hasBotAccount: false,
    relay: { on: true, next: true, interactiveNext: true },
  });
  fireEvent.click(await screen.findByRole("button", { name: "Entrar em reunião" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText(/Link da reunião/), {
    target: { value: "https://meet.google.com/abc-defg-hij" },
  });
  expect(within(dialog).getByText(/áudio passa pelo dougbot\.app/)).toBeTruthy();
  expect(within(dialog).queryByText(/bot próprio da instalação/)).toBeNull();
});

test("MeetingLiveCard renders interactive status, screen-share badge, Silence, Stop screen, and assistant transcript", async () => {
  const state = seedState();
  const sessionId = "99999999-9999-4999-8999-999999999999";
  const channelId = state.channels[0]!.id;
  state.messages.push({
    id: "88888888-8888-4888-8888-888888888888",
    orgId: ORG_ID,
    channelId,
    threadId: null,
    author: { type: "agent", id: state.agents[0]!.id, name: state.agents[0]!.name, handle: state.agents[0]!.handle },
    body: "Doug entrando na reunião (meet.google.com/abc-defg-hij)",
    mentionedAgentIds: [],
    attachments: [],
    reactions: [],
    replyCount: 0,
    editedAt: null,
    meta: {
      meeting: {
        sessionId,
        platform: "google_meet",
        urlLabel: "meet.google.com/abc-defg-hij",
        title: "Sync de Operações",
        displayName: "Doug",
      },
    },
    createdAt: new Date().toISOString(),
  } as never);

  let current: MeetingSessionItem = {
    id: sessionId,
    orgId: ORG_ID,
    channelId,
    threadId: null,
    cardMessageId: "88888888-8888-4888-8888-888888888888",
    transcriptArtifactId: null,
    platform: "google_meet",
    urlLabel: "meet.google.com/abc-defg-hij",
    title: "Sync de Operações",
    displayName: "Doug",
    egressMode: "direct",
    speechMode: "chain",
    status: "live",
    failureReason: null,
    transparencyPostedAt: new Date().toISOString(),
    lastTransparencyAt: new Date().toISOString(),
    participants: [{ id: "1", name: "Gabriel" }],
    durationSeconds: 120,
    startedAt: new Date().toISOString(),
    endedAt: null,
    createdAt: new Date().toISOString(),
    templateId: "executive",
    summaryJson: null,
    interactive: true,
    assistantState: "sharing",
    followUpUntil: null,
    mediaCapabilities: {
      version: 2,
      microphone: true,
      screen: true,
      screenAudio: true,
      maxWidth: 1280,
      maxHeight: 720,
      maxFps: 10,
    },
    screenShare: {
      shareId: "sh-1",
      source: "dashboard",
      label: "Dashboard Comercial",
      startedAt: new Date().toISOString(),
    },
    recentSegments: [
      {
        id: "seg-1",
        seq: 1,
        kind: "speech",
        speakerName: "Gabriel",
        speakerConfidence: "high",
        text: "Doug, mostra o dashboard comercial.",
        startMs: 1000,
        endMs: 3500,
        sttProvider: "groq",
        createdAt: new Date().toISOString(),
      },
      {
        id: "seg-2",
        seq: 2,
        kind: "assistant",
        speakerName: "Doug",
        speakerConfidence: "high",
        text: "Tá na tela o Dashboard Comercial.",
        startMs: 4000,
        endMs: 6000,
        sttProvider: null,
        createdAt: new Date().toISOString(),
      },
    ],
  };

  let silenced = 0;
  let stoppedShare = 0;
  const api = createFakeApi(state);
  api.meetings = {
    status: async () => BASE_SETTINGS,
    list: async () => ({ sessions: [current] }),
    get: async () => current,
    silence: async () => {
      silenced++;
      current = { ...current, assistantState: "listening" };
      return current;
    },
    stopShare: async () => {
      stoppedShare++;
      current = { ...current, screenShare: null, assistantState: "listening" };
      return { stopped: true, session: current };
    },
    leave: async () => {
      current = { ...current, status: "ended", screenShare: null, assistantState: "idle" };
      return current;
    },
  } as unknown as NonNullable<ApiClient["meetings"]>;

  await renderApp(`/org/${ORG_ID}/c/${channelId}`, { api });
  expect(await screen.findByText("Sync de Operações")).toBeTruthy();
  expect(await screen.findByText("Compartilhando tela")).toBeTruthy();
  expect(await screen.findByText("Compartilhando: Dashboard Comercial")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Silenciar" }));
  await waitFor(() => expect(silenced).toBe(1));

  fireEvent.click(screen.getByRole("button", { name: "Parar tela" }));
  await waitFor(() => expect(stoppedShare).toBe(1));

  // Expand live transcript and confirm both participant and assistant segments show cleanly.
  fireEvent.click(screen.getByRole("button", { name: /Ver transcrição/ }));
  expect(await screen.findByText(/Tá na tela o Dashboard Comercial\./)).toBeTruthy();
});
