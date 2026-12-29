import type { featureKeysEn } from "../i18n/keys.en";

export type EmptyPlace = keyof typeof featureKeysEn.empty;

/**
 * Capability flags per empty place, avoiding a static runtime import of `keys.en.ts` (~174 KB / 3,591 strings) on
 * non-English cold boots. Verified for exact parity against `featureKeysEn.empty` by unit tests.
 */
const HAS_VIEWER = 1 << 0;
const HAS_TITLE_PERSONAL = 1 << 1;
const HAS_TEXT_PERSONAL = 1 << 2;
const HAS_VIEWER_TITLE_PERSONAL = 1 << 3;
const HAS_VIEWER_TEXT_PERSONAL = 1 << 4;

const FULL_PERSONAL =
  HAS_VIEWER | HAS_TITLE_PERSONAL | HAS_TEXT_PERSONAL | HAS_VIEWER_TITLE_PERSONAL | HAS_VIEWER_TEXT_PERSONAL;
const PARTIAL_PERSONAL = HAS_VIEWER | HAS_TITLE_PERSONAL | HAS_TEXT_PERSONAL | HAS_VIEWER_TITLE_PERSONAL;

const PLACE_FLAGS: Record<EmptyPlace, number> = {
  agents: FULL_PERSONAL,
  agentsForYou: 0,
  drive: FULL_PERSONAL,
  tasks: PARTIAL_PERSONAL,
  routines: HAS_VIEWER,
  wiki: PARTIAL_PERSONAL,
  memory: 0,
  threads: 0,
  chats: 0,
  channels: FULL_PERSONAL,
  people: FULL_PERSONAL,
  chat: HAS_VIEWER,
  ai: 0,
  vaultPersonal: 0,
  vaultTeam: FULL_PERSONAL,
  skills: 0,
  apps: 0,
  access: HAS_VIEWER,
  board: HAS_VIEWER,
  computers: HAS_VIEWER,
  connectors: HAS_VIEWER,
  audit: 0,
};

/**
 * The words of a place with nothing in it yet: what it gives and, when a person can't take the first step and the
 * place has words for them, a title they can use and who does it. The button is the screen's, shown only when `acts`.
 * A personal workspace (`personal`, ADR 0159) reads the place's words for one person where it has them (the sibling
 * `titlePersonal`, `textPersonal`, `viewerTitlePersonal`, `viewerTextPersonal`), its usual ones otherwise.
 */
export function firstUseCopy(place: EmptyPlace, acts: boolean, personal = false) {
  const flags = PLACE_FLAGS[place];
  const viewer = !acts && (flags & HAS_VIEWER) !== 0;
  const titleKey = viewer
    ? personal && (flags & HAS_VIEWER_TITLE_PERSONAL) !== 0
      ? "viewerTitlePersonal"
      : "viewerTitle"
    : personal && (flags & HAS_TITLE_PERSONAL) !== 0
      ? "titlePersonal"
      : "title";
  const textKey = viewer
    ? personal && (flags & HAS_VIEWER_TEXT_PERSONAL) !== 0
      ? "viewerTextPersonal"
      : "viewerText"
    : personal && (flags & HAS_TEXT_PERSONAL) !== 0
      ? "textPersonal"
      : "text";
  return {
    title: `mobile.empty.${place}.${titleKey}`,
    text: `mobile.empty.${place}.${textKey}`,
  } as const;
}
