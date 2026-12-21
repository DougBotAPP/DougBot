import { afterEach, expect, spyOn, test } from "bun:test";
import { domWindow, setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import * as legs from "@dougbot/client/browser/voice/leg";
import { DOUG_LOGO_URL, WINDOW_VISIBILITY_EVENT, watchSight } from "@dougbot/ui";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import {
  type LiveVoiceRuntimeControls,
  LiveVoiceRuntimeHost,
  type LiveVoiceRuntimeSnapshot,
} from "../src/live-voice/LiveVoiceRuntime";
import { createFakeApi, LODI_ID, seedState, withRightHand } from "./fake-api";
import { renderPage, settle, showIn } from "./render";

const restore: (() => void)[] = [];

afterEach(() => {
  cleanup();
  domWindow().happyDOM.settings.device.prefersReducedMotion = "reduce";
  for (const reset of restore.splice(0)) reset();
});

function replace(target: object, key: string, value: unknown) {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, value });
  restore.push(() => {
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else Reflect.deleteProperty(target, key);
  });
}

function audio() {
  const events: legs.LegHandlers = {};
  const track = { enabled: true, stop: () => {} };
  const mic = { sample: 0, reads: 0, getTracks: () => [track], getAudioTracks: () => [track] };
  const remote = { sample: 0, reads: 0 };
  class Context {
    createAnalyser() {
      return {};
    }
    createMediaStreamSource(stream: { sample: number; reads: number }) {
      return {
        connect(analyser: AnalyserNode) {
          analyser.getFloatTimeDomainData = (samples) => {
            stream.reads++;
            samples.fill(stream.sample);
          };
        },
      };
    }
    close = async () => {};
  }
  replace(navigator, "mediaDevices", { getUserMedia: async () => mic });
  replace(globalThis, "AudioContext", Context);
  replace(
    globalThis,
    "Audio",
    class {
      play = async () => {};
      pause = () => {};
    },
  );
  const open = spyOn(legs, "openVoiceLeg").mockImplementation(async (input, _start, handlers) => {
    await input;
    Object.assign(events, handlers);
    handlers.event?.({ type: "session.started" });
    handlers.voice?.(remote as unknown as MediaStream);
    return { close: async () => {} } as unknown as legs.VoiceLeg;
  });
  restore.push(() => open.mockRestore());
  return { mic, remote, track, events };
}

async function runtime(state = withRightHand(seedState())) {
  const sound = audio();
  const api = createFakeApi(state);
  const snapshot: LiveVoiceRuntimeSnapshot = { room: null, roomChannel: null, agentCall: null };
  const controls = { current: null as LiveVoiceRuntimeControls | null };
  const { services } = await renderPage(
    <LiveVoiceRuntimeHost
      controlsRef={controls}
      ring={null}
      onClearRing={() => {}}
      onPreviewReady={() => {}}
      onSnapshot={(next) => Object.assign(snapshot, next)}
      onReady={() => {}}
    />,
    { api, org: true },
  );
  return { ...sound, controls, api, snapshot, services };
}

async function callDoug(name = "Doug") {
  const { controls, ...sound } = await runtime(withRightHand(seedState(), { name }));
  await act(async () => controls.current?.callAgent(LODI_ID, "dm"));
  await settle();
  const bar = within(document.body).getByRole("region", { name: `Chamada com ${name}` });
  expect(bar.querySelector("img")?.getAttribute("src")).toBe(DOUG_LOGO_URL);
  const halo = bar.querySelector<HTMLElement>(".ac-voice-halo");
  expect(halo).not.toBeNull();
  const level = () => Number(halo?.style.getPropertyValue("--voice-level"));
  return { ...sound, bar, level };
}

test("the live Doug call follows the mic and the reply independently, including while muted", async () => {
  domWindow().happyDOM.settings.device.prefersReducedMotion = "no-preference";
  const { mic, remote, track, bar, level } = await callDoug();
  expect(level()).toBe(0);
  mic.sample = 0.06;
  await waitFor(() => expect(level()).toBeGreaterThan(0.3));
  fireEvent.click(within(bar).getByRole("button", { name: "Desligar o microfone" }));
  expect(track.enabled).toBe(false);
  await waitFor(() => expect(level()).toBe(0));
  const mutedReads = mic.reads;
  remote.sample = 0.2;
  await waitFor(() => expect(level()).toBe(1));
  expect(mic.reads).toBe(mutedReads);
  (globalThis as { geometrySnapshot?: () => void }).geometrySnapshot?.();
  fireEvent.click(within(bar).getByRole("button", { name: "Desligar" }));
  expect(bar.isConnected).toBe(false);
  const reads = remote.reads;
  await act(() => Bun.sleep(100));
  expect(remote.reads).toBe(reads);
});

test("captions alone never light the halo, and a remote disconnect clears it", async () => {
  domWindow().happyDOM.settings.device.prefersReducedMotion = "no-preference";
  const { events, remote, bar, level, services } = await callDoug("DougDeOperacoesInternacionaisDaAmericaLatina");
  const caption = "PlanejamentoDaSemana".repeat(10);
  act(() => events.event?.({ type: "session.output_transcript.delta", delta: caption }));
  expect(bar.textContent).toContain(caption);
  await act(() => Bun.sleep(100));
  expect(level()).toBe(0);
  await showIn(services, "en");
  expect(bar.textContent).toContain(caption);
  await showIn(services, "pt-BR");
  remote.sample = 0.2;
  await waitFor(() => expect(level()).toBe(1));
  await act(async () => events.closed?.("connection_lost"));
  expect(level()).toBe(0);
  expect(bar.querySelector(".ac-voice-halo")?.hasAttribute("data-active")).toBe(false);
  fireEvent.click(within(bar).getByRole("button", { name: "Fechar" }));
});

test("hiding the window stops sampling; restoring it picks up the current voice", async () => {
  domWindow().happyDOM.settings.device.prefersReducedMotion = "no-preference";
  replace(document, "hasFocus", () => true);
  restore.push(watchSight(), () => Reflect.deleteProperty(document.documentElement.dataset, "windowHidden"));
  const { mic, bar, level } = await callDoug();
  mic.sample = 0.2;
  await waitFor(() => expect(level()).toBe(1));
  const hide = (hidden: boolean) =>
    act(() => {
      document.documentElement.toggleAttribute("data-window-hidden", hidden);
      window.dispatchEvent(new Event(WINDOW_VISIBILITY_EVENT));
    });
  hide(true);
  const reads = mic.reads;
  mic.sample = 0.05;
  await act(() => Bun.sleep(100));
  expect(mic.reads).toBe(reads);
  expect(level()).toBe(0);
  hide(false);
  await waitFor(() => expect(level()).toBeGreaterThan(0));
  expect(level()).toBeLessThan(1);
  fireEvent.click(within(bar).getByRole("button", { name: "Desligar" }));
});

test("a namesake is not the workspace's Doug", async () => {
  const { controls } = await runtime(withRightHand(seedState(), { builtin: undefined }));
  await act(async () => controls.current?.callAgent(LODI_ID, "dm"));
  await settle();
  const bar = within(document.body).getByRole("region", { name: "Chamada com Doug" });
  expect(bar.querySelector(".ac-voice-halo")).toBeNull();
  expect(bar.querySelector(".lv-callbar__face")).not.toBeNull();
  fireEvent.click(within(bar).getByRole("button", { name: "Desligar" }));
});

test("in a room the Doug tile lights only for his voice, not another speaker", async () => {
  domWindow().happyDOM.settings.device.prefersReducedMotion = "no-preference";
  const { controls, api, snapshot, mic } = await runtime();
  api.liveVoice.joinRoom = async (_orgId, channelId, agentIds) => ({
    id: "live-room",
    channelId,
    agentIds,
    topic: null,
    status: "live",
    hostUserId: null,
    people: [],
    startedAt: new Date().toISOString(),
    endedAt: null,
    lines: [],
    reportMessageId: null,
  });
  await act(async () => controls.current?.startRoom("room", [LODI_ID], "Design"));
  const room = snapshot.room;
  if (!room) throw new Error("Room did not start");
  try {
    const halo = document.querySelector<HTMLElement>(".lv-tile .ac-voice-halo");
    expect(halo?.querySelector("img")?.getAttribute("src")).toBe(DOUG_LOGO_URL);
    mic.sample = 0.2;
    await waitFor(() => expect(document.querySelector(".lv-tile[data-speaking]")).not.toBeNull());
    expect(halo?.style.getPropertyValue("--voice-level")).toBe("0");
    const speaker = spyOn(room, "level").mockImplementation((who) => (who === `agent:${LODI_ID}` ? 0.87 : 0));
    restore.push(() => speaker.mockRestore());
    await waitFor(() => expect(halo?.style.getPropertyValue("--voice-level")).toBe("0.87"));
    expect(halo?.closest(".lv-tile")?.hasAttribute("data-speaking")).toBe(true);
    (globalThis as { geometrySnapshot?: () => void }).geometrySnapshot?.();
  } finally {
    await act(() => room.leave());
  }
});

test("reduced motion keeps the logo, controls and status without sampling audio for decoration", async () => {
  const { mic, remote, bar } = await callDoug();
  await act(() => Bun.sleep(100));
  expect(mic.reads + remote.reads).toBe(0);
  expect(bar.textContent).toContain("Ouvindo");
  expect(within(bar).getByRole("button", { name: "Desligar o microfone" }).getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(within(bar).getByRole("button", { name: "Desligar" }));
});
