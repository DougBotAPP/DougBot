import { type Database, eq, schema } from "@dougbot/db";
import { appDocsUrl } from "@dougbot/i18n/docs";
import { changesBetween } from "./server-update";

/**
 * Telling a self-hosted server it is outdated (docs/adr/doug-0071-outdated-server-notice.md). DougBot's own site runs
 * the newest server, so it answers `GET /api/server/latest` with what it runs itself; every other server asks it once
 * a day and keeps the answer in `instance_server_update`, which `GET /me` turns into a notice for workspace owners and
 * administrators while the server is older.
 */

/** The one command that updates a docker-compose install, run in its folder (SELF_HOSTING.md, "Updating"). */
export const UPDATE_COMMAND = "docker compose pull && docker compose up -d";

/** On a server held on a version, the same after taking its pin out of .env (`-i.bak` works on Linux and a Mac). */
export const UNPIN_COMMAND = `sed -i.bak '/^DOUGBOT_IMAGE=/d' .env && ${UPDATE_COMMAND}`;

/**
 * Whether `DOUGBOT_IMAGE` holds a version: a digest, a version tag or an image of this machine, which the updater
 * leaves alone (`held` in deploy/updater/update.sh) and `docker compose pull` brings nothing new of.
 */
export function holdsVersion(image: string | undefined) {
  if (!image) return false;
  if (image.includes("@") || !image.includes("/")) return true;
  const tag = image.slice(image.lastIndexOf("/") + 1).split(":")[1];
  return tag !== undefined && tag !== "latest" && tag !== "edge";
}
/** How often a server asks. */
export const SERVER_CHECK_EVERY_MS = 24 * 60 * 60_000;
/** How many changes the answer lists. */
export const LATEST_NOTES = 12;

export type ServerLatest = {
  /** The newest server's version (`APP_VERSION`), null when it doesn't say one. */
  version: string | null;
  /** Its commit (`DOUG_COMMIT`). */
  commit: string;
  /** When that commit was made (`DOUG_BUILT_AT`), null when its image doesn't say. */
  date: string | null;
  /** What changed since the asking server's commit (`from`), newest first; empty without one. */
  notes: string[];
  /** How many commits the asking server is behind, when the source repository says. */
  behind: number | null;
  howTo: { guideUrl: string; command: string };
};

/**
 * The guide's address: the public install page's "Upgrades" section. The source repository can be private, where a
 * link into it is a 404 for whoever isn't invited, so the guide lives on the site, which anyone can open.
 */
export function updateGuideUrl(_sourceUrl?: string) {
  return appDocsUrl("install-on-a-server", "upgrades");
}

const COMMIT = /^[0-9a-f]{7,40}$/;
const sameCommit = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);

/** What DougBot's own site answers: the server it runs. Null when it doesn't know its own commit. */
export async function serverLatest(input: {
  commit: string | undefined;
  version: string | null;
  builtAt: string | undefined;
  sourceUrl: string;
  /** The asking server's commit, for the list of changes. */
  from?: string | undefined;
  fetch?: typeof fetch;
}): Promise<ServerLatest | null> {
  const { commit } = input;
  if (!commit || !COMMIT.test(commit)) return null;
  const from = input.from && COMMIT.test(input.from) && !sameCommit(input.from, commit) ? input.from : null;
  const { behind, changes } = from
    ? await changesBetween(input.sourceUrl, from, commit, input.fetch)
    : { behind: null, changes: [] };
  return {
    version: input.version,
    commit,
    date: input.builtAt ?? null,
    notes: changes.slice(0, LATEST_NOTES),
    behind,
    howTo: { guideUrl: updateGuideUrl(input.sourceUrl), command: UPDATE_COMMAND },
  };
}

type Row = typeof schema.instanceServerUpdate.$inferSelect;

async function storedRow(db: Database): Promise<Row | null> {
  const [row] = await db.select().from(schema.instanceServerUpdate).where(eq(schema.instanceServerUpdate.id, 1));
  return row ?? null;
}

/** Whether the daily check is due: never asked, a day since, or this server changed commit since it asked. */
export async function serverCheckDue(db: Database, commit: string | undefined, now = new Date()) {
  const row = await storedRow(db);
  if (!row?.checkedAt) return true;
  if ((row.checkedFor ?? null) !== (commit ?? null)) return true;
  return now.getTime() - row.checkedAt.getTime() >= SERVER_CHECK_EVERY_MS;
}

const str = (v: unknown, max = 500) => (typeof v === "string" && v.length <= max ? v : null);

/** An answer read defensively: it comes from another server. */
export function readServerLatest(body: unknown): ServerLatest | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const commit = str(b.commit, 40);
  if (!commit || !COMMIT.test(commit)) return null;
  const how = (b.howTo ?? {}) as Record<string, unknown>;
  const guideUrl = str(how.guideUrl, 1000);
  const date = str(b.date, 64);
  return {
    version: str(b.version, 64),
    commit,
    date: date && !Number.isNaN(Date.parse(date)) ? date : null,
    notes: Array.isArray(b.notes)
      ? b.notes.flatMap((n) => (str(n, 300) ? [n as string] : [])).slice(0, LATEST_NOTES)
      : [],
    behind: typeof b.behind === "number" && Number.isInteger(b.behind) ? b.behind : null,
    howTo: {
      guideUrl: guideUrl && /^https:\/\//.test(guideUrl) ? guideUrl : "",
      command: str(how.command, 300) ?? UPDATE_COMMAND,
    },
  };
}

/**
 * Asks `url`'s `/api/server/latest` and keeps the answer. The request carries only this server's commit. A failed
 * request still counts as the day's check, and keeps what an earlier one learned.
 */
export async function checkServerLatest(
  db: Database,
  input: { url: string; commit: string | undefined; fetch?: typeof fetch; now?: Date },
): Promise<"stored" | "failed"> {
  const fetcher = input.fetch ?? fetch;
  const now = input.now ?? new Date();
  const ask = new URL("/api/server/latest", input.url);
  if (input.commit) ask.searchParams.set("from", input.commit);
  let latest: ServerLatest | null = null;
  try {
    const res = await fetcher(ask.toString(), {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.ok) latest = readServerLatest(await res.json());
  } catch {
    latest = null;
  }
  const checked = { checkedAt: now, checkedFor: input.commit ?? null };
  const values = latest
    ? {
        ...checked,
        latestCommit: latest.commit,
        latestVersion: latest.version,
        latestDate: latest.date ? new Date(latest.date) : null,
        notes: latest.notes,
        guideUrl: latest.howTo.guideUrl || null,
        command: latest.howTo.command,
      }
    : checked;
  await db
    .insert(schema.instanceServerUpdate)
    .values({ id: 1, ...values })
    .onConflictDoUpdate({ target: schema.instanceServerUpdate.id, set: values });
  return latest ? "stored" : "failed";
}

export type ServerUpdateNotice = {
  /** This server: its version and commit, as people read it. */
  current: { version: string | null; commit: string | null };
  latest: { version: string | null; commit: string; date: string | null };
  notes: string[];
  howTo: { guideUrl: string; command: string; pinned?: true };
};

/**
 * The notice while this server is older than the newest one it heard of; null when it is the same or newer (both
 * commits' dates say so, `DOUG_BUILT_AT`: an image can be ahead of what DougBot's site runs), or nothing was heard. A
 * server whose image doesn't say its commit (built before images carried it) is older than any that does.
 */
export async function serverUpdateNotice(
  db: Database,
  current: {
    commit: string | undefined;
    version: string | null;
    sourceUrl: string;
    builtAt?: string | undefined;
    /** `DOUGBOT_IMAGE`, which a docker-compose install passes to the app with the rest of .env. */
    image?: string | undefined;
  },
): Promise<ServerUpdateNotice | null> {
  const row = await storedRow(db);
  if (!row?.latestCommit) return null;
  if (current.commit && sameCommit(current.commit, row.latestCommit)) return null;
  if (current.builtAt && row.latestDate && Date.parse(current.builtAt) >= row.latestDate.getTime()) return null;
  // The notes were listed from the commit that asked; after an update to a commit between, they say too much.
  const notes = (row.checkedFor ?? null) === (current.commit ?? null) ? (row.notes ?? []) : [];
  return {
    current: { version: current.version, commit: current.commit ?? null },
    latest: {
      version: row.latestVersion,
      commit: row.latestCommit,
      date: row.latestDate ? row.latestDate.toISOString() : null,
    },
    notes,
    howTo: {
      guideUrl: row.guideUrl ?? updateGuideUrl(current.sourceUrl),
      ...(holdsVersion(current.image)
        ? { command: UNPIN_COMMAND, pinned: true as const }
        : { command: row.command ?? UPDATE_COMMAND }),
    },
  };
}
