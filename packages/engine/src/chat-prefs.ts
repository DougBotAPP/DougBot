import { and, type Executor, eq, schema, sql } from "@dougbot/db";
import { DOUG_COLORS } from "@dougbot/ui/brand/doug-colors";

import {
  CHAT_ACCENTS,
  CHAT_OPEN_AT,
  CHAT_PALETTES,
  CHAT_STYLES,
  CHAT_TEXT_SIZES,
  CHAT_TONES,
  type ChatPrefs,
  GROUPS_NAME_MAX,
  HOME_SECTIONS,
  HOME_WIDGETS,
  type HomeSection,
  type HomeWidget,
} from "@dougbot/ui/chat-prefs";

const { organizationMembers } = schema;

export * from "@dougbot/ui/chat-prefs";

const oneOf = <T extends string>(list: readonly T[], v: unknown) => (list.includes(v as T) ? (v as T) : undefined);

/** The stored value, keeping only what this build knows. */
export function chatPrefsOf(stored: unknown): ChatPrefs {
  const o = (stored ?? {}) as Record<string, unknown>;
  const prefs: ChatPrefs = {};
  const choose = <K extends keyof ChatPrefs>(key: K, value: ChatPrefs[K]) => {
    if (value !== undefined) prefs[key] = value;
  };
  choose("channelStyle", oneOf(CHAT_STYLES, o.channelStyle));
  choose("dmStyle", oneOf(CHAT_STYLES, o.dmStyle));
  choose("channelTone", oneOf(CHAT_TONES, o.channelTone));
  choose("dmTone", oneOf(CHAT_TONES, o.dmTone));
  choose("openAt", oneOf(CHAT_OPEN_AT, o.openAt));
  choose("textSize", oneOf(CHAT_TEXT_SIZES, o.textSize));
  if (typeof o.fullMessages === "boolean") prefs.fullMessages = o.fullMessages;
  choose("accent", oneOf(CHAT_ACCENTS, o.accent));
  choose("palette", oneOf(CHAT_PALETTES, o.palette));
  if (typeof o.simpleMode === "boolean") prefs.simpleMode = o.simpleMode;
  if (typeof o.feedbackAuto === "boolean") prefs.feedbackAuto = o.feedbackAuto;
  if (typeof o.advanced === "boolean") prefs.advanced = o.advanced;
  const title = typeof o.groupsName === "string" && o.groupsName.trim();
  if (title) prefs.groupsName = title.slice(0, GROUPS_NAME_MAX);
  choose("dougColor", oneOf(DOUG_COLORS, o.dougColor));
  if (Array.isArray(o.homeHidden))
    prefs.homeHidden = [
      ...new Set(o.homeHidden.filter((s): s is HomeSection => HOME_SECTIONS.includes(s as HomeSection))),
    ];
  if (Array.isArray(o.homeWidgets))
    prefs.homeWidgets = [
      ...new Set(o.homeWidgets.filter((s): s is HomeWidget => HOME_WIDGETS.includes(s as HomeWidget))),
    ];
  return prefs;
}

/** Merged in the database, so a choice made on another device in the meantime stays. Null: not a member here. */
export async function saveChatPrefs(db: Executor, orgId: string, userId: string, patch: ChatPrefs) {
  // An empty title explicitly restores the translated default. An absent key leaves it alone.
  const current =
    typeof patch.groupsName === "string" && !patch.groupsName.trim()
      ? sql`${organizationMembers.chatPrefs} - 'groupsName'`
      : organizationMembers.chatPrefs;
  const rows = await db
    .update(organizationMembers)
    .set({ chatPrefs: sql`${current} || ${JSON.stringify(chatPrefsOf(patch))}::jsonb` })
    .where(and(eq(organizationMembers.orgId, orgId), eq(organizationMembers.userId, userId)))
    .returning({ chatPrefs: organizationMembers.chatPrefs });
  return rows[0] ? chatPrefsOf(rows[0].chatPrefs) : null;
}
