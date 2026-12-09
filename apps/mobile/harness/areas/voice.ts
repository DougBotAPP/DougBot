/**
 * The screen harness's voice messages (harness/README.md): a WhatsApp conversation with a voice message each way and
 * the app's own voice messages in a conversation with Rosa, so the players can be photographed. The audio is a tone
 * the server makes with ffmpeg (`server.ts`).
 */
import { DMS } from "../fixtures";
import { at, type Fixture, fixed, get, ID, id, ME_ID } from "../kit";

const WA = id(901);
const MARINA = id(911);
export const DM_ROSA = id(102);
/** A voice message's bars as WhatsApp sends them (64 of 0 to 100): a speaking shape. */
const wave = (seed: number) =>
  Array.from({ length: 64 }, (_, i) => Math.round(20 + 70 * Math.abs(Math.sin(i * 0.37 + seed) * Math.cos(i * 0.11))));
const peaks = (seed: number) => wave(seed).map((v) => v / 100);

const waMsg = (
  n: number,
  fromMe: boolean,
  kind: string,
  body: string,
  when: string,
  more: Record<string, unknown> = {},
) => ({
  id: id(920 + n),
  chatId: MARINA,
  fromMe,
  senderName: fromMe ? "Estúdio" : "Marina",
  senderPhone: fromMe ? null : "5511988887777",
  kind,
  body,
  replyToId: null,
  media: null,
  wave: null,
  file: false,
  status: fromMe ? "read" : "received",
  sentByUserId: fromMe ? ME_ID : null,
  sentByAgentId: null,
  at: when,
  quote: null,
  reactions: [],
  size: null,
  thumb: false,
  ...more,
});

const voiceOut = { media: { mimeType: "audio/ogg; codecs=opus", fileName: null, seconds: 12 }, file: true };
const CHAT = {
  id: MARINA,
  phone: "5511988887777",
  name: "Marina (Vento Sul)",
  group: false,
  lastAt: at(10, 4),
  lastText: "",
  lastKind: "audio",
  lastFromMe: false,
  lastStatus: null,
  unread: 0,
  agent: null,
  agentQuietUntil: null,
  agentNote: "",
  photo: false,
  member: null,
  client: null,
};

/** The pictures behind the conversation's photos and the video's first frame (`IMAGES` in `fixtures.ts`), by message. */
export const WA_PICTURES: Record<string, string> = {
  [id(931)]: "cacau",
  [id(932)]: "canela",
  [id(933)]: "inverno",
  [id(934)]: "mar",
  [id(935)]: "carrossel",
};
const picture = (n: number, when: string) =>
  waMsg(n, true, "image", "", when, {
    id: id(930 + n),
    file: true,
    media: { mimeType: "image/jpeg", fileName: null, seconds: null },
    size: { width: 1080, height: 1350 },
    status: "read",
  });

// Latest first, as the server answers.
const MESSAGES = [
  waMsg(5, false, "audio", "", at(10, 4), { ...voiceOut, wave: wave(2.1) }),
  waMsg(4, true, "audio", "", at(10, 1), { ...voiceOut, wave: wave(0.7), media: { ...voiceOut.media, seconds: 34 } }),
  waMsg(3, false, "text", "Consegue me explicar por áudio como fica o cronograma?", at(9, 58)),
  waMsg(6, false, "video", "O vídeo do apartamento decorado 🏡", at(9, 52), {
    id: id(935),
    file: true,
    thumb: true,
    media: { mimeType: "video/mp4", fileName: null, seconds: 23 },
    size: { width: 1080, height: 1350 },
  }),
  picture(4, at(9, 41)),
  picture(3, at(9, 41)),
  picture(2, at(9, 41)),
  picture(1, at(9, 41)),
  waMsg(2, true, "text", "Oi, Marina! Mandei as capas pro portal 😊", at(9, 40), {
    reactions: [{ emoji: "❤️", count: 1, mine: false }],
  }),
  waMsg(1, false, "text", "Bom dia! Tem novidade das capas?", at(9, 31)),
];

const dmVoice = (
  n: number,
  author: { type: string; id: string },
  ms: number,
  seed: number,
  words: string,
  when: string,
) => ({
  id: `m-rosa-${n}`,
  channelId: DM_ROSA,
  threadId: null,
  author,
  body: words,
  mentionedAgentIds: [] as string[],
  agentRunId: author.type === "agent" ? `r-rosa-${n}` : null,
  meta: { voice: { clipId: `clip-${n}`, durationMs: ms, peaks: peaks(seed) } },
  createdAt: when,
});

export const VOICE_FIXTURES: Fixture[] = [
  get("/whatsapp", {
    on: true,
    manage: true,
    accounts: [
      {
        id: WA,
        label: "Estúdio",
        mine: true,
        status: "connected",
        phone: "5511999990000",
        agentId: null,
        // The conversation reads the agent's quiet time from it: without it the screen doesn't open.
        agentStyle: { waitSeconds: 20, pace: "natural", messages: 2, quietMinutes: 60 },
      },
    ],
  }),
  get(`/whatsapp/accounts/${ID}/chats`, { chats: [CHAT], next: null }),
  get(`/whatsapp/accounts/${ID}/chats/${ID}/messages`, { chat: CHAT, messages: MESSAGES, next: null }),
  get(`/channels/${DM_ROSA}`, {
    id: DM_ROSA,
    name: "dm",
    topic: "",
    visibility: "private",
    isMember: true,
    createdAt: "2026-09-02T12:00:00.000Z",
    kind: "dm",
  }),
  get(`/channels/${DM_ROSA}/messages`, {
    messages: [
      dmVoice(
        2,
        { type: "agent", id: "a-rosa" },
        21_000,
        1.3,
        "Ana, as três capas estão no portal. A primeira é a minha aposta.",
        at(9, 50),
      ),
      dmVoice(1, { type: "person", id: ME_ID }, 9_000, 0.4, "Rosa, qual capa você escolheria?", at(9, 45)),
    ],
  }),
  get(`/channels/${DM_ROSA}/active-runs`, { runs: [] }),
  // Recording is allowed here: the composer's microphone records a voice message (a tap hands free, a hold while held).
  get("/voice/allowed", { allowed: true }),
  get("/dms", {
    dms: [
      ...DMS,
      {
        channelId: DM_ROSA,
        with: { type: "agent", id: "a-rosa", name: "Rosa", handle: "rosa" },
        lastMessage: { id: "m-rosa-2", body: "", createdAt: at(9, 50), authorType: "agent" },
        unread: 0,
        lastReadAt: at(9, 50),
        everRead: true,
      },
    ],
  }),
];

/** The audio both players load: WhatsApp's file route and the app's voice route. */
export const VOICE_AUDIO = [
  fixed("GET", "/api/app/organizations/[^/]+/whatsapp/accounts/[^/]+/messages/[^/]+/file", null),
  fixed("GET", "/api/app/organizations/[^/]+/voice/[^/]+/audio", null),
].map((f) => f.pattern);
