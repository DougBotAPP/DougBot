import type { Agent, PanelSession } from "./api";
import { icon } from "./icons";
import { el, t } from "./setup";
import { taskTitle } from "./task-title";

export interface SessionTabInfo {
  tabId: number;
  color: string | null;
}

export interface SessionRowData {
  label: string;
  title: string;
  sub: string;
  here: boolean;
  working: boolean;
  waiting: boolean;
  color: string | null;
}

const MAX_LANG_CACHE = 16;
const sessionTimeFormats = new Map<string, Intl.DateTimeFormat>();
const sessionDateFormats = new Map<string, Intl.DateTimeFormat>();

function cachedSessionFormat(
  cache: Map<string, Intl.DateTimeFormat>,
  lang: string | undefined,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const key = lang ?? "";
  let fmt = cache.get(key);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(lang, options);
    if (cache.size >= MAX_LANG_CACHE) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, fmt);
  }
  return fmt;
}

/** Short local time for today, or day + short month for earlier days. */
export function sessionWhen(at: string, now = new Date()): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  const lang = document.documentElement.lang || undefined;
  const sameDay =
    now.getFullYear() === d.getFullYear() && now.getMonth() === d.getMonth() && now.getDate() === d.getDate();
  return sameDay
    ? cachedSessionFormat(sessionTimeFormats, lang, { hour: "2-digit", minute: "2-digit" }).format(d)
    : cachedSessionFormat(sessionDateFormats, lang, { day: "numeric", month: "short" }).format(d);
}

/**
 * Formats one session row for the extension's sessions menu: clean title (with the full single-line source text kept
 * for hover when truncated) and metadata line (`<agent> · <when or this tab>`).
 */
export function formatSessionRow(
  session: PanelSession,
  opts: {
    agent: Agent | null;
    held?: SessionTabInfo;
    currentRoot: string | null;
    lang: "pt" | "en";
    groupColors: Readonly<Record<string, string>>;
    now?: Date;
  },
): SessionRowData {
  const here = session.id === opts.currentRoot;
  const rawTitle = session.title.replace(/\s+/g, " ").trim();
  const label = taskTitle(session.title, { lang: opts.lang }) || t("sessionUntitled");
  const when = here ? t("sessionHere") : sessionWhen(session.lastAt, opts.now);
  const who = opts.agent?.name ?? t("sessionNoAgent");
  return {
    label,
    title: rawTitle || label,
    sub: when ? `${who} · ${when}` : who,
    here,
    working: session.state === "working",
    waiting: session.state === "waiting",
    color: opts.held?.color ? (opts.groupColors[opts.held.color] ?? null) : null,
  };
}

/** Builds a single menu row element for the extension's sessions menu. */
export function buildSessionMenuRow(
  data: SessionRowData,
  opts: { face?: HTMLElement; onclick: () => void },
): HTMLElement {
  const colorDot = data.color ? el("span", { className: "menu__color" }) : null;
  if (colorDot && data.color) colorDot.style.background = data.color;
  const row = el(
    "button",
    {
      type: "button",
      className: "menu__row menu__row--two menu__row--line",
      role: "menuitemradio",
      title: data.title,
      onclick: opts.onclick,
    },
    ...(opts.face ? [opts.face] : []),
    el(
      "span",
      { className: "menu__text" },
      el(
        "span",
        { className: "menu__label" },
        ...(colorDot ? [colorDot] : []),
        el("span", { className: "menu__line" }, data.label),
      ),
      el("span", { className: "menu__sub" }, data.sub),
    ),
    ...(data.working ? [el("span", { className: "ring ring--s menu__working", title: t("sessionWorking") })] : []),
    ...(data.waiting ? [el("span", { className: "menu__waiting", title: t("sessionWaiting") })] : []),
    ...(data.here ? [icon("check", 16)] : []),
  );
  row.setAttribute("aria-checked", String(data.here));
  return row;
}
