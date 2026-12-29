import { cutWhole } from "@dougbot/ui/clip";
import type { BlockChange, BlockState, Poll } from "../api/types";
import { BLOCK_KIT_CSS, BLOCK_KIT_JS, blockBoot } from "./block-kit";
import { isolatedPage } from "./isolated-page";
import { createSignal } from "./keyed-listeners";

/**
 * Live blocks in the apps (ADR 0113): the page a block runs as, and what the apps accept from it. A page is not to be
 * trusted, so everything here reads what it says as data: the text it proposes is shown as plain text beside a button
 * that lives outside it, and the person sends it. Pure, shared by the web and the phone.
 */

export interface BlockHost {
  theme: "light" | "dark";
  /** The agent's six tones, light to deep (`chartRamp`), for its charts. */
  ramp: string[];
  locale: string;
  labels: { send: string; more: string; thousand: string };
  /** The block's state, the same for everyone in the conversation (`block_states`). */
  state?: Record<string, unknown>;
  /** Who set each value last (`agentes.who`). */
  who?: Record<string, BlockChange>;
  /** `@font-face` CSS with the font inlined: a block has no network. */
  fontFace?: string;
  /** The app's font stack when it isn't our own (the phone's system font). */
  font?: string;
}

/**
 * The page is as wide as what shows it. A frame on the web ignores this; the phone's web view needs it, or it lays
 * the block out 980 points wide and shrinks it to fit the message: tiny text, and rows cut at the edge.
 */
export const BLOCK_VIEWPORT = '<meta name="viewport" content="width=device-width,initial-scale=1">';

/** The whole document of a block: the policy first, then the kit, then what the agent wrote. */
export function blockPage(html: string, host: BlockHost): string {
  const { fontFace, font, ...boot } = host;
  const json = JSON.stringify(boot).replace(/</g, "\\u003c");
  const style = `${fontFace ?? ""}${BLOCK_KIT_CSS}${font ? `:root{--font:${font}}` : ""}`;
  return isolatedPage(
    html,
    `${BLOCK_VIEWPORT}<style>${style}</style><script>${blockBoot(json)}</script><script>${BLOCK_KIT_JS}</script>`,
  );
}

export type BlockEvent =
  | { type: "ready" }
  | { type: "height"; height: number }
  /** `used`: the person touched the page, so what it holds now is theirs to share (a page's own start isn't). */
  | { type: "state"; state: Record<string, unknown>; used: boolean }
  /** The page asks for a random pick, which the server makes once for everyone; only after the person touched it. */
  | { type: "draw"; name: string; options: string[] }
  | { type: "draft"; text: string; label: string; ready: boolean; hint: string }
  | { type: "error"; message: string };

/** What a page may draw from, as the server takes it (`drawBlock`). */
const DRAW_OPTIONS = 100;
const DRAW_OPTION_CHARS = 200;
/** A value's name, as the server takes it. */
const STATE_KEY = /^[A-Za-z_][\w-]{0,63}$/;

/** Bounds on what a page may put on our screen. */
const LABEL_CHARS = 40;
const TEXT_CHARS = 2000;
const HINT_CHARS = 200;
const MAX_HEIGHT = 20_000;

const text = (v: unknown, max: number) => (typeof v === "string" ? cutWhole(v.replace(/\s+/g, " ").trim(), max) : "");

/** What a frame said, or null for anything that isn't one of ours. */
export function blockEvent(raw: unknown): BlockEvent | null {
  let m = raw;
  if (typeof m === "string") {
    try {
      m = JSON.parse(m);
    } catch {
      return null;
    }
  }
  if (!m || typeof m !== "object") return null;
  const e = m as Record<string, unknown>;
  if (e.dougbot !== 1) return null;
  switch (e.type) {
    case "ready":
      return { type: "ready" };
    case "height":
      return typeof e.height === "number" && e.height >= 0
        ? { type: "height", height: Math.min(MAX_HEIGHT, Math.ceil(e.height)) }
        : null;
    case "state":
      return e.state && typeof e.state === "object" && !Array.isArray(e.state)
        ? { type: "state", state: e.state as Record<string, unknown>, used: e.used === true }
        : null;
    case "draw": {
      // A page drawing as it opens would draw again for everyone who opens it.
      if (e.used !== true || typeof e.name !== "string" || !STATE_KEY.test(e.name)) return null;
      if (!Array.isArray(e.options) || e.options.length < 2 || e.options.length > DRAW_OPTIONS) return null;
      const options: string[] = [];
      for (const value of e.options) {
        if (typeof value !== "string" && !Number.isFinite(value)) return null;
        options.push(cutWhole(String(value), DRAW_OPTION_CHARS));
      }
      return { type: "draw", name: e.name, options };
    }
    case "draft": {
      const label = text(e.label, LABEL_CHARS);
      const said = text(e.text, TEXT_CHARS);
      if (!label) return null;
      return {
        type: "draft",
        text: said,
        label,
        ready: e.ready === true && said !== "",
        hint: text(e.hint, HINT_CHARS),
      };
    }
    case "error":
      return { type: "error", message: text(e.message, HINT_CHARS) };
    default:
      return null;
  }
}

/** How long a proposed text must stay put before its button counts: a page can't swap it under a click. */
export const DRAFT_SETTLE_MS = 400;

export interface PollOptionTally {
  option: number;
  label: string;
  voters: string[];
  /** Of everyone who can answer, 0 to 1. */
  share: number;
}

/** A poll's options with who marked each. */
export function pollTally(options: string[], poll: Poll): PollOptionTally[] {
  const tally = options.map((label, option) => ({ option, label, voters: [] as string[], share: 0 }));
  for (const { option, userId } of poll.votes) tally[option]?.voters.push(userId);
  if (poll.people > 0) for (const row of tally) row.share = row.voters.length / poll.people;
  return tally;
}

export const pollAnswered = (poll: Poll) => new Set(poll.votes.map((v) => v.userId)).size;
export const pollIsOpen = (poll: Poll, now = Date.now()) => !poll.closedAt && Date.parse(poll.closesAt) > now;

/** The viewer's marks after tapping an option. */
export function pollToggle(poll: Poll, userId: string, option: number, multiple: boolean): number[] {
  const mine = poll.votes.filter((v) => v.userId === userId).map((v) => v.option);
  if (mine.includes(option)) return mine.filter((o) => o !== option);
  return multiple ? [...mine, option] : [option];
}

/**
 * The values a page holds that the shared state doesn't (new or different): what to send so everyone sees them.
 * Values with names the server refuses stay in that page.
 */
export function stateChanges(
  local: Record<string, unknown>,
  shared: Record<string, unknown>,
  pending?: Record<string, unknown>,
): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(local)) {
    if (!STATE_KEY.test(key) || value === undefined) continue;
    const previous = pending && Object.hasOwn(pending, key) ? pending[key] : shared[key];
    if (previous !== value && JSON.stringify(value) !== JSON.stringify(previous)) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** One block version's pending writes. A response only retires keys still owned by that batch,
 * even when a slider has returned to the very same value while the request was in flight. */
export function blockEdits(send: (patch: Record<string, unknown>) => Promise<void>) {
  type Patch = Record<string, unknown>;
  let queued: Patch = {},
    pending: Patch = {};
  const owners = new Map<string, Patch>();
  const listeners = createSignal();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const publish = (next: Patch) => {
    pending = next;
    listeners.notify();
  };
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    const batch = queued;
    const keys = Object.keys(batch);
    if (!keys.length) return;
    queued = {};
    const done = () => {
      let next: Patch | undefined;
      for (const key of keys)
        if (owners.get(key) === batch) {
          owners.delete(key);
          next ??= { ...pending };
          delete next[key];
        }
      if (next) publish(next);
    };
    void send(batch).then(done, done);
  };
  return {
    flush,
    subscribe: listeners.subscribe,
    snapshot: () => pending,
    edit(local: Patch, base: Patch) {
      const changes = stateChanges(local, base, pending);
      if (!changes) return;
      for (const key of Object.keys(changes)) owners.set(key, queued);
      Object.assign(queued, changes);
      timer ??= setTimeout(flush, 250);
      publish({ ...pending, ...changes });
    },
  };
}

/**
 * What a running page is told when the shared state moves: the values and who set them, except the ones the person
 * is changing right now and the app hasn't sent yet (`pending`), which would jump back under their finger.
 */
export function stateForPage(block: BlockState, pending: ReadonlySet<string> = new Set()) {
  const state: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(block.state)) if (!pending.has(key)) state[key] = value;
  return { state, who: block.changes };
}

export { newerBlockState } from "./block-state";
