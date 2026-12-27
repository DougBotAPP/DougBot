import type { WhatsAppMessageMention } from "@dougbot/client";
import { linkParts } from "@dougbot/client/lib/text-links";
import { showPhone } from "./words";

/** One group participant available for @mention autocomplete and bubble display resolution. */
export interface WhatsAppParticipantCandidate {
  jid: string;
  lid?: string | null;
  phone: string | null;
  name: string;
  isAdmin?: boolean;
}

/** A group participant chosen from the @ list, mapped back to its WhatsApp JID when the message is sent. */
export interface PickedWhatsAppMention {
  /** The readable text placed after "@" in the composer (e.g. "João Silva" or "+55 11 99999-8888"). */
  token: string;
  jid: string;
}

/** A piece of a WhatsApp bubble's text: plain words, a link, or a highlighted @mention. */
export type BubbleSegment =
  | { kind: "text"; text: string }
  | { kind: "link"; text: string; href: string }
  | { kind: "mention"; text: string; isMe: boolean; jid?: string };

/** The user part of a WhatsApp JID (`5511999999999:12@s.whatsapp.net` → `5511999999999`). */
export function jidUserOf(jid: string): string {
  const at = jid.indexOf("@");
  const head = at >= 0 ? jid.slice(0, at) : jid;
  return head.split(":")[0] ?? head;
}

/** Strips the device part from a JID (`5511…:12@s.whatsapp.net` → `5511…@s.whatsapp.net`). */
export function bareWhatsAppJid(jid: string): string {
  const at = jid.indexOf("@");
  if (at < 0) return jid;
  return `${jid.slice(0, at).split(":")[0]}${jid.slice(at)}`;
}

const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Turns a composer draft with picked group mentions (readable `@João Silva`) into the outgoing WhatsApp text
 * (`@5511999999999`) and the `mentions` JID list Evolution Go needs so the recipient's phone highlights the name
 * and notifies them. Also picks up manually typed `@digits` matching any known group participant.
 */
export function compileWhatsAppMentions(
  text: string,
  picked: readonly PickedWhatsAppMention[],
  participants: readonly WhatsAppParticipantCandidate[] = [],
): { text: string; mentions: string[] } {
  const mentions: string[] = [];
  const seen = new Set<string>();
  const addJid = (jid: string) => {
    const clean = bareWhatsAppJid(jid);
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    mentions.push(clean);
  };

  let out = text;
  if (!out.includes("@")) return { text: out, mentions };

  // Longest token first so "@Ana Maria" matches before "@Ana" in a single-pass alternation regex.
  const ordered = picked
    .filter((entry) => entry.token.trim().length > 0 && entry.jid.trim().length > 0 && out.includes(`@${entry.token}`))
    .sort((a, b) => b.token.length - a.token.length);

  const byToken = new Map<string, { user: string; jid: string }>();
  const tokens: string[] = [];
  for (const entry of ordered) {
    if (byToken.has(entry.token)) continue;
    const user = jidUserOf(entry.jid);
    if (!user) continue;
    byToken.set(entry.token, { user, jid: entry.jid });
    tokens.push(escapeRe(entry.token));
  }
  if (tokens.length > 0) {
    const re = new RegExp(`(^|[\\s([{"'“‘])@(${tokens.join("|")})(?=$|[\\s.,!?;:)\\]}"'”’])`, "g");
    out = out.replace(re, (_full, lead: string, token: string) => {
      const hit = byToken.get(token);
      if (!hit) return _full;
      addJid(hit.jid);
      return `${lead}@${hit.user}`;
    });
  }

  if (participants.length > 0) {
    const byUser = new Map<string, string>();
    for (const p of participants) {
      const clean = bareWhatsAppJid(p.jid);
      const u = jidUserOf(clean);
      if (u && !byUser.has(u)) byUser.set(u, clean);
      if (p.phone && !byUser.has(p.phone)) byUser.set(p.phone, clean);
      if (p.lid) {
        const lu = jidUserOf(p.lid);
        if (lu && !byUser.has(lu)) byUser.set(lu, clean);
      }
    }
    const rawDigits = /(?:^|[\s([{"'“‘])@(\d{6,20})(?=$|[\s.,!?;:)\]}"'”’])/g;
    for (const match of out.matchAll(rawDigits)) {
      const digits = match[1];
      if (!digits) continue;
      const found = byUser.get(digits);
      if (found) addJid(found);
    }
  }

  return { text: out, mentions };
}

/**
 * Splits a WhatsApp message's body into plain text, clickable links, and highlighted @mentions.
 * Resolves `@5511999999999` / `@123456789012345` to the person's display name from `message.mentions`
 * (and, as fallback for older messages or hidden IDs, from the group's known participants).
 */
export function bubbleSegments(
  text: string,
  mentions: readonly WhatsAppMessageMention[] | undefined,
  participants: readonly WhatsAppParticipantCandidate[] = [],
  ownPhones: readonly string[] = [],
): BubbleSegment[] {
  const byToken = new Map<string, { label: string; isMe: boolean; jid?: string }>();
  const participantByUser = new Map<string, WhatsAppParticipantCandidate>();
  for (const p of participants) {
    const u = jidUserOf(p.jid);
    if (u && !participantByUser.has(u)) participantByUser.set(u, p);
    if (p.phone && !participantByUser.has(p.phone)) participantByUser.set(p.phone, p);
    if (p.lid) {
      const lu = jidUserOf(p.lid);
      if (lu && !participantByUser.has(lu)) participantByUser.set(lu, p);
    }
  }

  const labelFor = (name: string, phone: string | null, fallbackUser: string) =>
    name.trim() || (phone ? showPhone(phone) : "") || fallbackUser;

  for (const m of mentions ?? []) {
    const jid = bareWhatsAppJid(m.jid);
    const user = jidUserOf(jid);
    const matchedParticipant = participantByUser.get(user) ?? (m.phone ? participantByUser.get(m.phone) : undefined);
    const phone = m.phone ?? matchedParticipant?.phone ?? null;
    const name = m.name || matchedParticipant?.name || "";
    const label = labelFor(name, phone, user);
    const info = { label, isMe: Boolean(m.isMe), jid };
    if (user) byToken.set(user, info);
    if (phone && phone !== user) byToken.set(phone, info);
    if (matchedParticipant?.lid) {
      const lu = jidUserOf(matchedParticipant.lid);
      if (lu && !byToken.has(lu)) byToken.set(lu, info);
    }
  }

  const ownSet = new Set(ownPhones.filter(Boolean));
  for (const [user, p] of participantByUser) {
    if (byToken.has(user)) continue;
    const isMe = Boolean((p.phone && ownSet.has(p.phone)) || ownSet.has(user));
    byToken.set(user, {
      label: labelFor(p.name, p.phone, user),
      isMe,
      jid: bareWhatsAppJid(p.jid),
    });
  }

  const segments: BubbleSegment[] = [];
  const tokenPattern = /(^|[\s([{"'“‘])@(\d{6,20}|[^\s@.,!?;:)\]}"'”’]{3,32})(?=$|[\s.,!?;:)\]}"'”’])/g;

  for (const part of linkParts(text)) {
    if (part.href) {
      segments.push({ kind: "link", text: part.text, href: part.href });
      continue;
    }
    if (byToken.size === 0) {
      if (part.text) segments.push({ kind: "text", text: part.text });
      continue;
    }
    let lastIndex = 0;
    for (const match of part.text.matchAll(tokenPattern)) {
      const lead = match[1] ?? "";
      const token = match[2] ?? "";
      const info = byToken.get(token);
      if (!info) continue;
      const mentionStart = (match.index ?? 0) + lead.length;
      const mentionEnd = mentionStart + 1 + token.length;
      if (mentionStart > lastIndex) {
        segments.push({ kind: "text", text: part.text.slice(lastIndex, mentionStart) });
      }
      segments.push({ kind: "mention", text: `@${info.label}`, isMe: info.isMe, jid: info.jid });
      lastIndex = mentionEnd;
    }
    if (lastIndex < part.text.length) {
      segments.push({ kind: "text", text: part.text.slice(lastIndex) });
    }
  }

  return segments;
}

/** Plain text with any known `@digits` mentions replaced by their readable `@Nome` (for reply quotes and previews). */
export function resolveMentionText(
  text: string,
  mentions: readonly WhatsAppMessageMention[] | undefined,
  participants: readonly WhatsAppParticipantCandidate[] = [],
  ownPhones: readonly string[] = [],
): string {
  if (!text?.includes("@")) return text;
  return bubbleSegments(text, mentions, participants, ownPhones)
    .map((seg) => seg.text)
    .join("");
}
