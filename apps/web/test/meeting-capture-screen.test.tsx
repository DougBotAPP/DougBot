import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { type ApiClient, ApiError, type MeetingCaptureInput, type MeetingSessionItem } from "@dougbot/client";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { stopCapture } from "@/meetings/capture";
import { FRAME_MS, RATE } from "@/meetings/capture-cut";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp, settle } from "./render";

/**
 * "Gravar reunião" (docs/adr/doug-0126-meeting-bot.md, "Recording from the person's browser") on the screen: what the
 * person sees from the click to the minutes, with the browser's own sound parts played here.
 */

class Track {
  enabled = true;
  readyState = "live";
  private ended: (() => void)[] = [];
  constructor(readonly kind: "audio" | "video") {}
  addEventListener = (_type: "ended", told: () => void) => void this.ended.push(told);
  /** The person closed the tab, or pressed the browser's own "stop sharing". */
  close() {
    this.readyState = "ended";
    for (const told of this.ended) told();
  }
  stop() {
    this.readyState = "ended";
  }
}
class Stream {
  constructor(readonly tracks: Track[]) {}
  getTracks = () => this.tracks;
  getAudioTracks = () => this.tracks.filter((t) => t.kind === "audio");
}
type Port = { onmessage: ((e: { data: ArrayBuffer }) => void) | null };
/** One per channel, in the order they are made: the meeting's, then the microphone's. */
let ports: Port[] = [];
let shared: () => Promise<Stream>;
let copied: string[] = [];
let tab: Stream;

const context = class {
  state = "running";
  audioWorklet = { addModule: async () => {} };
  createMediaStreamSource = () => ({ connect: () => {} });
  resume = async () => {};
  close = async () => {};
};
const worklet = class {
  port: Port = { onmessage: null };
  constructor() {
    ports.push(this.port);
  }
};
const stand: Record<string, unknown> = {
  CaptureController: class {},
  AudioContext: context,
  AudioWorkletNode: worklet,
  MediaStream: Stream,
};
const before = new Map<object, Map<string, PropertyDescriptor | undefined>>();
function put(on: object, name: string, value: unknown) {
  const kept = before.get(on) ?? new Map();
  if (!kept.has(name)) kept.set(name, Object.getOwnPropertyDescriptor(on, name));
  before.set(on, kept);
  Object.defineProperty(on, name, { configurable: true, writable: true, value });
}
beforeAll(() => {
  for (const [name, value] of Object.entries(stand)) {
    put(globalThis, name, value);
    if ((window as unknown) !== globalThis) put(window, name, value);
  }
  put(navigator, "mediaDevices", {
    getDisplayMedia: () => shared(),
    getUserMedia: async () => new Stream([new Track("audio")]),
  });
  put(navigator, "clipboard", { writeText: async (text: string) => void copied.push(text) });
});
afterAll(() => {
  for (const [on, names] of before) {
    for (const [name, was] of names) {
      if (was) Object.defineProperty(on, name, was);
      else delete (on as Record<string, unknown>)[name];
    }
  }
});

const SESSION: MeetingSessionItem = {
  id: "00000000-0000-4000-8000-00000000ca70",
  orgId: ORG_ID,
  platform: "computer",
  urlLabel: "",
  title: "Alinhamento semanal com a diretoria e o time de produto",
  status: "in_call",
} as MeetingSessionItem;

let sent: MeetingCaptureInput[] = [];
let answer: () => void;
let left: string[] = [];
let started: string[] = [];

beforeEach(() => {
  ports = [];
  copied = [];
  sent = [];
  left = [];
  started = [];
  answer = () => {};
  tab = new Stream([new Track("video"), new Track("audio")]);
  shared = async () => tab;
});
afterEach(async () => {
  await act(() => stopCapture());
  cleanup();
});

async function open() {
  const api = createFakeApi(seedState()) as ApiClient;
  const meetings: Partial<NonNullable<ApiClient["meetings"]>> = {
    list: async () => ({ sessions: started.length && !left.length ? [SESSION] : [] }),
    capture: async (_org, input) => {
      started.push(input.title);
      return { ...SESSION, title: input.title };
    },
    capturePiece: async (_org, _id, input) => {
      answer();
      sent.push(input);
      return { segment: null };
    },
    leave: async (_org, id) => {
      left.push(id);
      return { ...SESSION, status: "leaving" };
    },
  };
  api.meetings = meetings as NonNullable<ApiClient["meetings"]>;
  await renderApp(`/org/${ORG_ID}/meetings`, { api });
  await settle(8);
}
const body = () => within(document.body);
const press = async (name: string) => {
  await act(async () => fireEvent.click(body().getByRole("button", { name })));
  await settle(8);
};
async function record() {
  await press("Gravar reunião");
  await press("Copiar aviso e gravar");
  await waitFor(() => expect(bar()).toBeTruthy());
}
const bar = () => document.querySelector<HTMLElement>(".mh-capbar");
const say = (port: Port, frames = 20) =>
  act(async () => {
    for (let i = 0; i < frames; i++) {
      const pcm = Int16Array.from({ length: (RATE * FRAME_MS) / 1000 }, (_, at) => (at % 2 ? 3_000 : -3_000));
      port.onmessage?.({ data: pcm.buffer as ArrayBuffer });
    }
  });

describe("recording a meeting from the browser", () => {
  test("from the click to the end: the notice copied, the two voices apart, everything sent before it ends", async () => {
    await open();
    await record();
    expect(copied).toHaveLength(1);
    expect(copied[0]).toContain("gravando");
    expect(started[0]).toContain("Reunião de");
    expect(bar()?.textContent).toContain("Gravando");
    // Its bar says it: not the page's line of calls again, and no second button to start one.
    expect(document.querySelector(".mh-live")).toBeNull();
    expect(body().queryByRole("button", { name: "Gravar reunião" })).toBeNull();

    await say(ports[0] as Port);
    await say(ports[1] as Port);
    await press("Parar gravação");
    await waitFor(() => expect(left).toEqual([SESSION.id]));
    expect(sent.flatMap((s) => (s.piece ? [s.piece.from] : [])).sort()).toEqual(["me", "meeting"]);
    expect(sent.flatMap((s) => (s.piece ? [s.piece.seq] : []))).toEqual([1, 2]);
    expect(bar()).toBeNull();
    expect(tab.tracks.map((t) => t.readyState)).toEqual(["ended", "ended"]);
    expect(document.body.textContent).toContain("Gravação encerrada");
  });

  test("the microphone has its own switch", async () => {
    await open();
    await record();
    await press("Microfone ligado");
    expect(body().getByRole("button", { name: "Microfone desligado" }).getAttribute("aria-pressed")).toBe("false");
  });

  test("closing the meeting's tab ends it", async () => {
    await open();
    await record();
    await act(async () => tab.tracks[0]?.close());
    await waitFor(() => expect(left).toEqual([SESSION.id]));
    expect(bar()).toBeNull();
  });

  test("a server that doesn't answer is said, and the piece is sent again", async () => {
    let failures = 1;
    answer = () => {
      if (failures-- > 0) throw new ApiError(503, "unavailable", "restarting");
    };
    await open();
    await record();
    await say(ports[0] as Port, 400);
    await settle(4);
    expect(bar()?.textContent).toContain("Sem resposta do servidor");
    await press("Parar gravação");
    await waitFor(() => expect(left).toEqual([SESSION.id]));
    expect(sent.filter((s) => s.piece).map((s) => s.piece?.seq)).toEqual([1, 2]);
  });

  test("ended from elsewhere, it stops here too", async () => {
    answer = () => {
      throw new ApiError(409, "meeting.capture_over", "over");
    };
    await open();
    await record();
    await say(ports[0] as Port, 400);
    await waitFor(() => expect(bar()).toBeNull());
    expect(left).toEqual([]);
    expect(document.body.textContent).toContain("A gravação foi encerrada");
  });

  test("a tab shared with no sound starts nothing and says what to do; a picker closed says nothing", async () => {
    await open();
    tab = new Stream([new Track("video")]);
    await press("Gravar reunião");
    await press("Copiar aviso e gravar");
    expect(body().getByRole("alert").textContent).toContain("A aba veio sem áudio");
    expect(tab.tracks[0]?.readyState).toBe("ended");
    shared = async () => {
      throw new DOMException("no", "NotAllowedError");
    };
    await press("Copiar aviso e gravar");
    expect(body().queryByRole("alert")).toBeNull();
    expect(started).toEqual([]);
  });

  test("a browser that can't says where it works, and starts nothing", async () => {
    const { CaptureController: was } = window as unknown as { CaptureController?: unknown };
    delete (window as unknown as { CaptureController?: unknown }).CaptureController;
    await open();
    await press("Gravar reunião");
    expect(body().getByRole("alert").textContent).toContain("Chrome");
    expect((body().getByRole("button", { name: "Copiar aviso e gravar" }) as HTMLButtonElement).disabled).toBe(true);
    put(window, "CaptureController", was);
  });
});
