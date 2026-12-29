import type { DougColor } from "./brand/doug-colors";

/** How a conversation's rows are drawn. */
export const CHAT_STYLES = ["comfortable", "left", "bubbles", "compact"] as const;
export type ChatStyle = (typeof CHAT_STYLES)[number];
export const CHAT_ACCENTS = ["default", "lime", "violet", "teal", "rose", "blue", "amber", "coral", "mint"] as const;
export const CHAT_PALETTES = ["default", "graphite", "sand", "ocean", "forest", "plum"] as const;
/** My bubbles in the Bolhas style: a light tint or the solid color. */
export const CHAT_TONES = ["light", "strong"] as const;
export type ChatTone = (typeof CHAT_TONES)[number];
/** Where a conversation opens: at its newest message, or where the person stopped reading. */
export const CHAT_OPEN_AT = ["latest", "read"] as const;
export type ChatOpenAt = (typeof CHAT_OPEN_AT)[number];
/** Tamanho do texto of the messages, smallest first. */
export const CHAT_TEXT_SIZES = ["xs", "sm", "md", "lg", "xl"] as const;
export type ChatTextSize = (typeof CHAT_TEXT_SIZES)[number];

/** Início's sections a person can hide ("Personalizar"): the team's agenda, their tasks, the board, since their last
 * visit, the routines coming up. */
export const HOME_SECTIONS = ["team", "tasks", "board", "since", "routines"] as const;
export type HomeSection = (typeof HOME_SECTIONS)[number];

/**
 * The widgets of the home's swipeable row (docs/adr/doug-0055-redesign-vidro.md), two to a page.
 */
export const HOME_WIDGETS = [
  "decisions",
  "changes",
  "working",
  "agenda",
  "portal",
  "review",
  "deliveries",
  "aiUsage",
  "whatsapp",
  "tasks",
  "routines",
] as const;
export type HomeWidget = (typeof HOME_WIDGETS)[number];

/** Only what the person chose: a key not here keeps the app's default. */
export interface ChatPrefs {
  channelStyle?: ChatStyle;
  dmStyle?: ChatStyle;
  channelTone?: ChatTone;
  dmTone?: ChatTone;
  openAt?: ChatOpenAt;
  textSize?: ChatTextSize;
  /** Show every message in full, without folding it behind See more. */
  fullMessages?: boolean;
  /** Quieter surfaces and shorter routine cards, per member. */
  simpleMode?: boolean;
  accent?: (typeof CHAT_ACCENTS)[number];
  palette?: (typeof CHAT_PALETTES)[number];
  /**
   * "Always send" (ADR 0160 §12): a report an agent offers about the app goes with its reply, without asking. Kept
   * here because it is theirs alone, per workspace, on every device.
   */
  feedbackAuto?: boolean;
  /** Início's sections this person hid; kept here for the same reason (theirs alone, per workspace, every device). */
  homeHidden?: HomeSection[];
  /** The home's widgets in the person's order; kept here for the same reason. An empty list is a choice: none. */
  homeWidgets?: HomeWidget[];
  /**
   * "Mostrar opções avançadas" (docs/adr/doug-0045-simple-mode.md): every card of an agent's page and every settings
   * entry show; absent, simple mode. Kept here for the same reason (theirs alone, per workspace, every device).
   */
  advanced?: boolean;
  /**
   * What this person calls the sidebar's groups (the owner, 24 November 2026: "Clientes", "Projetos"; unset, the app's
   * "Grupos"). Kept here for the same reason (theirs alone, per workspace, every device); an empty name goes back to it.
   */
  groupsName?: string;
  /**
   * This workspace's Doug color in Doug Central (docs/adr/doug-0212-doug-central.md); absent, the default
   * (`assignDougColors`). Kept here for the same reason (theirs alone, per workspace, every device).
   */
  dougColor?: DougColor;
}

/** A groups name at most this long: a section's heading, one line in the sidebar. */
export const GROUPS_NAME_MAX = 32;
