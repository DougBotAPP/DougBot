import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ApiClient, WhatsAppAccount, WhatsAppChat, WhatsAppMessage } from "@dougbot/client";
import { cleanup, within } from "@testing-library/react";
import { builtCss, declarations } from "./built-css";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp, settle } from "./render";

/**
 * A contact's photo, video and voice message in the web conversation, as WhatsApp Web shows them: the voice message
 * plays from a real player (play, a wave to seek, its length), the photo and the video keep their own shape (a phone's
 * 9:16 stands tall), and the video plays in the bubble with its controls.
 */

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

const ACCOUNT_ID = "0193e0a0-0000-7000-8000-00000000a001";
const CHAT_ID = "0193e0a0-0000-7000-8000-00000000c001";

const account: WhatsAppAccount = {
  id: ACCOUNT_ID,
  label: "Comercial",
  status: "connected",
  phone: "5511911112222",
  pushName: "Zim",
  qr: null,
  people: [],
  agentId: null,
  instructions: "",
  agentOn: false,
  agentStyle: { waitSeconds: 8, pace: "natural", messages: 3, quietMinutes: 60 },
  teamDoug: false,
  mine: true,
  manage: true,
  createdAt: "2026-11-20T10:00:00.000Z",
};

const chat: WhatsAppChat = {
  id: CHAT_ID,
  phone: "5511933334444",
  name: "Marina",
  group: false,
  lastAt: "2026-11-21T10:03:00.000Z",
  lastText: "",
  lastKind: "audio",
  lastFromMe: false,
  unread: 0,
  agent: null,
  agentQuietUntil: null,
  agentNote: "",
};

const message = (
  id: string,
  kind: string,
  media: WhatsAppMessage["media"],
  at: string,
  over = {},
): WhatsAppMessage => ({
  id,
  chatId: CHAT_ID,
  fromMe: false,
  senderName: "Marina",
  senderPhone: "5511933334444",
  kind,
  body: "",
  replyToId: null,
  media,
  file: true,
  status: "read",
  sentByUserId: null,
  sentByAgentId: null,
  at,
  ...over,
});

const MESSAGES = [
  message("m-photo", "image", { mimeType: "image/jpeg", fileName: null, seconds: null }, "2026-11-21T10:01:00.000Z"),
  message("m-video", "video", { mimeType: "video/mp4", fileName: null, seconds: 12 }, "2026-11-21T10:02:00.000Z"),
  message("m-voice", "audio", { mimeType: "audio/ogg", fileName: null, seconds: 6 }, "2026-11-21T10:03:00.000Z", {
    wave: [10, 40, 80, 60, 20, 90, 30],
  }),
];

async function go() {
  const api = createFakeApi(seedState());
  const calls: Record<string, (...args: unknown[]) => Promise<unknown>> = {
    overview: async () => ({ on: true, manage: true, accounts: [account] }),
    chats: async () => ({ chats: [chat], next: null }),
    messages: async () => ({ messages: MESSAGES, next: null }),
    stickers: async () => ({ stickers: [] }),
    read: async () => ({}),
  };
  // Anything else the page asks of the number answers quietly.
  (api as { whatsapp?: unknown }).whatsapp = new Proxy(calls, {
    get: (target, key: string) => target[key] ?? (async () => ({})),
  }) as unknown as ApiClient["whatsapp"];
  await renderApp(`/org/${ORG_ID}/whatsapp?account=${ACCOUNT_ID}&chat=${CHAT_ID}`, { api });
  await settle(10);
}

const bubbleOf = (id: string) => document.querySelector<HTMLElement>(`[data-message-id="${id}"], #wa-${id}`);

describe("WhatsApp media in the web conversation", () => {
  test("a voice message plays from a real player: play, a wave to seek along, and its length", async () => {
    await go();
    const voice = document.querySelector<HTMLElement>(".wa-bubble__voice");
    expect(voice).not.toBeNull();
    const player = within(voice as HTMLElement);
    expect(player.getByRole("button", { name: "Ouvir" })).toBeTruthy();
    const seek = player.getByRole("slider", { name: "Posição do áudio" });
    expect(seek.getAttribute("aria-valuemax")).toBe("6");
    expect(voice?.textContent).toContain("0:06");
    // Never the browser's bare <audio controls>, which a shrinking bubble squeezes to a "⋮".
    expect(document.querySelector("audio[controls]")).toBeNull();
  });

  test("the photo and the video are whole, in their own shape; the video plays in the bubble with its controls", async () => {
    await go();
    const photo = document.querySelector<HTMLImageElement>(".wa-bubble__pic > img");
    expect(photo?.getAttribute("src")).toContain("/messages/m-photo/file");
    const video = document.querySelector<HTMLVideoElement>("video.wa-bubble__video");
    expect(video?.hasAttribute("controls")).toBe(true);
    expect(video?.hasAttribute("playsinline")).toBe(true);
    expect(video?.getAttribute("preload")).toBe("metadata");
    expect(bubbleOf("m-video") ?? video).toBeTruthy();

    // The sheet: no square crop, no fixed 16:9 box, lengths (not a percentage of the shrinking bubble) for the most.
    const css = await builtCss("src/pages/whatsapp.css");
    const pic = declarations(css, ".wa-bubble__pic");
    const media = declarations(css, ".wa-bubble__pic>img");
    const clip = declarations(css, ".wa-bubble__video");
    expect(pic.some(([p]) => p === "aspect-ratio")).toBe(false);
    expect([...media, ...clip].some(([p]) => p === "aspect-ratio")).toBe(false);
    expect(media).toContainEqual(["object-fit", "contain"]);
    expect(media).toContainEqual(["height", "auto"]);
    expect(media).toContainEqual(["max-height", "420px"]);
    expect(media.find(([p]) => p === "max-width")?.[1]).not.toContain("%");
    const voice = declarations(css, ".wa-bubble__voice.ac-voice");
    expect(voice).toContainEqual(["width", "296px"]);
  });
});

describe("the conversation's header", () => {
  test("a narrow conversation (beside the CRM panel) sends its controls to a line of their own, never breaking the name letter by letter", async () => {
    const css = await builtCss("src/pages/whatsapp.css");
    const head = declarations(css, ".wa-conv__head");
    expect(head).toContainEqual(["flex-wrap", "wrap"]);
    const face = declarations(css, ".wa-conv__face");
    const flex = face.find(([p]) => p === "flex")?.[1] ?? "";
    // The build writes `1 1 12rem` as `12rem`: it grows and shrinks from a basis, never a fixed width.
    expect(flex).toMatch(/^(1 1 )?\d+(\.\d+)?rem$/);
    expect(face).toContainEqual(["min-width", "0"]);
  });
});
