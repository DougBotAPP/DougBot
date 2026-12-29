import type { ChatOpenAt, ChatPrefs, ChatStyle, ChatTextSize, ChatTone } from "@dougbot/ui/chat-prefs";
import { isQuietNotice, isSilentAutoWork } from "@dougbot/ui/message-notices";
import type { Message, ThreadInfo } from "../api/types";
import { MEDIA_AFTER_KEY } from "./media";
import { landedAfter } from "./timeline";

export {
  CHAT_OPEN_AT,
  CHAT_STYLES,
  CHAT_TEXT_SIZES,
  CHAT_TONES,
  type ChatOpenAt,
  type ChatPrefs,
  type ChatStyle,
  type ChatTextSize,
  type ChatTone,
  HOME_SECTIONS,
  HOME_WIDGETS,
  type HomeSection,
  type HomeWidget,
} from "@dougbot/ui/chat-prefs";

export const DEFAULT_CHAT_TONE: ChatTone = "light";
/** Owner's decision: smaller words than before the setting existed, which `lg` comes close to. */
export const DEFAULT_TEXT_SIZE: ChatTextSize = "md";
/**
 * Owner's decision: a conversation opens where the person stopped reading. Only an explicit `openAt` is stored, so
 * whoever picked "latest" keeps it.
 */
export const DEFAULT_OPEN_AT: ChatOpenAt = "read";

/** Owner's decision: show messages in full by default, without cutting normal replies behind "Ver mais". */
export const DEFAULT_FULL_MESSAGES = true;

export const textSizeOf = (prefs: ChatPrefs | undefined): ChatTextSize => prefs?.textSize ?? DEFAULT_TEXT_SIZE;
export const openAtOf = (prefs: ChatPrefs | undefined): ChatOpenAt => prefs?.openAt ?? DEFAULT_OPEN_AT;
export const fullMessagesOf = (prefs: ChatPrefs | undefined): boolean => prefs?.fullMessages ?? DEFAULT_FULL_MESSAGES;
export const simpleModeOf = (prefs: ChatPrefs | undefined): boolean => prefs?.simpleMode === true;

/**
 * A conversation's vertical rhythm, the web's (`--msg-part-gap`, `--msg-turn-gap`, `--msg-card-gap`, `--msg-block`) and
 * the phone's: `part` between what stacks inside one group (a message's parts, the next row of the same turn), `turn`
 * between groups, measured from what shows to what shows. `card` is a card under a message, in its row or in one of its
 * own, the same in every look. `block` is a row's plate past its content, and takes no room. Two blocks fit in a part,
 * so two tinted rows of a turn meet and never overlap.
 */
export const CHAT_RHYTHM: Record<ChatStyle, { part: number; turn: number; card: number; block: number }> = {
  left: { part: 8, turn: 20, card: 12, block: 4 },
  comfortable: { part: 8, turn: 20, card: 12, block: 4 },
  bubbles: { part: 8, turn: 16, card: 12, block: 1 },
  compact: { part: 4, turn: 8, card: 12, block: 1 },
};

/**
 * What a conversation shows. Every conversation uses the one unified bubble look across devices: received messages
 * in an elevated glass bubble on the left and mine on the right (ADR doug-0046 addendum 2026-12-04: the owner removed
 * both the layout picker and the bubble tone picker). Stored `channelStyle`, `dmStyle`, `channelTone`, and `dmTone`
 * stay readable on the membership payload for API compatibility and are ignored. `_prefs`, `_dm`, `_personal` are kept
 * for callers.
 */
export function chatLookOf(
  _prefs: ChatPrefs | undefined,
  _dm: boolean,
  _personal = false,
): { style: ChatStyle; tone: ChatTone } {
  return { style: "bubbles", tone: DEFAULT_CHAT_TONE };
}

/** Whether my own rows stand apart on the right. In the others, a row of mine is a row like anyone's. */
export const mineOnRight = (style: ChatStyle) => style === "comfortable" || style === "bubbles";

/**
 * Whether the other side's rows show their face. A DM whose look keeps mine on the right says who spoke by the side:
 * its header already names the one person or agent there, so no face. Channels, threads and the other looks keep it.
 */
export const facesShown = (style: ChatStyle, dm: boolean) => !(dm && mineOnRight(style));

/** Where a conversation opens the first time it is shown with `unread` messages waiting. */
export const opensAtLastRead = (prefs: ChatPrefs | undefined, unread: number) =>
  openAtOf(prefs) === "read" && unread > 0;

type UnreadMessage = Pick<Message, "id" | "author" | "createdAt" | "meta">;

function unreadAfter(lastReadAt: string | null | undefined, meId: string | null) {
  const after = lastReadAt ? Date.parse(lastReadAt) : -Infinity;
  return (m: UnreadMessage) =>
    !(m.author.type === "person" && m.author.id === meId) &&
    m.meta?.[MEDIA_AFTER_KEY] == null &&
    !isQuietNotice(m.meta) &&
    !isSilentAutoWork(m.meta) &&
    landedAfter(m, after);
}

/** First unread in the loaded messages, used when deciding whether to open a thread instead. */
export function firstUnreadId(
  messages: readonly UnreadMessage[],
  lastReadAt: string | null | undefined,
  meId: string | null,
) {
  return messages.find(unreadAfter(lastReadAt, meId))?.id ?? null;
}

/** The divider belongs to a rendered message. Folded rows and drafts cannot claim it. */
export function firstUnreadRow(
  rows: readonly { kind: string; key: string; message?: UnreadMessage }[],
  lastReadAt: string | null | undefined,
  meId: string | null,
) {
  const unread = unreadAfter(lastReadAt, meId);
  for (const row of rows)
    if (row.kind === "message" && row.message && unread(row.message)) return { id: row.message.id, key: row.key };
  return null;
}

/**
 * A conversation opened with something unread and nothing new at its end: the unread is a reply in a thread, which
 * the conversation shows as one line under the thread's root, maybe far above. The root to bring into view: the
 * thread whose last reply (not mine) is the latest after `lastReadAt`. Null: something new is in the conversation
 * itself (`messages`, its own, no replies), or no thread has a reply since.
 */
export function unreadThreadRootId(
  messages: readonly UnreadMessage[],
  threads: readonly Pick<ThreadInfo, "id" | "lastMessage">[],
  lastReadAt: string | null | undefined,
  meId: string | null,
): string | null {
  if (firstUnreadId(messages, lastReadAt, meId)) return null;
  const after = lastReadAt ? Date.parse(lastReadAt) : -Infinity;
  let found: { id: string; at: number } | null = null;
  for (const x of threads) {
    const last = x.lastMessage;
    if (!last || (last.author.type === "person" && last.author.id === meId)) continue;
    const at = Date.parse(last.createdAt);
    if (at > after && (!found || at > found.at)) found = { id: x.id, at };
  }
  return found?.id ?? null;
}
