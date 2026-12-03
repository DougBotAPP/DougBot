import { useMe } from "@dougbot/client";
import { DougBye, DougCarry, DougReady, DougStage, DougTheme, LogoWord } from "@dougbot/ui";
import { SWITCH } from "@dougbot/ui/motion/doug-walk";
import { useRouter } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { keepTypingUnderCurtain } from "@/lib/arrival-typing";
import { type DougMoment, dougMomentNow, endDougMoment, initialOf, subscribeDougMoment } from "@/lib/doug-moments";
import {
  arrivedAt,
  endWorkspaceSwitch,
  orgOfPath,
  SWITCH_NOTE_MS,
  startWorkspaceSwitch,
  subscribeWorkspaceSwitch,
  type WorkspaceSwitchNote,
  workspaceSwitchNow,
} from "@/lib/workspace-switch";

/** The tile's side on these screens. */
const TILE = 96;
/** The curtain stays at least this long, so "Switching workspace" can be read; then the Doug flies home and it goes. */
const SWITCH_MIN_MS = 1100;

/** "…" that fills while it waits. */
const Dots = () => (
  <span className="db-dots" aria-hidden="true">
    <span>.</span>
    <span>.</span>
    <span>.</span>
  </span>
);

/** "Opening <b>name</b>", the name in the line's own words wherever the language puts it. */
function OpeningLine({ name }: { name: string }) {
  const { t } = useTranslation();
  const mark = "\u0001";
  const [before = "", after = ""] = t("sky.opening", { name: mark }).split(mark);
  return (
    <p className="db-boot__line">
      {before}
      <b>{name}</b>
      {after}
    </p>
  );
}

/** The words while a workspace switch goes on. */
function SwitchWords({ name }: { name: string }) {
  const { t } = useTranslation();
  return (
    <div className="db-boot__words">
      <p className="db-boot__title">
        {t("sky.switching")}
        <Dots />
      </p>
      {name ? <OpeningLine name={name} /> : null}
    </div>
  );
}

/**
 * The opening is held while any page loads (`BootSplash`, the routes' pending screen) and played by one curtain at the
 * root (`BootCurtain`), so it outlives the page that held it: when the page is ready the Doug lands on the sidebar's
 * logo (docs/adr/doug-0060-animations.md, addendum 2026-11-30). Where no curtain is mounted (the error screen stands in
 * for the root) `BootSplash` draws the opening itself.
 */
let bootHolds = 0;
let bootHosts = 0;
const bootListeners = new Set<() => void>();
const bootTell = () => {
  for (const l of bootListeners) l();
};
const subscribeBoot = (l: () => void) => {
  bootListeners.add(l);
  return () => bootListeners.delete(l);
};
const bootHeld = () => bootHolds > 0;
const bootHosted = () => bootHosts > 0;

/** The sidebar's logo, where the opening lands. */
const sidebarLogo = () => document.querySelector(".sidebar__brand-logo, .sidebar__assina .ac-logo__mark");

/** The opening's words: the name as he becomes the logo, and the line. */
function OpeningWords() {
  const { t } = useTranslation();
  return (
    <div className="db-boot__words">
      <LogoWord className="db-boot__name" data-late="" aria-hidden="true" />
      <p className="db-boot__line">{t("sky.boot")}</p>
    </div>
  );
}

/**
 * The whole app loading (the workspace's first load, docs/adr/doug-0060-animations.md, addendum 2026-11-29): the Doug
 * walks in, jumps into his tile and becomes the logo, the name under it. With the root's curtain mounted it only holds
 * it; during a workspace switch the switch's curtain says it instead.
 */
export function BootSplash() {
  const note = useSyncExternalStore(subscribeWorkspaceSwitch, workspaceSwitchNow, workspaceSwitchNow);
  const hosted = useSyncExternalStore(subscribeBoot, bootHosted, bootHosted);
  useLayoutEffect(() => {
    bootHolds += 1;
    bootTell();
    return () => {
      bootHolds -= 1;
      bootTell();
    };
  }, []);
  if (hosted) return null;
  return (
    <div className="sky-boot" role="status" aria-live="polite">
      <div className="db-boot__in">
        <DougStage size={TILE} mode={note ? "switch" : "opening"} />
        {note ? <SwitchWords name={note.name} /> : <OpeningWords />}
      </div>
    </div>
  );
}

/** The root's curtain for the opening: shown while a page holds it, it lands on the sidebar's logo when released. */
export function BootCurtain() {
  const held = useSyncExternalStore(subscribeBoot, bootHeld, bootHeld);
  const note = useSyncExternalStore(subscribeWorkspaceSwitch, workspaceSwitchNow, workspaceSwitchNow);
  const [showing, setShowing] = useState(false);
  useLayoutEffect(() => {
    bootHosts += 1;
    bootTell();
    return () => {
      bootHosts -= 1;
      bootTell();
    };
  }, []);
  useEffect(() => {
    if (held && !note) setShowing(true);
  }, [held, note]);
  if (!showing) return null;
  const leaving = !held;
  return (
    <div className="sky-boot db-curtain" data-leaving={leaving || undefined} role="status" aria-live="polite">
      <div className="db-curtain__ground" />
      <div className="db-boot__in">
        <DougStage size={TILE} leaving={leaving} landOn={sidebarLogo} onLeft={() => setShowing(false)} />
        <OpeningWords />
      </div>
    </div>
  );
}

/**
 * The curtain over the app while it moves to another workspace: the Doug walks out of his tile and back in, "Switching
 * workspace…" and the workspace's name. It starts on any move from one workspace to another (and goes on in a page
 * that loaded for one, `resumeWorkspaceSwitch`), and goes once the workspace is there and it showed long enough.
 */
export function WorkspaceSwitch() {
  const router = useRouter();
  const me = useMe().data;
  const note = useSyncExternalStore(subscribeWorkspaceSwitch, workspaceSwitchNow, workspaceSwitchNow);

  // Any move from one workspace to another, from wherever it was asked (menus, shortcuts, notifications).
  useEffect(
    () =>
      router.subscribe("onBeforeNavigate", ({ fromLocation, toLocation }) => {
        const from = fromLocation ? orgOfPath(fromLocation.pathname) : null;
        const to = orgOfPath(toLocation.pathname);
        if (!from || !to || from === to) return;
        startWorkspaceSwitch(me?.organizations.find((o) => o.id === to)?.name ?? "", to);
      }),
    [router, me],
  );

  return note ? <SwitchCurtain key={note.at} note={note} /> : null;
}

function SwitchCurtain({ note }: { note: WorkspaceSwitchNote }) {
  const router = useRouter();
  const [arrived, setArrived] = useState(false);
  const [leaving, setLeaving] = useState(false);

  useEffect(() => {
    const check = (pathname: string | undefined) => {
      if (!pathname) return;
      // A page that loaded for the switch arrived wherever it opened.
      if (arrivedAt(note, pathname) || (note.reloaded && orgOfPath(pathname))) setArrived(true);
      // It ended somewhere else (signed out, an error page): nothing to wait for.
      else if (!orgOfPath(pathname)) setArrived(true);
    };
    if (router.state.status === "idle") check(router.state.resolvedLocation?.pathname);
    const off = router.subscribe("onResolved", ({ toLocation }) => check(toLocation.pathname));
    // A switch that never arrives never keeps the app covered.
    const cap = setTimeout(() => setArrived(true), SWITCH_NOTE_MS);
    return () => {
      off();
      clearTimeout(cap);
    };
  }, [router, note]);

  useEffect(() => {
    if (!arrived || leaving) return;
    const wait = Math.max(0, SWITCH_MIN_MS - (Date.now() - note.at));
    const timer = setTimeout(() => setLeaving(true), wait);
    return () => clearTimeout(timer);
  }, [arrived, leaving, note.at]);

  return (
    <div className="sky-boot db-switch" data-leaving={leaving || undefined} role="status" aria-live="polite">
      <div className="db-boot__in">
        <DougStage
          size={TILE}
          mode="switch"
          from={note.reloaded ? SWITCH.afterLoad : 0}
          leaving={leaving}
          onLeft={endWorkspaceSwitch}
        />
        <SwitchWords name={note.name} />
      </div>
    </div>
  );
}

/**
 * The Doug's moments over the app (docs/adr/doug-0060-animations.md, addendum 2026-11-30): a workspace made (he rises
 * into his tile, which turns into the workspace's icon, with confetti) and signing out (the opening backwards, "See you
 * soon"). Each fades once it has played.
 */
export function DougMoments() {
  const moment = useSyncExternalStore(subscribeDougMoment, dougMomentNow, dougMomentNow);
  if (!moment) return null;
  if (moment.kind === "theme" || moment.kind === "agent") return <MomentFloat key={moment.at} moment={moment} />;
  return <MomentCurtain key={moment.at} moment={moment} />;
}

/**
 * The small moments that float over the page and leave it usable (nothing under them waits): the theme turning, his
 * tile turning with it; an agent made, carried in by him with "<name> joined the team".
 */
function MomentFloat({ moment }: { moment: Extract<DougMoment, { kind: "theme" | "agent" }> }) {
  const { t } = useTranslation();
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(endDougMoment, MOMENT_FADE_MS);
    return () => clearTimeout(timer);
  }, [leaving]);
  const played = () => setLeaving(true);
  return (
    <div className="db-float" data-kind={moment.kind} data-leaving={leaving || undefined} aria-hidden="true">
      {moment.kind === "theme" ? (
        <DougTheme toDark={moment.toDark} onDone={played} />
      ) : (
        <>
          <DougCarry color={moment.color} initial={initialOf(moment.name)} onDone={played} />
          <p className="db-float__words">{t("sky.agentMade", { name: moment.name })}</p>
        </>
      )}
    </div>
  );
}

/** The curtain fades this long after its scene played, then it goes. */
const MOMENT_FADE_MS = 260;

function MomentCurtain({ moment }: { moment: DougMoment }) {
  const { t } = useTranslation();
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(endDougMoment, MOMENT_FADE_MS);
    return () => clearTimeout(timer);
  }, [leaving]);
  const played = () => setLeaving(true);
  // Typing while the new workspace is still covered is kept for its message box (lib/arrival-typing).
  const covers = moment.kind === "ready";
  useEffect(() => (covers ? keepTypingUnderCurtain() : undefined), [covers]);
  return (
    <div className="sky-boot db-switch db-moment" data-leaving={leaving || undefined} role="status" aria-live="polite">
      <div className="db-boot__in">
        {moment.kind === "ready" ? (
          <>
            <DougReady size={TILE} logo={moment.logo} initial={initialOf(moment.name)} onDone={played} />
            <div className="db-boot__words db-moment__words">
              <p className="db-boot__title">{t("sky.ready", { name: moment.name })}</p>
              <p className="db-boot__line">{t("sky.readyLine")}</p>
            </div>
          </>
        ) : (
          <>
            <DougBye size={TILE} onDone={played} />
            <div className="db-boot__words">
              <p className="db-boot__title">{t("sky.bye")}</p>
              <p className="db-boot__line">{t("sky.byeLine")}</p>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
