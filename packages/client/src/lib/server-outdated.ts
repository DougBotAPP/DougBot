import { appDocsUrl } from "@dougbot/i18n/docs";
import type { ServerUpdate, ServerUpdateNotice, UpdateHowTo } from "../api/types";

/**
 * The outdated server's notice (docs/adr/doug-0071-outdated-server-notice.md), the same in every app: shown to who
 * owns or configures a workspace while `GET /me` says a newer server is out. Hidden, it stays hidden only until the
 * app loads again, and only for that newer version: it comes back until the server is updated.
 */

/** A version as people read it: its name when it has one, else the commit's first 7 characters. */
export function versionLabel(v: { version: string | null; commit: string | null }): string | null {
  return v.version ?? (v.commit ? v.commit.slice(0, 7) : null);
}

const LATEST_DATE_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function latestDateFormatter(locale: string): Intl.DateTimeFormat {
  let formatter = LATEST_DATE_FORMATTERS.get(locale);
  if (!formatter) {
    if (LATEST_DATE_FORMATTERS.size >= 16) LATEST_DATE_FORMATTERS.clear();
    formatter = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric" });
    LATEST_DATE_FORMATTERS.set(locale, formatter);
  }
  return formatter;
}

/** The newest server's label, with its date when it says one (`2026.11.27.1`, `a1b2c3d · 27 Nov 2026`). */
export function latestLabel(notice: ServerUpdateNotice, locale: string): string {
  const name = versionLabel(notice.latest) ?? notice.latest.commit.slice(0, 7);
  if (notice.latest.version || !notice.latest.date) return name;
  const date = new Date(notice.latest.date);
  if (Number.isNaN(date.getTime())) return name;
  return `${name} · ${latestDateFormatter(locale).format(date)}`;
}

/** What hides the notice of one newer version until the app loads again. */
export function hiddenKey(notice: ServerUpdateNotice) {
  return `doug.serverOutdated.hidden.${notice.latest.commit}`;
}

/** The words over the command as plain text, for a phone's system alert, which draws no code (the web draws it). */
export const plainRunWords = (words: string) => words.replaceAll("`", "");

/** A docker-compose install updated as DougBot's guide says: for a server too old to say how itself. */
export const COMPOSE_HOW_TO: UpdateHowTo = {
  // `UPDATE_COMMAND` of the engine: it finds the install's folder by itself.
  command:
    'cd "$(docker ps -a -f label=com.docker.compose.service=dougbot --format \'{{.Label "com.docker.compose.project.working_dir"}}\' | head -1)" && docker compose pull && docker compose up -d',
  guideUrl: appDocsUrl("install-on-a-server", "upgrades"),
};

/**
 * How to update this server by hand: as the daily notice says it, else as the answer about the published image does
 * (that one reaches the app first), else the guide's: the app is often newer than the server it asks.
 */
export function howToUpdate(
  notice: ServerUpdateNotice | null | undefined,
  update: ServerUpdate | null | undefined,
): UpdateHowTo {
  return notice?.howTo ?? update?.howTo ?? COMPOSE_HOW_TO;
}

type HowToKey =
  | "serverOutdated.dialogTitle"
  | "serverOutdated.run"
  | "serverOutdated.runPinned"
  | "serverOutdated.kept";

/** "Como atualizar" as a phone's system alert: the web dialog's words, command and guide. */
export function howToAlert(t: (key: HowToKey) => string, howTo: UpdateHowTo) {
  const run = plainRunWords(t(howTo.pinned ? "serverOutdated.runPinned" : "serverOutdated.run"));
  return {
    title: t("serverOutdated.dialogTitle"),
    message: [run, howTo.command, t("serverOutdated.kept")].join("\n\n"),
    guideUrl: howTo.guideUrl || null,
  };
}

/** Whether the machine's updater is live and can trigger (or is tracking) a one-click server update. */
export function canOneClickServerUpdate(update: ServerUpdate | null | undefined): boolean {
  if (!update?.updater) return false;
  return update.available || update.state === "requested" || update.state === "updating" || update.state === "failed";
}

/** Whether a server update has been requested or is currently running. */
export function isServerUpdateBusy(update: ServerUpdate | null | undefined): boolean {
  return update?.state === "requested" || update?.state === "updating";
}

export type ServerUpdatePhase = "idle" | "requested" | "updating" | "reconnecting" | "done" | "failed";

/**
 * Live UI phase for an in-app server update across polling, container restart disconnects (`reconnecting`) and
 * recovery on the new version (`done`). Shared between desktop/web and mobile so every platform tracks updates
 * identically.
 */
export function resolveServerUpdatePhase(input: {
  update: ServerUpdate | null | undefined;
  /** True once this session triggered an update or observed `requested`/`updating`. */
  watching: boolean;
  /** The server's commit before the update began (null when unknown). */
  startedFromCommit?: string | null;
  /** True when the latest status poll failed (e.g. network error / 502 while the container restarts). */
  pollError: boolean;
  /** True while `POST /api/app/server-update` is in flight. */
  requestPending?: boolean;
  /** True when `POST /api/app/server-update` failed. */
  requestError?: boolean;
}): ServerUpdatePhase {
  const { update, watching, startedFromCommit, pollError, requestPending, requestError } = input;
  if (requestPending) return "requested";
  if (requestError && !watching) return "failed";
  if (watching && pollError) return "reconnecting";
  if (update?.state === "failed") return "failed";
  if (watching) {
    if (update?.state === "done") return "done";
    const commitChanged = Boolean(startedFromCommit && update?.current && update.current !== startedFromCommit);
    if (update && (!update.available || commitChanged) && update.state !== "requested" && update.state !== "updating") {
      return "done";
    }
    if (commitChanged && update?.available === false) return "done";
  }
  if (update?.state === "updating") return "updating";
  if (update?.state === "requested") return "requested";
  if (requestError) return "failed";
  return "idle";
}
