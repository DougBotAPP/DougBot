/**
 * WhatsApp numbers people connect to the workspace, through a gateway that speaks WhatsApp Web for them. Optional:
 * the server has it only with `WHATSAPP_GATEWAY_URL` and `WHATSAPP_GATEWAY_KEY`; without them the app shows no
 * WhatsApp anywhere. The gateway keeps the sessions and nothing else: every conversation lives in our database,
 * written from the events it posts to us (`parseEvolutionEvent`). Its admin key and each number's token stay on the
 * server, so a browser never talks to it.
 */

/** A chat's or a person's address on WhatsApp (`5511999999999@s.whatsapp.net`, `…@g.us` for a group). */
export type WhatsAppJid = string;

export type WhatsAppMessageKind =
  | "text"
  | "image"
  | "video"
  | "audio"
  | "document"
  | "sticker"
  | "location"
  | "contact"
  | "poll"
  /** A vote on a poll (`WhatsAppMessage.pollVote`): kept on the poll, never a message of its own. */
  | "poll_vote"
  | "reaction"
  | "other";

/**
 * The ad (or post) a contact tapped to write to the number, as WhatsApp tells it on the message they sent from it: the
 * identifiers alone, never the ad's words or addresses. Null where WhatsApp told none.
 */
export interface WhatsAppAdOrigin {
  /** What was tapped, in Meta's word: `ad` or `post`. */
  sourceType: string | null;
  /** The ad's (or post's) id at Meta. */
  sourceId: string | null;
  /** The click's own id, which Meta's Conversions API takes back. */
  ctwaClid: string | null;
  /** Rarely told: Meta names the ad, and the ad's id leads to its campaign. */
  campaignId: string | null;
}

/** One message as the gateway tells it, whoever sent it. */
export interface WhatsAppMessage {
  /** WhatsApp's own id: the same message never has two. */
  id: string;
  chat: WhatsAppJid;
  /**
   * The same person's other address. WhatsApp names a person by their number (`…@s.whatsapp.net`) or by a hidden
   * id (`…@lid`), and not always the same one for both directions of one conversation: `chat` is the number
   * whenever the event tells it, and this the hidden id, so both land in one conversation. Null: not told.
   */
  chatLid?: WhatsAppJid | null;
  /** Who wrote it. In a one-to-one chat, the other person or this number. */
  sender: WhatsAppJid;
  /** The sender's name as their own phone tells it (outside text); empty when unknown. */
  senderName: string;
  fromMe: boolean;
  group: boolean;
  /** The group's name when the gateway sent it along; empty otherwise. */
  groupName: string;
  at: Date;
  kind: WhatsAppMessageKind;
  /** The words: a text's body, a file's caption, a reaction's emoji. Outside text. */
  text: string;
  /** The message this one answers, by WhatsApp's id. */
  replyTo: string | null;
  /** Who the message mentions with an @, by address (number or hidden id). Absent: none. */
  mentions?: WhatsAppJid[];
  /** A poll's choices, as its creator wrote them (outside text), when it is one. */
  poll?: { options: string[]; selectableCount: number | null };
  /**
   * A vote: the poll it answers (by WhatsApp's id) and the choices picked, by their words. Only a gateway that
   * decrypts votes tells the choices; empty: the vote came but couldn't be read.
   */
  pollVote?: { pollId: string; selected: string[] };
  /** The ad it was written from. Absent: none told. */
  adOrigin?: WhatsAppAdOrigin;
  /** A file's type and name, when it is one. */
  media: { mimeType: string; fileName: string | null; seconds: number | null } | null;
  /**
   * The message as WhatsApp carries it, kept for files alone: what the gateway needs back to fetch the file
   * (`downloadMedia`). Null for anything else.
   */
  raw: unknown;
}

/**
 * The message another one answers, as it goes out. WhatsApp's apps draw the quoted box from what the reply itself
 * carries, not from the message it points at: with no `sender` every phone shows it as its own ("You") and tells its
 * person they were answered, and with no words the box is empty.
 */
export interface WhatsAppQuote {
  id: string;
  /** Who wrote it, by address. Never empty: a message whose author isn't known is not quoted. */
  sender: WhatsAppJid;
  /** Its words: a text's body, a file's caption. Outside text. */
  text: string;
  /** A file's own message (`whatsappQuotedFile`), so the box shows the photo or the recording. */
  message?: Record<string, unknown> | null;
}

/** What the gateway tells us happened to one of its numbers. */
export type WhatsAppEvent =
  | { kind: "qr"; instanceId: string; image: string; code: string }
  | { kind: "connected"; instanceId: string; jid: WhatsAppJid; name: string }
  /** `logged_out`: the phone removed this device, so only a new QR code brings it back. */
  | { kind: "disconnected"; instanceId: string; reason: "logged_out" | "dropped" | "qr_timeout" }
  | { kind: "message"; instanceId: string; message: WhatsAppMessage }
  /** `failed`: accepted when sent and refused afterwards (Meta's Cloud API tells it so), `error` saying why. */
  | {
      kind: "receipt";
      instanceId: string;
      chat: WhatsAppJid;
      ids: string[];
      state: "delivered" | "read" | "failed";
      error?: string;
    }
  /** The conversation was read on the phone, or another device of this number: nothing in it is unread anymore. */
  | { kind: "read_self"; instanceId: string; chat: WhatsAppJid }
  /** A message was deleted for everyone. */
  | { kind: "revoked"; instanceId: string; id: string }
  /** A message's words were changed by whoever wrote it. */
  | { kind: "edited"; instanceId: string; id: string; text: string }
  /**
   * Conversations as the phone had them: WhatsApp sends them in pieces right after a number is linked, and again
   * when older messages of one conversation are asked for (`requestHistory`).
   */
  | { kind: "history"; instanceId: string; chats: WhatsAppHistoryChat[]; names: { jid: WhatsAppJid; name: string }[] };

/** One conversation of a piece of history, with the messages that piece carries. */
export interface WhatsAppHistoryChat {
  jid: WhatsAppJid;
  /** The person's hidden id, when the phone told both (`WhatsAppMessage.chatLid`). */
  lid?: WhatsAppJid | null;
  /** A group's subject, or the contact's name; empty when the phone told none. */
  name: string;
  messages: (WhatsAppMessage & { status: "received" | "sent" | "delivered" | "read" })[];
}

export interface WhatsAppSent {
  id: string;
  at: Date;
}

/** One member of a group, as WhatsApp lists them (docs/adr/doug-0161-whatsapp-group-autopilot.md). */
export interface WhatsAppGroupParticipant {
  /** Their address: a number (`…@s.whatsapp.net`) or, where the group hides numbers, a hidden id (`…@lid`). */
  jid: WhatsAppJid;
  /** Their hidden id, when the gateway told both. */
  lid: WhatsAppJid | null;
  isAdmin: boolean;
  isSuperAdmin: boolean;
}

/** A group as WhatsApp describes it now. The subject and description are outside text. */
export interface WhatsAppGroupInfo {
  jid: WhatsAppJid;
  subject: string;
  description: string;
  participants: WhatsAppGroupParticipant[];
}

/** Most choices a WhatsApp poll takes. */
export const WHATSAPP_POLL_OPTIONS_MAX = 12;

export interface WhatsAppGateway {
  readonly name: string;
  /** A new number's place in the gateway, not yet connected. `token` is what every call for it carries. */
  createInstance(input: { name: string; token: string }): Promise<{ instanceId: string }>;
  /** Starts the session: the QR code follows as an event, to `webhookUrl`, as does everything after it. */
  connect(token: string, input: { webhookUrl: string }): Promise<void>;
  status(token: string): Promise<{ connected: boolean; loggedIn: boolean }>;
  /** Ends the session on the phone too ("Linked devices"). */
  logout(token: string): Promise<void>;
  deleteInstance(instanceId: string): Promise<void>;
  /**
   * `mentions`: the people an @ in the words names, by address, so their phones show it as a mention (a group's
   * members). A gateway that has no mentions (Meta's Cloud API) sends the words alone.
   */
  sendText(
    token: string,
    input: { to: WhatsAppJid; text: string; replyTo?: WhatsAppQuote | null; mentions?: WhatsAppJid[] },
  ): Promise<WhatsAppSent>;
  /**
   * Sends a file. `kind` is how WhatsApp shows it: a picture (JPEG, PNG or WebP), a video (MP4), a voice message
   * (`audio`: any recording, which the gateway turns into WhatsApp's own format) or a document (anything). The
   * answer carries the file's message, kept to open the file later.
   */
  sendFile(
    token: string,
    input: {
      to: WhatsAppJid;
      kind: WhatsAppFileKind;
      /** The file: bytes, or a `Blob` (a file on disk, `Bun.file`) that is sent without being read into memory here. */
      bytes: Uint8Array | Blob;
      mimeType: string;
      fileName: string;
      caption?: string;
      replyTo?: WhatsAppQuote | null;
      /**
       * A video WhatsApp should play as a GIF (silent, looping, no play button): asked as `gifPlayback`. A gateway
       * that doesn't know the field sends an ordinary short video.
       */
      gif?: boolean;
      /** A recorded voice note (PTT); Meta Cloud API requires mono Ogg Opus + voice: true. */
      voice?: boolean;
      /** Who the caption's @ names, as in `sendText`. */
      mentions?: WhatsAppJid[];
    },
  ): Promise<WhatsAppSent & { message: Record<string, unknown> | null }>;
  /**
   * Sends a sticker. The gateway fetches the picture itself from `url` (an address it can reach) and sends it as a
   * still sticker: one that moved arrives without its motion.
   */
  sendSticker(
    token: string,
    input: { to: WhatsAppJid; url: string },
  ): Promise<WhatsAppSent & { message: Record<string, unknown> | null }>;
  markRead(token: string, input: { chat: WhatsAppJid; ids: string[] }): Promise<void>;
  /**
   * "Typing…" on the other side's screen, as WhatsApp's own apps show while someone writes; `false` ends it.
   * `recording`: "recording audio…" instead, while a voice message is held. `messageId`: the latest inbound message's
   * WhatsApp id, used by gateways whose typing indicator is tied to a message (Meta's Cloud API).
   */
  setTyping(
    token: string,
    input: { chat: WhatsAppJid; typing: boolean; recording?: boolean; messageId?: string },
  ): Promise<void>;
  /**
   * A reaction on a message (`emoji` empty takes ours back). `fromMe`: the message is the number's own; in a group,
   * `participant` is who wrote it.
   */
  react(
    token: string,
    input: { chat: WhatsAppJid; id: string; fromMe: boolean; emoji: string; participant?: string | null },
  ): Promise<void>;
  /** Deletes one of the number's own messages for everyone, as WhatsApp's "Delete for everyone". */
  revoke(token: string, input: { chat: WhatsAppJid; id: string }): Promise<void>;
  /**
   * A message's file, fetched from WhatsApp and decrypted by the gateway. `message` is the file's message as it
   * arrived (`whatsappFileMessage`). WhatsApp keeps a file for a few weeks: later the gateway refuses.
   */
  downloadMedia(token: string, input: { message: Record<string, unknown> }): Promise<WhatsAppFile>;
  /**
   * Asks the phone for up to `count` messages of one conversation from before `before`, the oldest one we have.
   * They arrive later as a `history` event, only while the phone is on.
   */
  requestHistory(
    token: string,
    input: { chat: WhatsAppJid; before: { id: string; fromMe: boolean; at: Date }; count: number },
  ): Promise<void>;
  /**
   * Where a person's or a group's profile photo is now: a small one (96 px) on WhatsApp's own servers, at an
   * address that lasts some weeks. Null: they have none, or hide it from this number.
   */
  profilePhoto(token: string, input: { jid: WhatsAppJid }): Promise<string | null>;
  /**
   * The groups the number is in (docs/adr/doug-0161-whatsapp-group-autopilot.md). Optional: a gateway without groups
   * (Meta's Cloud API) has none of the three below.
   */
  listGroups?(token: string): Promise<WhatsAppGroupInfo[]>;
  /** One group's subject, description and members; null when the number isn't in it. */
  groupInfo?(token: string, groupJid: WhatsAppJid): Promise<WhatsAppGroupInfo | null>;
  /** Sends a poll: its question, 2 to 12 choices and how many each person may pick (1 by default). */
  sendPoll?(
    token: string,
    input: { to: WhatsAppJid; name: string; options: string[]; selectableCount?: number },
  ): Promise<WhatsAppSent>;
}

export type WhatsAppFileKind = "image" | "video" | "audio" | "document";

export interface WhatsAppFile {
  mimeType: string;
  bytes: Uint8Array;
}

/** The gateway refused a call, or didn't answer. `status` 0: no answer. */
export class WhatsAppGatewayError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "WhatsAppGatewayError";
  }
}

export interface EvolutionGoOptions {
  /** The gateway's address as this server reaches it (`http://whatsapp:8080`). */
  url: string;
  /** Its `GLOBAL_API_KEY`: makes and deletes instances. */
  apiKey: string;
  /** Tests pass a fake. */
  fetch?: typeof fetch;
}

/** What every event of a number's is asked for: messages both ways, receipts, the connection and its QR code. */
const SUBSCRIBE = ["MESSAGE", "SEND_MESSAGE", "READ_RECEIPT", "CONNECTION", "QRCODE", "HISTORY_SYNC"];
const TIMEOUT_MS = 30_000;
/** A file is uploaded to WhatsApp before its message goes, and a recording is converted first. */
const FILE_TIMEOUT_MS = 120_000;
/**
 * How long a file of `size` bytes may take to reach WhatsApp through the gateway: the base wait and 2 s a megabyte
 * (500 kB/s at the slowest), so a large video isn't cut off at two minutes while it is still going up.
 */
export const fileTimeoutMs = (size: number) => FILE_TIMEOUT_MS + Math.ceil(size / 1_000_000) * 2_000;
/** A file fetched back from WhatsApp comes as base64 in one answer: the same allowance as sending one. */
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

/**
 * Evolution Go's REST API (Apache-2.0, a separate service on the network): `apikey` is the global key for
 * `/instance/create` and `/instance/delete`, the instance's own token for everything else. Answers are
 * `{ message, data }` or `{ error }`.
 */
export function createEvolutionGoGateway(options: EvolutionGoOptions): WhatsAppGateway {
  const http = options.fetch ?? fetch;
  const base = options.url.replace(/\/+$/, "");

  const call = async (
    method: string,
    path: string,
    key: string,
    body?: unknown,
    timeoutMs = TIMEOUT_MS,
  ): Promise<unknown> => {
    let res: Response;
    try {
      res = await http(`${base}${path}`, {
        method,
        headers: { apikey: key, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new WhatsAppGatewayError(0, `The WhatsApp gateway didn't answer: ${String(error)}`);
    }
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      // An HTML error page from a proxy in between: the status says enough.
    }
    if (!res.ok) throw new WhatsAppGatewayError(res.status, str(rec(parsed).error) || `HTTP ${res.status}`);
    return rec(parsed).data;
  };

  return {
    name: "evolution-go",
    async createInstance({ name, token }) {
      const data = rec(await call("POST", "/instance/create", options.apiKey, { name, token }));
      const instanceId = str(data.id);
      if (!instanceId) throw new WhatsAppGatewayError(502, "The WhatsApp gateway made an instance without an id");
      return { instanceId };
    },
    async connect(token, { webhookUrl }) {
      await call("POST", "/instance/connect", token, { webhookUrl, subscribe: SUBSCRIBE });
    },
    async status(token) {
      const data = rec(await call("GET", "/instance/status", token));
      return { connected: data.Connected === true, loggedIn: data.LoggedIn === true };
    },
    async logout(token) {
      await call("DELETE", "/instance/logout", token);
    },
    async deleteInstance(instanceId) {
      await call("DELETE", `/instance/delete/${encodeURIComponent(instanceId)}`, options.apiKey);
    },
    async sendText(token, { to, text, replyTo, mentions }) {
      const data = rec(
        await call("POST", "/send/text", token, {
          number: to,
          text,
          ...(replyTo?.sender ? { quoted: quotedOf(replyTo) } : {}),
          ...(mentions?.length ? { mentionedJid: mentions.map(bareJid) } : {}),
        }),
      );
      const info = rec(data.Info);
      const id = str(info.ID);
      if (!id) throw new WhatsAppGatewayError(502, "The WhatsApp gateway sent a message without an id");
      return { id, at: date(info.Timestamp) };
    },
    async sendFile(token, { to, kind, bytes, mimeType, fileName, caption, replyTo, gif, mentions }) {
      // The file goes as a form (`multipart/form-data`): as JSON it would be a third larger.
      const form = new FormData();
      form.set("number", to);
      form.set("type", kind);
      form.set("filename", fileName);
      if (caption) form.set("caption", caption);
      if (replyTo?.sender) {
        const { message, ...quoted } = quotedOf(replyTo);
        for (const [field, value] of Object.entries(quoted)) form.set(`quoted.${field}`, value);
        if (message) form.set("quoted.message", JSON.stringify(message));
      }
      if (gif && kind === "video") form.set("gifPlayback", "true");
      for (const jid of mentions ?? []) form.append("mentionedJid", bareJid(jid));
      // A file on disk goes as it is read (Bun streams a file-backed `Blob` into the form), never whole in memory here.
      const blob = bytes instanceof Blob ? bytes : new Blob([bytes as Uint8Array<ArrayBuffer>]);
      form.set("file", new File([blob], fileName, { type: mimeType }), fileName);
      let res: Response;
      try {
        res = await http(`${base}/send/media`, {
          method: "POST",
          headers: { apikey: token },
          body: form,
          signal: AbortSignal.timeout(fileTimeoutMs(blob.size)),
        });
      } catch (error) {
        throw new WhatsAppGatewayError(0, `The WhatsApp gateway didn't answer: ${String(error)}`);
      }
      const parsed = rec(await res.json().catch(() => null));
      if (!res.ok) throw new WhatsAppGatewayError(res.status, str(parsed.error) || `HTTP ${res.status}`);
      const data = rec(parsed.data);
      const info = rec(data.Info);
      const id = str(info.ID);
      if (!id) throw new WhatsAppGatewayError(502, "The WhatsApp gateway sent a file without an id");
      const message = rec(data.Message);
      return { id, at: date(info.Timestamp), message: Object.keys(message).length > 0 ? message : null };
    },
    async sendSticker(token, { to, url }) {
      const data = rec(await call("POST", "/send/sticker", token, { number: to, sticker: url }));
      const info = rec(data.Info);
      const id = str(info.ID);
      if (!id) throw new WhatsAppGatewayError(502, "The WhatsApp gateway sent a sticker without an id");
      const message = rec(data.Message);
      return { id, at: date(info.Timestamp), message: Object.keys(message).length > 0 ? message : null };
    },
    async markRead(token, { chat, ids }) {
      if (ids.length > 0) await call("POST", "/message/markread", token, { id: ids, number: chat });
    },
    async setTyping(token, { chat, typing, recording }) {
      await call("POST", "/message/presence", token, {
        number: chat,
        state: typing ? "composing" : "paused",
        ...(typing && recording ? { isAudio: true } : {}),
      });
    },
    async react(token, { chat, id, fromMe, emoji, participant }) {
      await call("POST", "/message/react", token, {
        number: chat,
        id,
        fromMe,
        reaction: emoji,
        ...(participant ? { participant } : {}),
      });
    },
    async revoke(token, { chat, id }) {
      // The route checks `number`; the revoke itself reads `chat`.
      await call("POST", "/message/delete", token, { number: chat, chat, messageId: id });
    },
    async requestHistory(token, { chat, before, count }) {
      await call("POST", "/chat/history-sync", token, {
        messageInfo: {
          Chat: chat,
          IsFromMe: before.fromMe,
          IsGroup: isGroupJid(chat),
          ID: before.id,
          Timestamp: before.at.toISOString(),
        },
        count,
      });
    },
    async profilePhoto(token, { jid }) {
      try {
        const url = str(rec(await call("POST", "/user/avatar", token, { number: jid, preview: true })).url);
        return url || null;
      } catch (error) {
        // The gateway answers an error for "no photo" and "hidden from you" alike; only its silence and a refused
        // token are failures.
        if (error instanceof WhatsAppGatewayError && error.status !== 0 && error.status !== 401) return null;
        throw error;
      }
    },
    async listGroups(token) {
      const data = await call("GET", "/group/list", token);
      const list = Array.isArray(data) ? data : Array.isArray(rec(data).groups) ? (rec(data).groups as unknown[]) : [];
      return list.map(groupOf).filter((g): g is WhatsAppGroupInfo => g !== null);
    },
    async groupInfo(token, groupJid) {
      try {
        return groupOf(await call("POST", "/group/info", token, { groupJid }));
      } catch (error) {
        // Not in the group (or it is gone): the gateway answers an error, not an empty group.
        if (error instanceof WhatsAppGatewayError && (error.status === 400 || error.status === 404)) return null;
        throw error;
      }
    },
    async sendPoll(token, { to, name, options, selectableCount }) {
      const data = rec(
        await call("POST", "/send/poll", token, {
          number: to,
          question: name,
          options,
          maxAnswer: selectableCount ?? 1,
        }),
      );
      const info = rec(data.Info);
      const id = str(info.ID);
      if (!id) throw new WhatsAppGatewayError(502, "The WhatsApp gateway sent a poll without an id");
      return { id, at: date(info.Timestamp) };
    },
    async downloadMedia(token, { message }) {
      // The answer is a `data:` address: `data:<type>;base64,<bytes>`.
      const address = str(
        rec(await call("POST", "/message/downloadmedia", token, { message }, DOWNLOAD_TIMEOUT_MS)).base64,
      );
      const comma = address.indexOf(",");
      if (!address.startsWith("data:") || comma < 0) {
        throw new WhatsAppGatewayError(502, "The WhatsApp gateway answered without a file");
      }
      const mimeType = address.slice(5, comma).split(";")[0] || "application/octet-stream";
      const buf = Buffer.from(address.slice(comma + 1), "base64");
      return { mimeType, bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
    },
  };
}

/**
 * A quote in the gateway's own fields. `text` and `message` are DougBot's (deploy/whatsapp/quoted-message.patch): a
 * gateway without them still says who wrote the message, with an empty box.
 */
const quotedOf = (quote: WhatsAppQuote) => ({
  messageId: quote.id,
  participant: bareJid(quote.sender),
  ...(quote.text ? { text: quote.text } : {}),
  ...(quote.message ? { message: quote.message } : {}),
});

const rec = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const str = (value: unknown): string => (typeof value === "string" ? value : "");
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** A group as the gateway describes it (`types.GroupInfo`, PascalCase, or camelCase from a proxy); null: none. */
function groupOf(value: unknown): WhatsAppGroupInfo | null {
  const g = rec(value);
  const jid = bareJid(str(g.JID ?? g.jid ?? g.id));
  if (!isGroupJid(jid)) return null;
  const list = Array.isArray(g.Participants) ? g.Participants : Array.isArray(g.participants) ? g.participants : [];
  const participants = list
    .map((entry): WhatsAppGroupParticipant | null => {
      const p = rec(entry);
      const address = bareJid(str(p.JID ?? p.jid ?? p.id));
      if (!address) return null;
      const lid = bareJid(str(p.LID ?? p.lid));
      return {
        jid: address,
        lid: lid.endsWith("@lid") && lid !== address ? lid : address.endsWith("@lid") ? address : null,
        isAdmin: p.IsAdmin === true || p.isAdmin === true || p.IsSuperAdmin === true || p.isSuperAdmin === true,
        isSuperAdmin: p.IsSuperAdmin === true || p.isSuperAdmin === true,
      };
    })
    .filter((p): p is WhatsAppGroupParticipant => p !== null);
  return {
    jid,
    subject: str(g.Name ?? g.name ?? g.subject),
    description: str(g.Topic ?? g.topic ?? g.description),
    participants,
  };
}

/** The gateway's timestamps are RFC 3339; one it can't tell is "now". */
function date(value: unknown): Date {
  const at = typeof value === "string" || typeof value === "number" ? new Date(value) : null;
  return at && !Number.isNaN(at.getTime()) ? at : new Date();
}

/** A JID without the device part WhatsApp adds to a sender (`5511…:12@s.whatsapp.net`). */
export function bareJid(jid: string): WhatsAppJid {
  const at = jid.indexOf("@");
  if (at < 0) return jid;
  return `${jid.slice(0, at).split(":")[0]}${jid.slice(at)}`;
}

export const isGroupJid = (jid: string) => jid.endsWith("@g.us");

/** The phone number in a person's JID, digits only; null for a group, a channel or a hidden number (`@lid`). */
export function jidPhone(jid: string): string | null {
  const match = /^(\d{6,20})(?::\d+)?@s\.whatsapp\.net$/.exec(jid);
  return match?.[1] ?? null;
}

/** The files a message can be, by the field WhatsApp carries each in. */
const MEDIA_FIELDS = [
  ["imageMessage", "image"],
  ["videoMessage", "video"],
  ["audioMessage", "audio"],
  ["documentMessage", "document"],
  ["stickerMessage", "sticker"],
] as const;

/** Wrappers WhatsApp puts around the real message (disappearing chats, view once, a file with a caption). */
const WRAPPERS = [
  "ephemeralMessage",
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
  "documentWithCaptionMessage",
];

function unwrap(message: Record<string, unknown>): Record<string, unknown> {
  let current = message;
  for (let depth = 0; depth < 4; depth++) {
    const wrapper = WRAPPERS.find((key) => current[key] !== undefined);
    if (!wrapper) break;
    const inner = rec(rec(current[wrapper]).message);
    if (Object.keys(inner).length === 0) break;
    current = inner;
  }
  return current;
}

/**
 * The file's own message out of the one an event carried (`WhatsAppMessage.raw`), without the wrappers WhatsApp puts
 * around it: what the gateway takes back to fetch the file. Null: it carries no file.
 */
export function whatsappFileMessage(raw: unknown): Record<string, unknown> | null {
  const body = unwrap(rec(raw));
  const field = MEDIA_FIELDS.find(([name]) => body[name] !== undefined)?.[0];
  return field ? { [field]: withMediaAddress(rec(body[field])) } : null;
}

/**
 * A file's message as a reply carries it in its quoted box: without what it answered or mentioned itself. Null: no
 * file, or one meant to be seen once, which a quote must never hand over again.
 */
export function whatsappQuotedFile(raw: unknown): Record<string, unknown> | null {
  let current = rec(raw);
  for (let depth = 0; depth < 4; depth++) {
    if (
      current.viewOnceMessage !== undefined ||
      current.viewOnceMessageV2 !== undefined ||
      current.viewOnceMessageV2Extension !== undefined
    ) {
      return null;
    }
    const wrapper =
      current.ephemeralMessage !== undefined
        ? "ephemeralMessage"
        : current.documentWithCaptionMessage !== undefined
          ? "documentWithCaptionMessage"
          : undefined;
    if (!wrapper) break;
    const inner = rec(rec(current[wrapper]).message);
    if (Object.keys(inner).length === 0) break;
    current = inner;
  }
  if (
    current.viewOnceMessage !== undefined ||
    current.viewOnceMessageV2 !== undefined ||
    current.viewOnceMessageV2Extension !== undefined
  ) {
    return null;
  }
  const field = MEDIA_FIELDS.find(([name]) => current[name] !== undefined)?.[0];
  if (!field) return null;
  const { contextInfo: _context, ...file } = withMediaAddress(rec(current[field]));
  return file.viewOnce === true ? null : { [field]: file };
}

/** WhatsApp's media server, where a file's `directPath` lives. */
const MEDIA_HOST = "https://mmg.whatsapp.net";

/**
 * A file's address as the gateway can fetch it. Some stickers arrive with `URL: "https://a.whatsapp.net"`, a host
 * with no path that doesn't resolve; the gateway fetches `URL` when there is one, so such a file never downloads
 * (and a sticker never goes out again). Its `directPath` on WhatsApp's media server is the real address.
 */
function withMediaAddress(part: Record<string, unknown>): Record<string, unknown> {
  const path = str(part.directPath);
  if (!path.startsWith("/")) return part;
  const url = str(part.URL ?? part.url);
  let usable = false;
  try {
    usable = url !== "" && new URL(url).pathname.length > 1;
  } catch {}
  if (usable) return part;
  const { url: _lower, ...rest } = part;
  return { ...rest, URL: `${MEDIA_HOST}${path}` };
}

/**
 * What the file in a message (`WhatsAppMessage.raw`) is, as WhatsApp itself describes it: its type, name and length.
 * The gateway may convert what it was given (a recording becomes Ogg Opus, the voice message format), so this,
 * not what was handed to it, says what the file is now. Null: it carries no file.
 */
export function whatsappMediaOf(raw: unknown): WhatsAppMessage["media"] {
  return contentOf(rec(raw)).media;
}

/**
 * A voice message's loudness as WhatsApp draws it: the `waveform` its apps send with the recording, one byte per bar
 * (64 of them), each 0 to 100. Null: no voice message, or one sent without it.
 */
export function whatsappWaveOf(raw: unknown): number[] | null {
  const part = rec(unwrap(rec(raw)).audioMessage);
  const coded = str(part.waveform);
  if (!coded) return null;
  const bytes = Buffer.from(coded, "base64");
  if (bytes.length < 8 || bytes.length > 256) return null;
  return [...bytes].map((b) => Math.min(100, b));
}

/**
 * An ad's identifiers out of what carries them: WhatsApp's `externalAdReply` (`sourceID`, or `sourceId` from a proxy) or
 * the Cloud API's `referral` (`source_id`). Any sender can write these fields, so only what looks like an identifier is
 * kept, never words; a number too large to be exact is left out, since a wrong id is worse than none. Null: neither a
 * click nor a source is named, as in a plain link's preview.
 */
export function whatsappAdOrigin(told: unknown): WhatsAppAdOrigin | null {
  const part = rec(told);
  const id = (max: number, ...names: string[]) => {
    for (const name of names) {
      const value = part[name];
      const text = Number.isSafeInteger(value) ? String(value) : str(value).trim();
      if (text.length <= max && /^[\w.:=+/-]+$/.test(text)) return text;
    }
    return null;
  };
  const origin = {
    sourceType: id(32, "sourceType", "source_type")?.toLowerCase() ?? null,
    sourceId: id(128, "sourceID", "sourceId", "source_id"),
    ctwaClid: id(1024, "ctwaClid", "ctwa_clid"),
    campaignId: id(128, "campaignID", "campaignId", "campaign_id"),
  };
  return origin.sourceId || origin.ctwaClid ? origin : null;
}

/** The ad a message was written from, wherever its kind keeps its `contextInfo`. */
function adOriginIn(message: Record<string, unknown>): Pick<WhatsAppMessage, "adOrigin"> {
  for (const part of Object.values(unwrap(message))) {
    const adOrigin = whatsappAdOrigin(rec(rec(part).contextInfo).externalAdReply);
    if (adOrigin) return { adOrigin };
  }
  return {};
}

/** What kind of message it is, its words and the id of the one it answers. */
function contentOf(
  message: Record<string, unknown>,
): Pick<WhatsAppMessage, "kind" | "text" | "replyTo" | "media" | "mentions" | "poll" | "pollVote"> {
  const body = unwrap(message);
  const reply = (part: unknown) => str(rec(rec(part).contextInfo).stanzaID) || null;
  // The people an @ names, as WhatsApp lists them beside the words (`contextInfo.mentionedJID`).
  const mentioned = (part: unknown) => {
    const list = rec(rec(part).contextInfo).mentionedJID;
    const jids = (Array.isArray(list) ? list : []).map((jid) => bareJid(str(jid))).filter(Boolean);
    return jids.length > 0 ? { mentions: jids } : {};
  };

  if (typeof body.conversation === "string" && body.conversation) {
    return { kind: "text", text: body.conversation, replyTo: null, media: null };
  }
  if (body.extendedTextMessage !== undefined) {
    const part = rec(body.extendedTextMessage);
    return { kind: "text", text: str(part.text), replyTo: reply(part), media: null, ...mentioned(part) };
  }
  for (const [field, kind] of MEDIA_FIELDS) {
    if (body[field] === undefined) continue;
    const part = rec(body[field]);
    return {
      kind,
      text: str(part.caption),
      replyTo: reply(part),
      ...mentioned(part),
      media: {
        mimeType: str(part.mimetype) || "application/octet-stream",
        fileName: str(part.fileName) || null,
        seconds: num(part.seconds),
      },
    };
  }
  if (body.reactionMessage !== undefined) {
    const part = rec(body.reactionMessage);
    return { kind: "reaction", text: str(part.text), replyTo: str(rec(part.key).ID) || null, media: null };
  }
  if (body.locationMessage !== undefined || body.liveLocationMessage !== undefined) {
    const part = rec(body.locationMessage ?? body.liveLocationMessage);
    const where = [num(part.degreesLatitude), num(part.degreesLongitude)].filter((n) => n !== null).join(", ");
    return { kind: "location", text: str(part.name) || where, replyTo: reply(part), media: null };
  }
  if (body.contactMessage !== undefined || body.contactsArrayMessage !== undefined) {
    const part = rec(body.contactMessage ?? body.contactsArrayMessage);
    return { kind: "contact", text: str(part.displayName), replyTo: reply(part), media: null };
  }
  const poll = body.pollCreationMessage ?? body.pollCreationMessageV2 ?? body.pollCreationMessageV3;
  if (poll !== undefined) {
    const part = rec(poll);
    const options = (Array.isArray(part.options) ? part.options : [])
      .map((o) => str(rec(o).optionName ?? rec(o).name) || str(o))
      .filter(Boolean)
      .slice(0, WHATSAPP_POLL_OPTIONS_MAX);
    return {
      kind: "poll",
      text: str(part.name),
      replyTo: null,
      media: null,
      poll: { options, selectableCount: num(part.selectableOptionsCount ?? part.selectableCount) },
    };
  }
  if (body.pollUpdateMessage !== undefined) {
    // A vote: the poll it answers by its key; the choices only when the gateway decrypted them (`vote`).
    const part = rec(body.pollUpdateMessage);
    const key = rec(part.pollCreationMessageKey);
    const pollId = str(key.ID ?? key.id);
    const vote = rec(part.vote);
    const picked = Array.isArray(vote.selectedOptions) ? vote.selectedOptions : (part.selectedOptions ?? []);
    const selected = (Array.isArray(picked) ? picked : []).map((o) => str(rec(o).name) || str(o)).filter(Boolean);
    return pollId
      ? { kind: "poll_vote", text: "", replyTo: pollId, media: null, pollVote: { pollId, selected } }
      : { kind: "other", text: "", replyTo: null, media: null };
  }
  return { kind: "other", text: "", replyTo: null, media: null };
}

/** One message of the gateway's, from its `Info` (who, where, when) and `Message` (what). Null: not a message. */
function message(data: Record<string, unknown>): WhatsAppMessage | null {
  const info = rec(data.Info);
  const id = str(info.ID);
  const told = bareJid(str(info.Chat));
  if (!id || !told) return null;
  const fromMe = info.IsFromMe === true;
  // One person, two addresses: the event names the other one beside the chat's (`RecipientAlt` on what this number
  // sent, `SenderAlt` on what it received).
  const other = bareJid(str(fromMe ? info.RecipientAlt : info.SenderAlt));
  const hidden = told.endsWith("@lid") ? told : other.endsWith("@lid") ? other : null;
  const chat = told.endsWith("@lid") && other.endsWith("@s.whatsapp.net") ? other : told;
  const body = rec(data.Message);
  const parsed = contentOf(body);
  // Edits, deletions and key exchanges ride on messages too: nothing a person reads.
  if (parsed.kind === "other" && body.protocolMessage !== undefined) return null;
  const group = isGroupJid(chat);
  return {
    id,
    chat,
    chatLid: group ? null : hidden,
    // In a one-to-one chat the other side is the chat itself, under whichever address it wrote from.
    sender: group || fromMe ? bareJid(str(info.Sender)) || chat : chat,
    senderName: str(info.PushName),
    fromMe,
    group,
    groupName: group ? str(rec(data.groupData).Name) : "",
    at: date(info.Timestamp),
    ...parsed,
    ...adOriginIn(body),
    // The file itself is fetched later from what WhatsApp sent, never from the event: the gateway's inline copy
    // (`base64`) would make an event as large as the file.
    raw: parsed.media ? withoutInline(body) : null,
  };
}

function withoutInline(body: Record<string, unknown>) {
  const { base64: _base64, mediaUrl: _mediaUrl, ...rest } = body;
  return rest;
}

/** WhatsApp's own mark of how far a sent message got (`WebMessageInfo.status`): 3 delivered, 4 read, 5 played. */
function historyStatus(fromMe: boolean, status: unknown): WhatsAppHistoryChat["messages"][number]["status"] {
  if (!fromMe) return "received";
  const n = num(status) ?? 0;
  return n >= 4 ? "read" : n === 3 ? "delivered" : "sent";
}

/**
 * A piece of history (`events.HistorySync`): `Data.conversations`, each with its messages as WhatsApp keeps them
 * (`WebMessageInfo`: `key`, `message`, `messageTimestamp` in seconds), and `Data.pushnames`, people's own names.
 * A conversation WhatsApp addresses by a hidden id (`@lid`) is filed under the person's number when it names one.
 * Status updates, channels, reactions and the lines WhatsApp writes itself ("you were added") are left out.
 */
function history(data: Record<string, unknown>): Pick<Extract<WhatsAppEvent, { kind: "history" }>, "chats" | "names"> {
  const body = rec(data.Data);
  const chats: WhatsAppHistoryChat[] = [];
  for (const entry of Array.isArray(body.conversations) ? body.conversations : []) {
    const conversation = rec(entry);
    const id = bareJid(str(conversation.ID));
    const jid = id.endsWith("@lid") && str(conversation.pnJID) ? bareJid(str(conversation.pnJID)) : id;
    const lid = id.endsWith("@lid") ? id : bareJid(str(conversation.lidJID)) || null;
    if (!jid || jid.endsWith("@broadcast") || jid.endsWith("@newsletter")) continue;
    const group = isGroupJid(jid);
    const messages: WhatsAppHistoryChat["messages"] = [];
    for (const item of Array.isArray(conversation.messages) ? conversation.messages : []) {
      const info = rec(rec(item).message);
      const key = rec(info.key);
      const waId = str(key.ID);
      const seconds = num(info.messageTimestamp) ?? Number(info.messageTimestamp);
      if (!waId || !Number.isFinite(seconds) || seconds <= 0) continue;
      const content = rec(info.message);
      const parsed = contentOf(content);
      if (parsed.kind === "reaction" || parsed.kind === "poll_vote" || (parsed.kind === "other" && !parsed.text)) {
        continue;
      }
      const fromMe = key.fromMe === true;
      messages.push({
        id: waId,
        chat: jid,
        sender: fromMe ? "" : bareJid(str(info.participant) || str(key.participant)) || jid,
        senderName: fromMe ? "" : str(info.pushName),
        fromMe,
        group,
        groupName: "",
        at: new Date(seconds * 1000),
        ...parsed,
        ...adOriginIn(content),
        raw: parsed.media ? withoutInline(content) : null,
        status: historyStatus(fromMe, info.status),
      });
    }
    chats.push({ jid, lid, name: str(conversation.name) || str(conversation.displayName), messages });
  }
  const names = (Array.isArray(body.pushnames) ? body.pushnames : [])
    .map((entry) => ({ jid: bareJid(str(rec(entry).ID)), name: str(rec(entry).pushname) }))
    .filter((entry) => entry.jid && entry.name && entry.name !== "-");
  return { chats, names };
}

/**
 * One event as Evolution Go posts it: `{ event, data, instanceId, instanceToken, instanceName }`. Null for the
 * ones we keep nothing of (presence, calls, labels, history). The caller checks the instance is one of ours.
 */
export function parseEvolutionEvent(payload: unknown): WhatsAppEvent | null {
  const root = rec(payload);
  const instanceId = str(root.instanceId);
  const data = rec(root.data);
  if (!instanceId) return null;
  switch (str(root.event)) {
    case "QRCode": {
      const image = str(data.qrcode);
      return image ? { kind: "qr", instanceId, image, code: str(data.code) } : null;
    }
    case "QRTimeout":
      return { kind: "disconnected", instanceId, reason: "qr_timeout" };
    case "Connected":
    case "PairSuccess": {
      const jid = bareJid(str(data.jid));
      return jid ? { kind: "connected", instanceId, jid, name: str(data.pushName) } : null;
    }
    case "LoggedOut":
      return { kind: "disconnected", instanceId, reason: "logged_out" };
    case "Disconnected":
      return { kind: "disconnected", instanceId, reason: "dropped" };
    case "Message": {
      // A deletion or an edit rides on a message of its own (`protocolMessage`): 0 takes a message back for
      // everyone, 14 carries its new words. Both name the message they change by its id.
      const protocol = rec(unwrap(rec(data.Message)).protocolMessage);
      const target = str(rec(protocol.key).ID);
      if (target && protocol.type === 0) return { kind: "revoked", instanceId, id: target };
      if (target && protocol.type === 14) {
        return { kind: "edited", instanceId, id: target, text: contentOf(rec(protocol.editedMessage)).text };
      }
      const parsed = message(data);
      return parsed ? { kind: "message", instanceId, message: parsed } : null;
    }
    // What this number sent through the gateway: ours, whatever its `Info` says.
    case "SendMessage": {
      const parsed = message(data);
      return parsed ? { kind: "message", instanceId, message: { ...parsed, fromMe: true } } : null;
    }
    case "HistorySync":
      return { kind: "history", instanceId, ...history(data) };
    case "Receipt": {
      const state = str(root.state);
      const ids = Array.isArray(data.MessageIDs) ? data.MessageIDs.filter((id) => typeof id === "string") : [];
      const chat = bareJid(str(data.Chat));
      if (chat && state === "ReadSelf") return { kind: "read_self", instanceId, chat };
      if (!chat || ids.length === 0 || (state !== "Read" && state !== "Delivered")) return null;
      return { kind: "receipt", instanceId, chat, ids, state: state === "Read" ? "read" : "delivered" };
    }
    default:
      return null;
  }
}

/** What a fake gateway was asked to do, in order (tests). */
export type FakeWhatsAppCall =
  | { op: "create"; name: string; token: string }
  | { op: "connect"; token: string; webhookUrl: string }
  | { op: "logout"; token: string }
  | { op: "delete"; instanceId: string }
  | {
      op: "send";
      token: string;
      to: WhatsAppJid;
      text: string;
      /** The id of the message it answers, and all of what was quoted of it. */
      replyTo: string | null;
      quote?: WhatsAppQuote;
      /** Who it named with an @, when any. */
      mentions?: WhatsAppJid[];
    }
  | {
      op: "file";
      token: string;
      to: WhatsAppJid;
      kind: WhatsAppFileKind;
      fileName: string;
      caption: string;
      size: number;
      gif?: boolean;
      voice?: boolean;
      /** The type the file went with. */
      mimeType?: string;
      /** The file's first bytes, to tell what was really sent (a test reads an MP4's `ftyp`). */
      head?: Uint8Array;
      replyTo?: string | null;
      quote?: WhatsAppQuote;
      mentions?: WhatsAppJid[];
    }
  | { op: "sticker"; token: string; to: WhatsAppJid; url: string }
  | { op: "read"; token: string; chat: WhatsAppJid; ids: string[] }
  | { op: "typing"; token: string; chat: WhatsAppJid; typing: boolean; recording?: boolean; messageId?: string }
  | { op: "react"; token: string; chat: WhatsAppJid; id: string; fromMe: boolean; emoji: string }
  | { op: "revoke"; token: string; chat: WhatsAppJid; id: string }
  | { op: "download"; token: string; message: Record<string, unknown> }
  | { op: "history"; token: string; chat: WhatsAppJid; before: string; count: number }
  | { op: "photo"; token: string; jid: WhatsAppJid }
  | { op: "groups"; token: string }
  | { op: "group"; token: string; jid: WhatsAppJid }
  | { op: "poll"; token: string; to: WhatsAppJid; name: string; options: string[]; selectableCount: number };

/** A gateway that only remembers what it was asked (tests): no network, no WhatsApp. */
export function createFakeWhatsAppGateway(): WhatsAppGateway & {
  calls: FakeWhatsAppCall[];
  failNext: string | null;
  /** What `profilePhoto` answers for each address; one not here has none. */
  photos: Map<WhatsAppJid, string>;
  /** What `downloadMedia` answers with, when set; otherwise four bytes of the message's own type. */
  download: { mimeType: string; bytes: Uint8Array } | null;
  /** What `status` answers: whether the phone still holds the session. */
  loggedIn: boolean;
  /** The groups the number is in, by address: what `listGroups` and `groupInfo` answer. */
  groups: Map<WhatsAppJid, WhatsAppGroupInfo>;
  /** The latest call of one kind. */
  last<Op extends FakeWhatsAppCall["op"]>(op: Op): Extract<FakeWhatsAppCall, { op: Op }> | undefined;
} {
  let instances = 0;
  let sent = 0;
  const fake = {
    name: "fake",
    calls: [] as FakeWhatsAppCall[],
    /** The next call throws this, once. */
    failNext: null as string | null,
    photos: new Map<WhatsAppJid, string>(),
    /** What `downloadMedia` answers with, when set: a test's own file. */
    download: null as { mimeType: string; bytes: Uint8Array } | null,
    loggedIn: true,
    groups: new Map<WhatsAppJid, WhatsAppGroupInfo>(),
  };
  const guard = () => {
    if (!fake.failNext) return;
    const message = fake.failNext;
    fake.failNext = null;
    throw new WhatsAppGatewayError(500, message);
  };
  return Object.assign(fake, {
    last<Op extends FakeWhatsAppCall["op"]>(op: Op) {
      return [...fake.calls].reverse().find((call) => call.op === op) as
        | Extract<FakeWhatsAppCall, { op: Op }>
        | undefined;
    },
    async createInstance({ name, token }: { name: string; token: string }) {
      guard();
      fake.calls.push({ op: "create", name, token });
      return { instanceId: `instance-${++instances}` };
    },
    async connect(token: string, { webhookUrl }: { webhookUrl: string }) {
      guard();
      fake.calls.push({ op: "connect", token, webhookUrl });
    },
    async status() {
      guard();
      return { connected: fake.loggedIn, loggedIn: fake.loggedIn };
    },
    async logout(token: string) {
      guard();
      fake.calls.push({ op: "logout", token });
    },
    async deleteInstance(instanceId: string) {
      guard();
      fake.calls.push({ op: "delete", instanceId });
    },
    async sendText(
      token: string,
      input: { to: WhatsAppJid; text: string; replyTo?: WhatsAppQuote | null; mentions?: WhatsAppJid[] },
    ) {
      guard();
      fake.calls.push({
        op: "send",
        token,
        to: input.to,
        text: input.text,
        replyTo: input.replyTo?.id ?? null,
        ...(input.replyTo ? { quote: input.replyTo } : {}),
        ...(input.mentions?.length ? { mentions: [...input.mentions] } : {}),
      });
      return { id: `SENT${++sent}`, at: new Date() };
    },
    async sendFile(
      token: string,
      input: {
        to: WhatsAppJid;
        kind: WhatsAppFileKind;
        bytes: Uint8Array | Blob;
        mimeType: string;
        fileName: string;
        caption?: string;
        replyTo?: WhatsAppQuote | null;
        gif?: boolean;
        voice?: boolean;
        mentions?: WhatsAppJid[];
      },
    ) {
      guard();
      const blob = input.bytes instanceof Blob ? input.bytes : null;
      const head = blob
        ? new Uint8Array(await blob.slice(0, 64).arrayBuffer())
        : (input.bytes as Uint8Array).subarray(0, 64);
      fake.calls.push({
        op: "file",
        token,
        to: input.to,
        kind: input.kind,
        fileName: input.fileName,
        caption: input.caption ?? "",
        size: blob ? blob.size : (input.bytes as Uint8Array).byteLength,
        mimeType: input.mimeType,
        head,
        replyTo: input.replyTo?.id ?? null,
        ...(input.replyTo ? { quote: input.replyTo } : {}),
        ...(input.gif ? { gif: true } : {}),
        ...(input.voice ? { voice: true } : {}),
        ...(input.mentions?.length ? { mentions: [...input.mentions] } : {}),
      });
      return {
        id: `SENT${++sent}`,
        at: new Date(),
        // As Evolution Go does: a recording goes out as a voice message in Ogg Opus, whatever it was handed.
        message:
          input.kind === "audio"
            ? {
                audioMessage: {
                  mimetype: "audio/ogg; codecs=opus",
                  PTT: true,
                  seconds: 3,
                  waveform: Buffer.from([0, 10, 20, 30, 40, 50, 60, 100]).toString("base64"),
                },
              }
            : { [`${input.kind}Message`]: { mimetype: input.mimeType, fileName: input.fileName } },
      };
    },
    async sendSticker(token: string, input: { to: WhatsAppJid; url: string }) {
      guard();
      fake.calls.push({ op: "sticker", token, to: input.to, url: input.url });
      return { id: `SENT${++sent}`, at: new Date(), message: { stickerMessage: { mimetype: "image/webp" } } };
    },
    async markRead(token: string, { chat, ids }: { chat: WhatsAppJid; ids: string[] }) {
      guard();
      fake.calls.push({ op: "read", token, chat, ids });
    },
    async setTyping(
      token: string,
      {
        chat,
        typing,
        recording,
        messageId,
      }: { chat: WhatsAppJid; typing: boolean; recording?: boolean; messageId?: string },
    ) {
      guard();
      fake.calls.push({
        op: "typing",
        token,
        chat,
        typing,
        ...(recording ? { recording: true } : {}),
        ...(messageId ? { messageId } : {}),
      });
    },
    async react(
      token: string,
      input: { chat: WhatsAppJid; id: string; fromMe: boolean; emoji: string; participant?: string | null },
    ) {
      guard();
      fake.calls.push({ op: "react", token, chat: input.chat, id: input.id, fromMe: input.fromMe, emoji: input.emoji });
    },
    async revoke(token: string, { chat, id }: { chat: WhatsAppJid; id: string }) {
      guard();
      fake.calls.push({ op: "revoke", token, chat, id });
    },
    async requestHistory(
      token: string,
      input: { chat: WhatsAppJid; before: { id: string; fromMe: boolean; at: Date }; count: number },
    ) {
      guard();
      fake.calls.push({ op: "history", token, chat: input.chat, before: input.before.id, count: input.count });
    },
    async downloadMedia(token: string, { message }: { message: Record<string, unknown> }) {
      guard();
      fake.calls.push({ op: "download", token, message });
      if (fake.download) return fake.download;
      const part = Object.values(message)[0] as { mimetype?: string } | undefined;
      return { mimeType: part?.mimetype ?? "application/octet-stream", bytes: new TextEncoder().encode("file") };
    },
    async profilePhoto(token: string, { jid }: { jid: WhatsAppJid }) {
      guard();
      fake.calls.push({ op: "photo", token, jid });
      return fake.photos.get(jid) ?? null;
    },
    async listGroups(token: string) {
      guard();
      fake.calls.push({ op: "groups", token });
      return [...fake.groups.values()];
    },
    async groupInfo(token: string, groupJid: WhatsAppJid) {
      guard();
      fake.calls.push({ op: "group", token, jid: groupJid });
      return fake.groups.get(groupJid) ?? null;
    },
    async sendPoll(
      token: string,
      input: { to: WhatsAppJid; name: string; options: string[]; selectableCount?: number },
    ) {
      guard();
      fake.calls.push({
        op: "poll",
        token,
        to: input.to,
        name: input.name,
        options: [...input.options],
        selectableCount: input.selectableCount ?? 1,
      });
      return { id: `SENT${++sent}`, at: new Date() };
    },
  });
}
