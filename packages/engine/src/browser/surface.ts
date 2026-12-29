import { setTimeout as sleep } from "node:timers/promises";
import type { BrowserBatchCommand } from "@dougbot/adapters";
import {
  type ActTarget,
  type InputTraits,
  observeSnapshot,
  type ScreenAction,
  type ScreenActOutcome,
  type ScreenImage,
  type ScreenObservation,
  type ScreenSurface,
} from "../screen";

/**
 * The agent's browser as a screen (ADR 0054): how a plan's actions become
 * `agent-browser` commands, how the page settles after each one, and how it
 * is looked at. With a runner on protocol 17 an action, its settling and the
 * look after it go in one round trip (`browser.batch`); older runners get the
 * same commands one at a time.
 */

export type BrowserReply = { ok: true; data: unknown } | { ok: false; text: string };

/** How one tool call reaches the agent's browser (its machine, agent and sites already bound). */
export interface BrowserLink {
  act(command: BrowserBatchCommand): Promise<BrowserReply>;
  /** In order, stopping at the first failure that isn't tolerated (fewer replies than commands then). */
  batch(commands: BrowserBatchCommand[]): Promise<BrowserReply[]>;
  /** The page as an annotated JPEG, or null (an older runner, or an image a judge can't take unless `forAgent` is set). */
  capture(opts?: { forAgent?: boolean }): Promise<(ScreenImage & { url?: string }) | null>;
}

/** Default time for one command; page loads may take longer. */
export const COMMAND_SECONDS = 30;
export const OPEN_SECONDS = 60;

/** A page with this much text has its content on it, whatever it still asks for. */
const DRAWN_CHARS = 200;
/**
 * With less text than this and nothing to act on in view, a page is blank: an app that hasn't drawn yet, or a check
 * ("Just a moment…") that goes on to the real page by itself.
 */
const BLANK_CHARS = 40;
const SOMETHING_SELECTOR = "input,textarea,select,button,a[href],video,canvas,iframe,embed,object";
/**
 * What a page is doing, kept on the page itself (one record per document, shared by every wait below): when its DOM
 * last changed (`dom`), when that or one of its own requests last did (`last`), its `fetch` and `XMLHttpRequest`
 * requests on their way (`reqs`), and the frames that finished loading (`frames`). `fresh`: this wait is the first to
 * meet the document. Images and other loads aren't requests here: a slow banner never holds a step.
 */
const WATCH = `
  const key = Symbol.for("agentes.settle");
  let s = window[key];
  const fresh = !s;
  if (!s) {
    s = { last: performance.now(), dom: performance.now(), reqs: new Set(), frames: new WeakSet() };
    new MutationObserver(() => { s.last = s.dom = performance.now(); }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    const begin = () => { const r = { at: performance.now() }; s.reqs.add(r); s.last = r.at; return r; };
    const end = (r) => { s.reqs.delete(r); s.last = performance.now(); };
    const f = window.fetch;
    if (typeof f === "function") window.fetch = function (...a) { const r = begin(); try { const p = f.apply(this, a); p.then(() => end(r), () => end(r)); return p; } catch (e) { end(r); throw e; } };
    const X = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
    if (X && X.send) { const send = X.send; X.send = function (...a) { const r = begin(); this.addEventListener("loadend", () => end(r), { once: true }); try { return send.apply(this, a); } catch (e) { end(r); throw e; } }; }
    if (document.addEventListener) document.addEventListener("load", (e) => { if (e.target && e.target.tagName === "IFRAME") { s.frames.add(e.target); s.last = performance.now(); } }, true);
    window[key] = s;
    if (document.readyState === "complete" && document.querySelectorAll) for (const el of document.querySelectorAll("iframe")) s.frames.add(el);
  }
  const shown = (el) => {
    if (!el.getClientRects || el.getClientRects().length === 0) return false;
    const st = window.getComputedStyle ? window.getComputedStyle(el) : null;
    return !st || (st.visibility !== "hidden" && st.display !== "none");
  };
  const inView = (el) => {
    if (!el.getBoundingClientRect) return true;
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth;
  };
  const busy = (selector, words) => {
    if (typeof document.querySelectorAll !== "function") return false;
    for (const el of document.querySelectorAll(selector)) {
      const says = el.getAttribute && el.getAttribute("aria-busy") === "true";
      if (!says && (el.textContent || "").trim().length > words) continue;
      if (shown(el) && inView(el)) return true;
    }
    return false;
  };
  const words = () => (document.body ? document.body.innerText || "" : "").trim().length;
  const drawn = () => words() >= ${DRAWN_CHARS};
  const blank = () => {
    if (!document.body || !document.querySelectorAll || !/html/.test(document.contentType || "") || words() >= ${BLANK_CHARS}) return false;
    for (const el of document.querySelectorAll("${SOMETHING_SELECTOR}")) if (shown(el) && inView(el)) return false;
    return true;
  };
  const start = performance.now();`;

/**
 * A page that says it is still loading: `aria-busy`, or a skeleton or shimmer placeholder. Only one in view and shown
 * counts (a template, a closed panel, a list that loads once scrolled to never do), and only an empty one: with words
 * in it, its content is there and the shimmer is decoration.
 */
const BUSY_SELECTOR = '[aria-busy="true"],[class*="skeleton" i],[class*="shimmer" i]';
/** For a pause the agent asked for, also a spinner or a progress bar, which may hold a few words ("Loading…"). */
const SPINNER_SELECTOR = '[role="progressbar"],[class*="spinner" i],[class*="loading" i],[class*="loader" i]';
const SPINNER_WORDS = 24;
const QUIET_MS = 50;
/** A document the wait meets for the first time: its scripts draw it in bursts, with longer gaps than a click's answer. */
const FRESH_QUIET_MS = 150;
/** A new page with its text drawn and its DOM still this long is ready, whatever requests it keeps open. */
const FRESH_STILL_MS = 300;
/** A new page that keeps gaining elements is waited on past `SETTLE_MS`, until it stops for this long. */
const FRESH_GROWTH_MS = 500;
/** The wait's own timer this late: the page's scripts held it, so they are still at work on it. */
const LATE_TICK_MS = 100;
const SETTLE_MS = 2000;
const PENDING_MS = 5000;

/**
 * Settling, so a look after a click sees what the click did, not the page
 * halfway through (ADR 0054): resolves once the document isn't loading, no
 * recent request is still in flight, no placeholder is in view (`busy`), and
 * the page has been quiet for `QUIET_MS` (at most 2 s).
 * Right after an action the quiet is counted from the start of the wait (a
 * response that renders a few frames later is still seen); the second wait,
 * after the load wait, counts from the last change, so on a page that didn't
 * navigate it returns at once. A navigation cuts the first wait short (its
 * document goes away), and the second one starts fresh on the new document.
 * `lateMs`: after a click nothing may change at first (a submit the server
 * answers later): the wait gives the page that long for its first change. A
 * document the wait meets for the first time is that change (the action took
 * the browser to a new page), so it isn't waited for there.
 *
 * The page's own requests count too: a request the page started in the last
 * second (a click's "Load prices") holds the wait until its answer is drawn, up to
 * `PENDING_MS`; the look never reads "No prices yet" while the prices are on
 * their way. A request older than that second (a long poll, a stream) is left out,
 * so a page that keeps one open isn't waited on at every step. Because network
 * requests are tracked directly, `QUIET_MS` only needs a few animation frames
 * to cover post-response body reads and framework DOM commits.
 *
 * A page met for the first time has its own bar (measured on 42 sites, ADR 0054 addendum 2026-12-22): quiet for
 * `FRESH_QUIET_MS`, or drawn and still for `FRESH_STILL_MS` with its trackers' and streams' requests still open; past
 * 2 s only while it still grows. A blank one is waited on for those 2 s. The second wait adds nothing there, nor on a page the first one gave up on at its
 * limit: it returns at once (`enough`), where it used to spend the same 2 s again on a placeholder that never goes.
 */
/** Exported for its test, which runs it on a stand-in page. */
export const settleScript = (fromStart: boolean, lateMs = 0) =>
  `(() => {${WATCH}
  if (!${fromStart} && !fresh && s.enough) return Promise.resolve(true);
  s.enough = false;
  const from = ${fromStart} || fresh;
  const need = fresh ? ${FRESH_QUIET_MS} : ${QUIET_MS};
  const pending = () => { let n = 0; for (const r of s.reqs) if (r.at >= start - 1000) n++; return n; };
  let due = start, grown = start, size = 0;
  return new Promise((resolve) => {
    const tick = () => {
      const now = performance.now();
      if (fresh) {
        if (now - due > ${LATE_TICK_MS}) s.last = s.dom = now;
        const n = document.getElementsByTagName ? document.getElementsByTagName("*").length : 0;
        if (Math.abs(n - size) > Math.max(5, size / 100)) { size = n; grown = now; }
      }
      const quiet = now - (from ? Math.max(s.last, start) : s.last);
      const waiting = pending();
      const calm = waiting === 0 && quiet >= need && (s.last > start || fresh || now - start >= ${lateMs});
      const still = fresh && waiting > 0 && now - Math.max(s.dom, start) >= ${FRESH_STILL_MS} && drawn();
      const ready = document.readyState !== "loading" && (calm || still) && !busy(${JSON.stringify(BUSY_SELECTOR)}, 0) && !(fresh && blank());
      const over = now - start >= ${PENDING_MS} || (now - start >= ${SETTLE_MS} && (fresh ? now - grown >= ${FRESH_GROWTH_MS} && (waiting === 0 || drawn()) : waiting === 0));
      if (ready || over) {
        s.enough = fresh || !ready;
        resolve(true);
      } else {
        const left = need - quiet;
        const next = waiting > 0 || left <= 0 ? 16 : Math.max(10, left);
        due = now + next;
        setTimeout(tick, next);
      }
    };
    tick();
  });
})()`;

/** Longest pause that may end early; a longer one is about time itself (a render, a limit), so it is kept whole. */
export const REST_MAX_MS = 6000;
/** A pause ends once the page has been still this long, or a fifth of the time asked for when that is more. */
const REST_STILL_MS = 500;
/**
 * A pause the agent asked for ("wait 2 seconds" after a click), over as soon as the page has nothing left to show
 * (ADR 0054 addendum 2026-12-22): loaded, not blank, no request on its way, no placeholder or spinner in view, its
 * images and frames in view there, and still for `REST_STILL_MS`. Never longer than asked. Answers how long it took, or null
 * when it ran whole. Asked again on a page that hasn't changed since, the agent is waiting for time to pass (a code
 * that expires, a page that moves on by itself): it runs whole.
 */
export const restScript = (ms: number) =>
  `(() => {${WATCH}
  const again = s.rested !== undefined && s.last <= s.rested;
  const need = Math.max(${REST_STILL_MS}, ${Math.round(ms / 5)});
  const moving = () => {
    const now = performance.now();
    if (now - Math.max(s.last, start) < need || document.readyState !== "complete") return true;
    for (const r of s.reqs) if (now - r.at < 10000) return true;
    if (busy(${JSON.stringify(BUSY_SELECTOR)}, 0) || busy(${JSON.stringify(SPINNER_SELECTOR)}, ${SPINNER_WORDS})) return true;
    for (const img of document.images || []) if (!img.complete && inView(img)) return true;
    if (s.frames && document.querySelectorAll) for (const el of document.querySelectorAll("iframe")) if (!s.frames.has(el) && shown(el) && inView(el)) return true;
    return blank();
  };
  return new Promise((resolve) => {
    const tick = () => {
      const took = performance.now() - start;
      if (took >= ${ms}) return resolve(null);
      if (!again && !moving()) {
        s.rested = performance.now();
        return resolve(Math.round(took));
      }
      setTimeout(tick, Math.min(40, ${ms} - took));
    };
    tick();
  });
})()`;
const b64 = (js: string) => Buffer.from(js, "utf8").toString("base64");

const settle: BrowserBatchCommand = {
  command: "eval",
  args: ["-b", b64(settleScript(true))],
  timeoutSeconds: 8,
  tolerate: true,
};
/** After a click, a key or a choice: up to 400 ms for the page's first change. */
const settleLate: BrowserBatchCommand = {
  command: "eval",
  args: ["-b", b64(settleScript(true, 400))],
  timeoutSeconds: 8,
  tolerate: true,
};
/**
 * A click or a key (Enter sends a form) may get its answer later. A choice or a tick changes a
 * property, not the DOM: waiting for a first change there would always run to the end.
 */
const LATE = new Set<ScreenAction["kind"]>(["click", "press"]);
/**
 * Actions that stay on the current document and don't trigger a navigation (ADR 0054): they still
 * wait for DOM quiet and any in-flight fetch/XHR, but skip the post-navigation load and second settle.
 */
const SAME_PAGE = new Set<ScreenAction["kind"]>(["fill", "hover", "scroll"]);
const loaded: BrowserBatchCommand = {
  command: "wait",
  args: ["--load", "domcontentloaded", "--timeout", "8000"],
  timeoutSeconds: 10,
  tolerate: true,
};
const settledAgain: BrowserBatchCommand = {
  command: "eval",
  args: ["-b", b64(settleScript(false))],
  timeoutSeconds: 8,
  tolerate: true,
};
/**
 * The look after an action: the whole page, its text and the elements' refs. Not `-c`: on a page of
 * plain paragraphs the compact tree drops the text (measured: 3 lines of 290 on a long cart page).
 */
export const LOOK: BrowserBatchCommand = { command: "snapshot", args: [], timeoutSeconds: COMMAND_SECONDS };

const ref = (at: { ref: string }) => `@${at.ref.replace(/^@/, "")}`;
const isPoint = (at: ActTarget): at is { x: number; y: number } => "x" in at;
const px = (n: number) => String(Math.max(0, Math.round(n)));

/** A point on the page, clicked like a person: move there, press, release. */
const clickAt = (at: { x: number; y: number }): BrowserBatchCommand[] => [
  { command: "mouse", args: ["move", px(at.x), px(at.y)], timeoutSeconds: COMMAND_SECONDS },
  { command: "mouse", args: ["down", "left"], timeoutSeconds: COMMAND_SECONDS },
  { command: "mouse", args: ["up", "left"], timeoutSeconds: COMMAND_SECONDS },
];

/** Selects what the focused field holds, so typing replaces it (a fill on a point). */
const SELECT_FOCUSED = "document.activeElement && document.activeElement.select && document.activeElement.select()";

/**
 * The commands for one action (`secretSite`: where a `type_secret`'s secret may be typed). A Vault login isn't one
 * of them: it is sealed for its one use at its step (`BrowserSurfaceOptions.vaultLogin`).
 */
export function actionCommands(
  action: ScreenAction,
  secretSite: (name: string) => string | null,
): BrowserBatchCommand[] {
  const c = (command: string, ...args: string[]): BrowserBatchCommand => ({
    command,
    args,
    timeoutSeconds: COMMAND_SECONDS,
  });
  switch (action.kind) {
    case "open":
      return [{ command: "open", args: [action.url], timeoutSeconds: OPEN_SECONDS }];
    case "back":
      return [c("back")];
    case "press":
      return [c("press", action.key)];
    case "scroll":
      return [c("scroll", action.direction, String(action.pixels))];
    case "pause":
      return [{ command: "wait", args: [String(action.ms)], timeoutSeconds: Math.ceil(action.ms / 1000) + 5 }];
    case "click":
      return isPoint(action.at) ? clickAt(action.at) : [c("click", ref(action.at))];
    case "hover":
      return isPoint(action.at) ? [c("mouse", "move", px(action.at.x), px(action.at.y))] : [c("hover", ref(action.at))];
    case "check":
    case "uncheck":
      // A click on a point only toggles the box, whatever it is now: only its element can be set as asked.
      if (isPoint(action.at)) throw new Error("a box is ticked by its element, not by a point on the page");
      return [c(action.kind, ref(action.at))];
    case "fill":
      return isPoint(action.at)
        ? [
            ...clickAt(action.at),
            { command: "eval", args: [SELECT_FOCUSED], timeoutSeconds: 5, tolerate: true },
            c("keyboard", "inserttext", action.text),
          ]
        : [c("fill", ref(action.at), action.text)];
    case "select":
      if (isPoint(action.at)) throw new Error("a list is picked by its element, not a point on the page");
      return [c("select", ref(action.at), action.value)];
    case "type_secret": {
      if ("login" in action) throw new Error("a Vault login is typed through the Vault, not as a named secret");
      const site = secretSite(action.secret);
      if (!site) throw new Error(`no secret named ${action.secret} was delivered for a site`);
      // A code split in one box per character: the runner types one character into each box, in order (protocol 45).
      return [c("agentes:type_secret", ref(action.at), action.secret, site, ...(action.more ?? []).map(ref))];
    }
    default:
      throw new Error(`${action.kind.replace("_", " ")} is not in the browser: it is for a desktop`);
  }
}

/** What a field's own input is asked (ADR 0144 §12): the snapshot says neither its type nor that it is read only. */
const TRAITS = ["type", "autocomplete", "readonly"] as const;
/** Fields asked in one round trip (a batch takes 40 commands). */
const TRAIT_FIELDS = Math.floor(40 / TRAITS.length);

async function inputTraitsOf(link: BrowserLink, refs: string[]) {
  const out = new Map<string, InputTraits>();
  for (let from = 0; from < refs.length; from += TRAIT_FIELDS) {
    const some = refs.slice(from, from + TRAIT_FIELDS);
    const replies = await link.batch(
      some.flatMap((r) =>
        TRAITS.map((name) => ({
          command: "get",
          args: ["attr", ref({ ref: r }), name],
          timeoutSeconds: 5,
          tolerate: true,
        })),
      ),
    );
    some.forEach((r, i) => {
      const [type, autocomplete, readOnly] = TRAITS.map((_, n) => {
        const reply = replies[i * TRAITS.length + n];
        const value = reply?.ok ? (reply.data as { value?: unknown } | null)?.value : null;
        return typeof value === "string" ? value : null;
      });
      // A `readonly` input says it with the attribute alone (an empty value).
      out.set(r, { type: type ?? "", autocomplete: autocomplete ?? "", readOnly: typeof readOnly === "string" });
    });
  }
  return out;
}

/** A snapshot's answer as a screen. */
export function observationOf(data: unknown): ScreenObservation | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (typeof d.snapshot !== "string") return null;
  const url = typeof d.origin === "string" ? d.origin : typeof d.url === "string" ? d.url : null;
  return observeSnapshot({ text: d.snapshot, url, refs: d.refs });
}

/** A Vault login made ready to type once (ADR 0144): the runner's command and what follows its answer. */
export interface VaultTyping {
  /** `agentes:type_vault [ref, rule, box]`: the password sealed to a one-use key of the agent's computer. */
  command: BrowserBatchCommand;
  /** What the report names it by: the site of its rule (`github.com`), never its title (ADR 0144 §4) nor a value. */
  label: string;
  /** The runner typed it: the use is recorded. */
  typed(): Promise<void>;
  /** The runner refused or failed it: what the agent reads instead of the runner's words. */
  refused(text: string): string;
}

export interface BrowserSurfaceOptions {
  link: BrowserLink;
  /** The call's: a local pause ends when it is aborted. */
  signal?: AbortSignal;
  /** A `type_secret`'s site, from what `request_secret` delivered (never from the agent). */
  secretSite?: (name: string) => string | null;
  /**
   * A Vault login (ADR 0144), released and sealed at the step that types it, for the field `ref` on the page at `url`
   * (where it was found); or why it can't be typed. Without it a login step fails.
   */
  vaultLogin?: (login: string, ref: string, url: string | null) => Promise<VaultTyping | string>;
  /** Every look, as it happens (the caller keeps the last one). */
  onLook?: (o: ScreenObservation) => void;
}

/** The browser as a `ScreenSurface`. */
export function browserSurface(options: BrowserSurfaceOptions): ScreenSurface {
  const { link } = options;
  const seen = (o: ScreenObservation | null) => {
    if (o) options.onLook?.(o);
    return o;
  };
  return {
    async observe() {
      const r = await link.act(LOOK);
      if (!r.ok) throw new Error(r.text);
      const o = seen(observationOf(r.data));
      if (!o) throw new Error("the browser didn't return the page");
      return o;
    },
    async perform(action, { settle: wait }): Promise<ScreenActOutcome> {
      if (action.kind === "pause" && !wait) {
        // Waiting without settling needs nothing of the browser.
        await sleep(action.ms, undefined, { signal: options.signal }).catch(() => {});
        return { ok: true, observation: null };
      }
      let commands: BrowserBatchCommand[];
      let vault: VaultTyping | null = null;
      if (action.kind === "type_secret" && "login" in action) {
        // Released only now, on the page it goes into: a one-use key lives two minutes on the computer.
        const ready = options.vaultLogin
          ? await options
              .vaultLogin(action.login, ref(action.at), action.url)
              .catch((error: unknown) => (error instanceof Error ? error.message : String(error)))
          : "this browser can't type Vault logins";
        if (typeof ready === "string") return { ok: false, error: ready };
        vault = ready;
        commands = [ready.command];
      } else {
        try {
          commands = actionCommands(action, options.secretSite ?? (() => null));
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      }
      const first = LATE.has(action.kind) ? settleLate : settle;
      const after = SAME_PAGE.has(action.kind) ? [first] : [first, loaded, settledAgain];
      const all = wait ? [...commands, ...after, LOOK] : commands;
      const replies = await link.batch(all);
      // The action's own commands must all have gone through.
      for (let i = 0; i < commands.length; i++) {
        const r = replies[i];
        if (!r) return { ok: false, error: "the browser stopped before the action" };
        if (!r.ok && !(commands[i] as BrowserBatchCommand).tolerate) {
          return { ok: false, error: vault ? vault.refused(r.text) : r.text };
        }
      }
      if (vault) await vault.typed().catch(() => undefined);
      const last = wait ? replies[all.length - 1] : undefined;
      return {
        ok: true,
        observation: last?.ok ? seen(observationOf(last.data)) : null,
        ...(vault ? { typed: vault.label } : {}),
      };
    },
    async rest(ms) {
      const time = { timeoutSeconds: Math.ceil(ms / 1000) + 5 };
      const pause: BrowserBatchCommand =
        ms <= REST_MAX_MS
          ? { command: "eval", args: ["-b", b64(restScript(ms))], tolerate: true, ...time }
          : { command: "wait", args: [String(ms)], ...time };
      // A page that moved on meanwhile took the pause with it: the new one is settled like any other.
      const [paused, , , look] = await link.batch([pause, loaded, settledAgain, LOOK]);
      const took = paused?.ok ? (paused.data as { result?: unknown } | null)?.result : null;
      return {
        observation: look?.ok ? seen(observationOf(look.data)) : null,
        stillAfterMs: typeof took === "number" ? took : null,
      };
    },
    capture: () => link.capture(),
    inputTraits: (refs) => inputTraitsOf(link, refs),
  };
}
