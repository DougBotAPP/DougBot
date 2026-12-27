import { appPageLink } from "./message-links";
import type { ToolContext } from "./tools/types";

/**
 * Live external video meetings never run in an agent's browser or via agent actions in a person's browser
 * (docs/adr/doug-0126-meeting-bot.md).
 *
 * Opening a call in Chrome risks joining and posting in chat under the person's signed-in account, bypasses the
 * isolated note-taker identity and fail-closed transparency gate, and leaves no server-side audio capture. Agents
 * either send the dedicated note-taker (`meeting_join`) or tell the person to use "Gravar reunião" on the Meetings
 * page — never a browser or script workaround.
 */

/** `data.code` of the refusal (final safety/policy refusal in `continuation.ts`). */
export const MEETING_BROWSER_REFUSED = "browser.meeting_bot_only";

const str = (v: unknown) => (typeof v === "string" ? v : "");

const normalizeHost = (host: string) => host.toLowerCase().replace(/\.$/, "");

/**
 * Whether an address is a live video meeting room/join URL (Google Meet, Microsoft Teams call, or Zoom call).
 * Non-meeting pages of those vendors (Google Calendar, Teams non-call workspace pages, Zoom marketing/docs) stay
 * allowed.
 */
export function isMeetingCallUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || !URL.canParse(trimmed)) return false;
  const url = new URL(trimmed);
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  const host = normalizeHost(url.hostname);
  const path = url.pathname.toLowerCase();

  // Google Meet: every page on meet.google.com (and g.co/meet/* shortcuts) is live meeting surface.
  if (host === "meet.google.com") return true;
  if (host === "g.co" && /^\/meet(\/|$)/.test(path)) return true;

  // Microsoft Teams: live meeting join / light-meetings launch URLs (general Teams chat/channels stay on connectorFirst).
  if (host === "teams.live.com" && /^\/(meet|light-meetings)(\/|$)/.test(path)) return true;
  if (host === "teams.microsoft.com" && /^\/(l\/meetup-join|meet|light-meetings)(\/|$)/.test(path)) return true;

  // Zoom: live meeting join / web client / personal room URLs (marketing, pricing, docs, billing stay allowed).
  if ((host === "zoom.us" || host.endsWith(".zoom.us")) && /^\/(j|wc|s|w|my)(\/|$)/.test(path)) return true;

  return false;
}

const HTTP_URL_RE = /https?:\/\/[^\s<>)"'`]+/gi;
const BARE_MEETING_RE =
  /(?:^|[\s("'`])((?:meet\.google\.com|g\.co\/meet|teams\.live\.com\/(?:meet|light-meetings)|teams\.microsoft\.com\/(?:l\/meetup-join|meet|light-meetings)|(?:[a-z0-9-]+\.)?zoom\.us\/(?:j|wc|s|w|my))(?:\/[^\s<>)"'`]*)?)(?=$|[\s.,;:!?)"'`])/gi;

function trimTrailingPunct(s: string): string {
  let end = s.length;
  while (end > 0) {
    const ch = s.charCodeAt(end - 1);
    // . , ; : ! ?
    if (ch === 46 || ch === 44 || ch === 59 || ch === 58 || ch === 33 || ch === 63) end--;
    else break;
  }
  return end === s.length ? s : s.slice(0, end);
}

/** Extracts any live meeting call URLs mentioned in free text (with scheme or bare host/path). */
export function meetingCallUrlsInText(text: string): string[] {
  if (!text) return [];
  const found: string[] = [];
  for (const m of text.match(HTTP_URL_RE) ?? []) {
    const cleaned = trimTrailingPunct(m);
    if (isMeetingCallUrl(cleaned)) found.push(cleaned);
  }
  for (const m of text.matchAll(BARE_MEETING_RE)) {
    const raw = trimTrailingPunct(m[1] ?? "");
    const candidate = `https://${raw}`;
    if (isMeetingCallUrl(candidate)) found.push(candidate);
  }
  return found;
}

/** Whether free text (e.g. a `web_task` or `person_browser_task` prompt) targets a live meeting call URL. */
export function containsMeetingCallUrl(text: string): boolean {
  if (!text) return false;
  for (const m of text.matchAll(HTTP_URL_RE)) {
    if (isMeetingCallUrl(trimTrailingPunct(m[0]))) return true;
  }
  for (const m of text.matchAll(BARE_MEETING_RE)) {
    if (isMeetingCallUrl(`https://${trimTrailingPunct(m[1] ?? "")}`)) return true;
  }
  return false;
}

/**
 * Addresses or task references in a `person_browser_*` call that target a live meeting room.
 * Checked separately from `browserOpens` so WhatsApp Web in the person's own browser remains untouched.
 */
export function personBrowserMeetingTargets(name: string, input: Record<string, unknown>): string[] {
  if (name === "person_browser_task") {
    const out: string[] = [];
    const url = str(input.url).trim();
    if (url && isMeetingCallUrl(url)) out.push(url);
    out.push(...meetingCallUrlsInText(str(input.task)));
    return out;
  }
  if (name === "person_browser_do" && Array.isArray(input.steps)) {
    const out: string[] = [];
    for (const s of input.steps) {
      if (s && typeof s === "object" && (s as { do?: unknown }).do === "open") {
        const url = str((s as { url?: unknown }).url).trim();
        if (url && isMeetingCallUrl(url)) out.push(url);
      }
    }
    return out;
  }
  if (name === "person_browser_open_sessions" && Array.isArray(input.sessions)) {
    const out: string[] = [];
    for (const s of input.sessions) {
      if (!s || typeof s !== "object") continue;
      const url = str((s as { url?: unknown }).url).trim();
      if (url && isMeetingCallUrl(url)) out.push(url);
      out.push(...meetingCallUrlsInText(str((s as { task?: unknown }).task)));
    }
    return out;
  }
  return [];
}

/**
 * Whether a browser/desktop handoff request (`browser_ask_person`, `desktop_ask_person`, `person_browser_hand_over`)
 * asks a person to join, admit, sign in to, turn on captions for, or record a live meeting in the browser.
 */
export function asksForMeetingInBrowser(instructions: string): boolean {
  if (!instructions) return false;
  if (containsMeetingCallUrl(instructions)) return true;
  const words = instructions.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const isGoogleMeet = /\bgoogle\s+meet\b|\bmeet\.google\.com\b/.test(words);
  const isMeetAction =
    /\b(entr\w*|particip\w*|ingress\w*|join\w*|admit\w*|aceit\w*|grav\w*|record\w*|legendas|captions?|transcri\w*|anot\w*|call|chamada|reuniao|meeting|sala|convidado|guest|login|sign\s*in|logar|conta)\b/.test(
      words,
    );
  if (isGoogleMeet && isMeetAction) return true;
  const isTeamsOrZoom = /\b(microsoft\s+teams|teams|zoom)\b/.test(words);
  const isLiveCallAction =
    /\b(entr\w*\s+na\s+(reuniao|chamada|call|sala)|pedir\s+para\s+participar|join\s+(the\s+)?(?:(?:microsoft\s+)?teams\s+|zoom\s+)?(meeting|call|room)|ask\s+to\s+join|ativar\s+legendas|enable\s+captions|turn\s+on\s+captions|gravar\s+(a\s+)?(reuniao|chamada)|record\s+(the\s+)?(?:(?:microsoft\s+)?teams\s+|zoom\s+)?(meeting|call)|entrar\s+como\s+convidado|join\s+as\s+guest|admit\w*\s+na\s+sala)\b/.test(
      words,
    );
  return isTeamsOrZoom && isLiveCallAction;
}

/** Whether a meeting URL belongs to a platform supported by `meeting_join` (Google Meet or Microsoft Teams). */
function isBotSupportedMeetingUrl(raw?: string): boolean {
  if (!raw || !URL.canParse(raw)) return true;
  const host = normalizeHost(new URL(raw).hostname);
  return host !== "zoom.us" && !host.endsWith(".zoom.us");
}

/**
 * The refusal returned whenever an agent tries to open, act inside, or hand off a live video meeting in a browser.
 */
export function meetingBrowserRefusal(
  ctx: Pick<ToolContext, "orgId">,
  options: { botAvailable?: boolean; url?: string; personBrowser?: boolean } = {},
): string {
  const meetingsLink = appPageLink(ctx.orgId, "/meetings");
  const where = options.personBrowser ? "the person's browser" : "your browser";
  const head = `Nothing was opened or done: live video meetings (Google Meet, Microsoft Teams, Zoom) are never opened, joined, read for captions, or messaged in ${where}. Opening a call in Chrome can join the room or post in the meeting chat under the person's own account, has no server-side audio capture, and bypasses the note-taker's identity and transparency gate.`;
  const canUseBot = options.botAvailable !== false && isBotSupportedMeetingUrl(options.url);
  const way = canUseBot
    ? `Use \`meeting_join\` to send the dedicated note-taker (\`DougBot Notes\`), which enters in an isolated browser with its own identity, audio capture, chat disclosure, Drive transcript, and minutes. If the automatic note-taker already failed or cannot enter this call, do NOT try any browser fallback: tell the person in one short line why it failed and direct them to "Gravar reunião" on the meeting card or on the Meetings page (${meetingsLink}), which records from their own browser without joining the room as a bot.`
    : `Direct the person in one short line to "Gravar reunião" on the meeting card or on the Meetings page (${meetingsLink}), which records from their own browser without needing a bot in the room.`;
  return `${head} ${way} This refusal is final: never work around it with browser tools, the person's browser, desktop clicks, or a script on your computer.`;
}
