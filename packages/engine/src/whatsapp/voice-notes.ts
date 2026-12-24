import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bareJid, VOICE_OUT_MAX_CHARS, type VoiceOutOption, type WhatsAppMessage } from "@dougbot/adapters";
import { and, desc, eq, schema } from "@dougbot/db";
import { isFeminineName } from "@dougbot/i18n/names";
import {
  accountToken,
  gatewayForAccount,
  inReplyTurn,
  inSendTurn,
  type WhatsAppAccountRow,
  type WhatsAppDeps,
  whatsappFiles,
  whatsappMedia,
} from "./accounts";
import { storeWhatsAppMessage } from "./inbound";
import { completeAudioRaw, probeAudioFacts } from "./media";
import { humanSendGap } from "./send-queue";
import { mayUseVoice, voicesFor } from "./voices";

/**
 * The number's agent speaking (docs/adr/doug-0004-whatsapp-bridge.md, addendum 2026-11-15): a voice note in its voice,
 * as WhatsApp's own apps send one. When is code: a voice message gets one back, and the agent may choose one now and
 * then on its own, never two in its last few answers. What it says is never something to copy or click (a link, a
 * long number, a list) and never long: that is written.
 */

/** The longest answer spoken: past it, it is written. */
export const WHATSAPP_VOICE_MAX_CHARS = 600;
/** The agent's own choice of a voice note waits this many of its messages since its last one. */
const SPOKEN_EVERY = 4;

/** Words that are better read than heard: a link, an e-mail, a long number, a list, code. */
export function writtenOnly(text: string) {
  return (
    /https?:\/\/|www\.|\S+@\S+\.\S+/i.test(text) ||
    /\d[\d .\-/]{7,}\d/.test(text) ||
    /^\s*([-*•]|\d+[.)])\s/m.test(text) ||
    /`/.test(text)
  );
}

/**
 * Whether this answer goes as a voice note: the number lets its agent speak and a voice is there, the answer is short
 * and sayable, and either the person's latest message was a voice message or the agent asked for one (`wanted`) and
 * none of its last few messages here was one.
 */
export async function speaksNow(
  deps: Pick<WhatsAppDeps, "db" | "voiceOut">,
  account: Pick<WhatsAppAccountRow, "agentVoiceNotes" | "orgId">,
  chatId: string,
  input: { text: string; wanted: boolean },
) {
  if (!deps.voiceOut || !account.agentVoiceNotes) return false;
  const text = input.text.trim();
  if (!text || text.length > WHATSAPP_VOICE_MAX_CHARS || writtenOnly(text)) return false;
  // A voice paid by the workspace's Doug Wallet speaks only while it can pay (docs/adr/doug-0135-doug-wallet.md §8.6).
  if (deps.voiceOut.availableFor && !(await deps.voiceOut.availableFor(account.orgId))) return false;
  const messages = schema.whatsappMessages;
  const recent = await deps.db
    .select({ fromMe: messages.fromMe, kind: messages.kind, agent: messages.sentByAgentId })
    .from(messages)
    .where(eq(messages.chatId, chatId))
    .orderBy(desc(messages.at), desc(messages.createdAt))
    .limit(20);
  const theirs = recent.find((m) => !m.fromMe);
  if (theirs?.kind === "audio") return true;
  if (!input.wanted) return false;
  const mine = recent.filter((m) => m.fromMe && m.agent).slice(0, SPOKEN_EVERY);
  return !mine.some((m) => m.kind === "audio");
}

/** What a voice says of a text: no marks, no emoji codes, one line. */
export function sayable(text: string) {
  return text
    .replace(/\*\*?|__?|~~|#{1,6}\s/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, VOICE_OUT_MAX_CHARS);
}

/** Who speaks, as the voice nobody picked goes by: the agent of that id, else a man's. */
async function genderOf(deps: Pick<WhatsAppDeps, "db">, agentId: string | null) {
  if (!agentId) return "male" as const;
  const [agent] = await deps.db
    .select({ name: schema.agents.name })
    .from(schema.agents)
    .where(eq(schema.agents.id, agentId));
  return agent && isFeminineName(agent.name) ? ("female" as const) : ("male" as const);
}

/**
 * The voices a person picks a number's from by talking (`whatsapp_number_rules`): the recommended ones and the
 * account's own, as the app's list opens; `now` is the one it speaks in, null for the default of `agentId`'s name.
 */
export async function numberVoices(
  deps: Pick<WhatsAppDeps, "db" | "voiceOut">,
  account: Pick<WhatsAppAccountRow, "agentVoice" | "agentId" | "orgId">,
) {
  const voiceOut = deps.voiceOut;
  if (!voiceOut || (voiceOut.availableFor && !(await voiceOut.availableFor(account.orgId)))) return null;
  const all = await voicesFor(deps, account.orgId).catch(() => [] as VoiceOutOption[]);
  const picked = account.agentVoice;
  const kept = picked && (await mayUseVoice(deps, account.orgId, picked)) ? picked : null;
  const id = kept ?? (await voiceOut.defaultVoice(await genderOf(deps, account.agentId)));
  return { all, offered: all.filter((v) => v.group !== "other"), now: all.find((v) => v.id === id) ?? null };
}

const plain = (text: string) =>
  text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();

/**
 * The voice a person named: by its id or name, or only a man's or a woman's ("male", "female"), which is the first
 * offered of that gender that isn't the one speaking now. Undefined when none is.
 */
export function voiceNamed(
  voices: NonNullable<Awaited<ReturnType<typeof numberVoices>>>,
  named: string,
): VoiceOutOption | undefined {
  const asked = plain(named);
  if (asked === "male" || asked === "female") {
    return voices.offered.find((v) => v.gender === asked && v.id !== voices.now?.id);
  }
  return (
    voices.all.find((v) => v.id === named.trim()) ??
    voices.offered.find((v) => plain(v.name) === asked) ??
    voices.all.find((v) => plain(v.name) === asked) ??
    voices.offered.find((v) => plain(v.name).startsWith(asked)) ??
    voices.all.find((v) => plain(v.name).startsWith(asked))
  );
}

/**
 * Sends `text` as a voice note in the number's voice (with none picked, a natural one that goes with the speaking
 * agent's name), stored as the agent's message with the words as its body (the
 * app shows them under the recording, the agent reads them as "[audio] …"), or as a person's (`userId`). Throws when the voice or the gateway
 * fails: the caller writes instead.
 */
export async function sendVoiceNote(
  deps: WhatsAppDeps,
  account: WhatsAppAccountRow,
  chat: Pick<typeof schema.whatsappChats.$inferSelect, "id" | "jid" | "personAt"> &
    Partial<Pick<typeof schema.whatsappChats.$inferSelect, "group" | "name">>,
  by: string | { userId: string; beforeSend?: () => Promise<void> },
  text: string,
  voice: string | null = account.agentVoice,
) {
  const voiceOut = deps.voiceOut;
  if (!voiceOut) throw new Error("no voice on this server");
  const words = sayable(text);
  // A voice that isn't this workspace's to use (the server's owner left it) gives way to the usual one.
  const picked = voice && (await mayUseVoice(deps, account.orgId, voice)) ? voice : null;
  const speaker =
    picked ?? (await voiceOut.defaultVoice(await genderOf(deps, typeof by === "string" ? by : account.agentId)));
  const audio = await voiceOut.speak({ voice: speaker, text: words, orgId: account.orgId });
  let sendBytes = audio.bytes;
  let sendMime = audio.mimeType;
  let sendName = "audio.mp3";
  let isOgg = false;
  let seconds: number | null = null;
  let waveform: number[] | null = null;
  const tools = account.provider === "meta" ? whatsappMedia(deps) : null;
  if (tools) {
    const dir = await mkdtemp(join(tmpdir(), "wa-tts-"));
    try {
      const src = join(dir, "in.mp3");
      const out = join(dir, "out.ogg");
      await writeFile(src, audio.bytes);
      if (await tools.oggVoice(src, out)) {
        sendBytes = new Uint8Array(await Bun.file(out).arrayBuffer());
        sendMime = "audio/ogg";
        sendName = "audio.ogg";
        isOgg = true;
      }
      ({ seconds, waveform } = await probeAudioFacts(tools, isOgg ? out : src));
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  const gateway = gatewayForAccount(deps, account);
  const token = await accountToken(deps, account);
  const send = async () => {
    if (typeof by !== "string" && by.beforeSend) await by.beforeSend();
    return gateway.sendFile(token, {
      to: chat.jid,
      kind: "audio",
      bytes: sendBytes,
      mimeType: sendMime,
      fileName: sendName,
      voice: true,
    });
  };
  const sent =
    typeof by === "string"
      ? await inReplyTurn(deps.db, account, chat, send, deps.sendQueue)
      : await inSendTurn(account, chat.jid, send, humanSendGap, deps.sendQueue);
  if (!sent) throw new Error("Conversation ignored");
  const audioOut = await completeAudioRaw(sent.message, null, null, { seconds, waveform });
  const agentId = typeof by === "string" ? by : null;
  const userId = typeof by === "string" ? null : by.userId;
  const message: WhatsAppMessage = {
    id: sent.id,
    chat: bareJid(chat.jid),
    sender: account.jid ?? "",
    senderName: account.pushName,
    fromMe: true,
    group: chat.group ?? false,
    groupName: chat.group ? (chat.name ?? "") : "",
    at: sent.at,
    kind: "audio",
    text: words,
    replyTo: null,
    media: {
      mimeType: account.provider !== "meta" || isOgg ? "audio/ogg; codecs=opus" : sendMime,
      fileName: null,
      seconds: audioOut.seconds,
    },
    raw: audioOut.raw,
  };
  const stored = await storeWhatsAppMessage(deps.db, account, message, { agentId, userId }, { chatId: chat.id });
  let messageId = stored.messageId;
  if (!stored.fresh) {
    // The gateway's own event came first: it reads as a person on the phone, with no words and no agent.
    const [updated] = await deps.db
      .update(schema.whatsappMessages)
      .set({ sentByAgentId: agentId, sentByUserId: userId, body: words })
      .where(and(eq(schema.whatsappMessages.accountId, account.id), eq(schema.whatsappMessages.waId, sent.id)))
      .returning({ id: schema.whatsappMessages.id });
    messageId ??= updated?.id ?? null;
    if (agentId) {
      await deps.db
        .update(schema.whatsappChats)
        .set({ personAt: chat.personAt })
        .where(eq(schema.whatsappChats.id, chat.id));
    }
  }
  if (messageId && account.provider === "meta") {
    await whatsappFiles(deps)
      .put(messageId, sendBytes)
      .catch(() => undefined);
  }
  return sent;
}
