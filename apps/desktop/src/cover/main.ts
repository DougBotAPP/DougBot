/**
 * The main window's cover (cover.rs): the DougBot ground with the Doug, over the server's page while it
 * loads, so the window is never blank. Rust shows it and hides it (the page says when it painted); this page
 * only tells, while it shows, whether the server open now can be reached ("No internet connection…" or
 * "Can't reach {{host}}…"), and when it is back it asks to load the page again. Over the server here it says
 * that one's state instead (starting, updating, stopped, not starting, or Tailscale not connected), with the
 * buttons that fix it: a start or an update shows its time from 10 s, and Copy details once it takes longer than
 * expected. A server out of reach offers another one.
 */

import { CLOUD_SERVER, isTailnet, serverHost } from "@dougbot/client/lib/server";
import { invoke } from "@tauri-apps/api/core";
import "@fontsource-variable/inter/index.css";
import "@fontsource-variable/manrope/index.css";
import "./cover.css";
import {
  coverHere,
  coverTailnet,
  isHereServer,
  type LocalServerStatus,
  STEP_SLOW_MS,
  stepClock,
  type Tailnet,
  UPDATE_SLOW_MS,
} from "../control/local-server";
import { platformOf } from "../control/platform";
import { SITE_URL } from "../control/version";
import { desktopStrings, systemLocale } from "../i18n";
import { elapsedClock, fillIn } from "../ui/time";
import { type LaunchFrame, launchFrame } from "./launch";
import { logoFigure, logoGround } from "./logo";
import { stuckAction } from "./stuck";

/** How long the cover waits before it asks whether the site can be reached, and how often after. */
const CHECK_MS = 3000;

const strings = desktopStrings(systemLocale());
const words = strings.cover;
const platform = platformOf(navigator.userAgent);
const device = strings.device[platform];
const root = document.querySelector<HTMLElement>(".cover");
const line = document.querySelector<HTMLElement>(".cover__line");
const time = document.querySelector<HTMLElement>(".cover__time");
const ground = document.querySelector<HTMLElement>(".cover__ground");
const figure = document.querySelector<HTMLElement>(".cover__head");
const acts = document.querySelector<HTMLElement>(".cover__acts");
document.documentElement.lang = systemLocale();

let shownAt = performance.now();
/** The site couldn't be reached: the sky calms down and the agent closes its eyes. */
let unreachable = false;
/** The server here wasn't up: once it answers, the page loads again. */
let hereWaiting = false;
/** Since when the cover sees the server here starting or updating. */
let waitSince: { state: "starting" | "migrating"; at: number } | null = null;
/** How many of the stuck page's steps were taken in this showing (`stuck.ts`). */
let stuckSteps = 0;
/** The server open now is the one here (the last check): Copy details copies its diagnostics, else the window's. */
let overHere = false;
/** A short word in the time's place ("Copied"), until then: the explanation above it stays as it is. */
let aside: { text: string; until: number } | null = null;

function sayAside(text: string) {
  aside = { text, until: performance.now() + 2500 };
  tick();
}

/** The face drawn last, so a word said again doesn't draw it again. */
let drawn = "";

/**
 * The official logo over the cover (logo.ts): at ease while the page loads, asleep while the server can't be
 * reached.
 */
function drawDoug() {
  const look = unreachable ? "dormindo" : "normal";
  if (drawn === look) return;
  drawn = look;
  if (figure) figure.innerHTML = logoFigure(look);
}
if (ground) ground.innerHTML = logoGround();
drawDoug();

/** Motion the person asked the system to keep down: nothing moves, the logo fades in and out. */
const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
/** The opening's clock: when this showing started, when the page painted, and whether the intro plays. */
let playFrom = performance.now();
let exitAt: number | null = null;
let skipIntro = false;
let frameAsked = 0;

/** One frame of launch.ts written as the cover's custom properties (only transform and opacity read them). */
function paint(f: LaunchFrame) {
  const set = (name: string, value: number | string) => root?.style.setProperty(name, String(value));
  set("--l-stage", f.stage.toFixed(3));
  set("--l-scale", f.scale.toFixed(4));
  set("--l-lift", `${f.lift.toFixed(2)}px`);
  set("--l-tile", f.tile.toFixed(3));
  set("--l-glow", f.glow.toFixed(3));
  set("--l-glow-scale", f.glowScale.toFixed(3));
  set("--l-head", f.head.toFixed(4));
  set("--l-head-op", f.headOpacity.toFixed(3));
  set("--l-name", f.name.toFixed(3));
}

/** Plays the timeline until it holds still (the intro over, or the way out), then stops asking for frames. */
function play() {
  cancelAnimationFrame(frameAsked);
  const step = () => {
    const ms = performance.now() - playFrom;
    const f = launchFrame(ms, exitAt === null ? null : exitAt - playFrom, reduced(), skipIntro);
    paint(f);
    if (!f.still) frameAsked = requestAnimationFrame(step);
    else frameAsked = 0;
  };
  step();
}
play();

let checkTimer: ReturnType<typeof setInterval> | null = null;
let tickTimer: ReturnType<typeof setInterval> | null = null;
function startTimers() {
  if (!checkTimer) checkTimer = setInterval(() => void check(), CHECK_MS);
  if (!tickTimer) tickTimer = setInterval(tick, 1000);
}
function stopTimers() {
  if (checkTimer) {
    clearInterval(checkTimer);
    checkTimer = null;
  }
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

function say(text: string) {
  drawDoug();
  if (line) line.textContent = text;
}

/** The cover's buttons: label and what it does; the first is the main one. */
function buttons(list: [string, () => void][]) {
  if (!acts) return;
  const now = list.map(([label]) => label).join("|");
  if (acts.dataset.now === now) return;
  acts.dataset.now = now;
  acts.replaceChildren(
    ...list.map(([label, run]) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.addEventListener("click", run);
      return button;
    }),
  );
}

/**
 * The wait's time from 10 s, and once it takes longer than expected (30 s starting, 2 minutes updating), that line
 * with Copy details.
 */
function tick() {
  const word = aside && performance.now() < aside.until ? aside.text : null;
  if (!waitSince) {
    if (time) time.textContent = word ?? "";
    return;
  }
  if (word) {
    if (time) time.textContent = word;
    return;
  }
  const ms = performance.now() - waitSince.at;
  const clock = stepClock(ms, waitSince.state === "migrating" ? UPDATE_SLOW_MS : STEP_SLOW_MS);
  if (time)
    time.textContent = clock.slow ? `${strings.here.slow} · ${elapsedClock(ms)}` : clock.time ? elapsedClock(ms) : "";
  buttons(clock.slow ? [[words.copy, copyDiagnostics]] : []);
}

/** Shown again (cover.rs `show`): the Doug at ease again, nothing is said yet. */
function shown() {
  shownAt = performance.now();
  // Shown again over a page already open (a reload): the logo is there at once, no second opening.
  playFrom = shownAt;
  exitAt = null;
  skipIntro = true;
  play();
  unreachable = false;
  waitSince = null;
  stuckSteps = 0;
  say("");
  tick();
  buttons([]);
  root?.removeAttribute("data-fading");
  startTimers();
  void check();
}

/** On its way out (cover.rs `hide`): the tile lifts and goes, the stage thins into the site. */
function fade() {
  root?.setAttribute("data-fading", "");
  stopTimers();
  exitAt = performance.now();
  play();
}

const w = window as { __coverShown?: () => void; __coverFade?: () => void };
w.__coverShown = shown;
w.__coverFade = fade;

/** The server the main window opens (servers.json, through Rust); DougBot before one is chosen. */
const currentServer = () =>
  invoke<string | null>("cover_server").then(
    (s) => s ?? SITE_URL,
    () => SITE_URL,
  );

/** Whether the server answers at all (any answer: the cover can't read it, only that it came). */
async function reachable(server: string): Promise<boolean> {
  if (!navigator.onLine) return false;
  try {
    await fetch(`${server}/api/health`, { mode: "no-cors", cache: "no-store" });
    return true;
  } catch {
    return false;
  }
}

/** Why the page isn't there: no internet, or this server; on Tailscale, the likely reason too. */
function unreachableText(server: string): string {
  if (!navigator.onLine) return words.offline;
  const text = fillIn(words.unreachable, { host: serverHost(server) });
  return isTailnet(server) ? `${text} ${fillIn(words.tailnet, { device })}` : text;
}

const localStatus = () => invoke<LocalServerStatus>("local_server_status").catch(() => null);

/**
 * Copy details: the server here's diagnostics over it, the window's own story (its log) over any other server.
 * "Copied" or that it couldn't shows in the time's place, never over what the cover explains.
 */
const copyDiagnostics = () =>
  void invoke<string>(overHere ? "local_server_diagnostics" : "cover_details")
    .then((text) => navigator.clipboard.writeText(text))
    .then(
      () => sayAside(words.copied),
      () => sayAside(words.copyFailed),
    );

/** Another server of the app's list than the one open (and the server here), to open instead. */
async function otherServer(status: LocalServerStatus | null): Promise<string | null> {
  const list = await invoke<{ current: string | null; servers: string[] }>("servers_get").catch(() => null);
  if (!list) return null;
  return list.servers.find((s) => s !== list.current && !(status && isHereServer(status, s))) ?? null;
}
// DougBot: the cloud server is named after the product.
const serverName = (server: string) => (server === CLOUD_SERVER ? "DougBot" : serverHost(server));
const openServer = (server: string) => void invoke("server_choose", { server }).catch(() => {});

/** "Use only on this Mac": reach off, said while it takes and when it didn't work. */
function useOnlyHere() {
  say(fillIn(words.onlyHereWorking, { device }));
  buttons([]);
  void invoke<{ ok: boolean }>("local_server_reach", { on: false })
    .then(
      (r) => r.ok,
      () => false,
    )
    .then((ok) => {
      if (ok) return;
      say(fillIn(words.onlyHereFailed, { device }));
      buttons([
        [words.retry, useOnlyHere],
        [words.copy, copyDiagnostics],
      ]);
    });
}

/** The server here's state on the cover, with what fixes it. */
function showHere(
  state: NonNullable<ReturnType<typeof coverHere>>,
  tailnet: Tailnet | null,
  status: LocalServerStatus,
  other: string | null,
) {
  const start = () => void invoke("local_server_start").catch(() => {});
  const fill = (text: string) => fillIn(text, { device });
  if (state === "starting" || state === "migrating") {
    if (waitSince?.state !== state) waitSince = { state, at: performance.now() };
    say(fill(state === "starting" ? words.starting : words.migrating));
    tick();
    return;
  }
  waitSince = null;
  tick();
  if (state === "stopped") {
    // Stopped to stay stopped (Stop): until when, Start now, and another server of the list meanwhile.
    const until = status.held && status.heldUntil ? clockTime(status.heldUntil) : null;
    say(
      until ? fillIn(words.heldUntil, { device, time: until }) : status.held ? fill(words.held) : fill(words.stopped),
    );
    buttons([
      [status.held ? words.startNow : words.start, start],
      ...(other
        ? ([[fillIn(words.openOther, { server: serverName(other) }), () => openServer(other)]] as [
            string,
            () => void,
          ][])
        : []),
    ]);
  } else if (state === "failing") {
    say(fill(words.failing));
    buttons([
      [words.retry, start],
      [words.copy, copyDiagnostics],
    ]);
  } else {
    const onlyHere: [string, () => void] = [fill(words.onlyHere), useOnlyHere];
    const next = coverTailnet(platform, tailnet);
    if (next === "openTailscale") {
      say(fill(words.tailnetOff));
      buttons([[words.openTailscale, () => void invoke("tailscale_open", { page: "app" }).catch(() => {})], onlyHere]);
    } else {
      say(`${fill(words.tailnetOff)} ${words[next]}`);
      buttons([onlyHere]);
    }
  }
}

async function check() {
  if (document.visibilityState !== "visible" || root?.hasAttribute("data-fading")) return;
  const waited = performance.now() - shownAt;
  const server = await currentServer();
  const here = await localStatus();
  overHere = !!here && isHereServer(here, server);
  if (here && overHere) {
    const answered = here.phase === "running" && (await reachable(server));
    const state = coverHere(here, server, answered);
    if (state) {
      hereWaiting = true;
      unreachable = state === "stopped" || state === "failing" || state === "tailnetOff";
      const tailnet = state === "tailnetOff" ? await invoke<Tailnet>("tailscale_status").catch(() => null) : null;
      const other = state === "stopped" ? await otherServer(here) : null;
      showHere(state, tailnet, here, other);
      return;
    }
    if (hereWaiting) {
      // Up now: the page loads again; the cover stays until it painted.
      hereWaiting = false;
      shown();
      void invoke("cover_retry").catch(() => {});
      return;
    }
  }
  if (waited < CHECK_MS) return;
  if (!(await reachable(server))) {
    unreachable = true;
    say(unreachableText(server));
    const welcome: [string, () => void] = [
      words.otherServer,
      () => void invoke("show_window", { name: "welcome" }).catch(() => {}),
    ];
    // On Tailscale: connecting it here is the likely fix.
    buttons(
      isTailnet(server)
        ? [[words.openTailscale, () => void invoke("tailscale_open", { page: "app" }).catch(() => {})], welcome]
        : [welcome],
    );
    return;
  }
  if (unreachable) {
    // Back: the site loads again; the cover stays until it painted.
    shown();
    void invoke("cover_retry").catch(() => {});
    return;
  }
  stuck(waited);
}

/** The server answers and the page never painted: load it again, then with the web cache cleared, then say so. */
function stuck(waited: number) {
  const next = stuckAction(waited, stuckSteps);
  if (!next) return;
  stuckSteps = next.step;
  if (next.action !== "say") {
    const why = `not painted after ${Math.round(waited / 1000)} s`;
    void invoke("cover_retry", { fresh: next.action === "fresh", why }).catch(() => {});
    return;
  }
  say(words.stuck);
  buttons([
    [
      words.retry,
      () => {
        shown();
        void invoke("cover_retry", { fresh: true, why: "try again" }).catch(() => {});
      },
    ],
    [words.copy, copyDiagnostics],
    [words.showAnyway, () => void invoke("cover_hide").catch(() => {})],
  ]);
}

/** "15:32": the hour and minute in the person's own way. */
function clockTime(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString(systemLocale(), { hour: "2-digit", minute: "2-digit" });
  } catch {
    return new Date(ms).toLocaleTimeString();
  }
}

startTimers();
