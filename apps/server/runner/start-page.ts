import {
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { START_FILE } from "@dougbot/adapters/browser-start";
import type { AgentScope, MachineEgress } from "@dougbot/adapters/machine-protocol";
import { countryFlagUrl } from "@dougbot/ui/brand/flags";
import { type AgentUser, agentGid } from "./agent-users";
import CLOCK from "./assets/start/clock.woff2.b64" with { type: "text" };
import DOUG from "./assets/start/doug.svg.txt" with { type: "text" };
import CSS from "./assets/start/start.css.txt" with { type: "text" };
import HTML from "./assets/start/start.html.txt" with { type: "text" };
import JS from "./assets/start/start.js.txt" with { type: "text" };
import { desktopName } from "./desktop-look";
import { SYSTEM_BROWSER_DIR } from "./install-script";
import { pageLocale, START_WORDS } from "./page-words";

export const systemStartPage = (uid: number) => path.join(SYSTEM_BROWSER_DIR, "start", String(uid));
export interface StartPageData {
  locale?: string;
  egress?: MachineEgress | null;
}

const CSS_RESOLVED = CSS.replace("{{CLOCK}}", () => `data:font/woff2;base64,${CLOCK.trim()}`);
const MARK_DATA_URL = `data:image/svg+xml;base64,${Buffer.from(DOUG.trim()).toString("base64")}`;
const STATIC_HTML_PARTS: Record<string, string> = {
  CSS: CSS_RESOLVED,
  JS,
  MARK: MARK_DATA_URL,
};
const HTML_TOKENS = HTML.replace(/\{\{(CSS|JS|MARK)\}\}/g, (_, key: string) => STATIC_HTML_PARTS[key] ?? "").split(
  /(\{\{(?:LANG|DATA)\}\})/,
);
const HTML_FAST_SEGMENTS =
  HTML_TOKENS.length === 5 && HTML_TOKENS[1] === "{{LANG}}" && HTML_TOKENS[3] === "{{DATA}}"
    ? ([HTML_TOKENS[0] ?? "", HTML_TOKENS[2] ?? "", HTML_TOKENS[4] ?? ""] as const)
    : null;

interface PreparedStartPage {
  locale: string;
  json: string;
  mtimeMs: number;
  size: number;
  gid: number | undefined;
}
const MAX_PREPARED_CACHE = 256;
const preparedPages = new Map<string, PreparedStartPage>();

function startPagePayload(agent: Pick<AgentScope, "name" | "handle">, data: StartPageData = {}) {
  const locale = pageLocale(data.locale);
  const json = JSON.stringify({
    name: desktopName(agent),
    locale,
    words: START_WORDS[locale],
    egress: data.egress ?? null,
    flag: countryFlagUrl(data.egress?.country),
  }).replace(/</g, "\\u003c");
  return { locale, json };
}

function renderStartPage(locale: string, json: string): string {
  if (HTML_FAST_SEGMENTS)
    return `${HTML_FAST_SEGMENTS[0]}${locale}${HTML_FAST_SEGMENTS[1]}${json}${HTML_FAST_SEGMENTS[2]}`;
  return HTML_TOKENS.map((token) => (token === "{{LANG}}" ? locale : token === "{{DATA}}" ? json : token)).join("");
}

/**
 * The agent's start page as one file: Chrome opens `file://` pages, where it loads nothing beside them reliably, so
 * its style, script, font, picture and the agent's details are all inside. The details are JSON with `<` escaped, so
 * no name closes the script they sit in. Its language is in the markup, not only set by its script: Chrome judges
 * the page's language from what it loaded, and an `en` page in Portuguese gets the Translate bubble. `notranslate`
 * keeps that bubble off this page alone; real sites still get it.
 */
export function startPageHtml(agent: Pick<AgentScope, "name" | "handle">, data: StartPageData = {}): string {
  const { locale, json } = startPagePayload(agent, data);
  return renderStartPage(locale, json);
}

/**
 * Whether the start page's folder could be someone else's or written by others: not a folder, not this user's, or
 * writable by its group or everyone. Windows reports a mode made up from the read-only attribute alone (0o666 for any
 * ordinary folder) and no owner id, so neither says anything there, where access is in the folder's ACL.
 */
export function unsafeStartFolder(
  st: { isDirectory(): boolean; uid: number; mode: number },
  platform: NodeJS.Platform = process.platform,
  uid: number | undefined = process.getuid?.(),
) {
  if (!st.isDirectory()) return true;
  if (platform === "win32") return false;
  return (uid !== undefined && st.uid !== uid) || (st.mode & 0o022) !== 0;
}

/**
 * Writes the agent's start page (`START_FILE`) in `directory` and returns its path. It holds no credentials. System
 * mode writes it as root outside the agent's writable home, readable by the agent's group alone.
 */
export function prepareStartPage(
  directory: string,
  agent: Pick<AgentScope, "name" | "handle">,
  data: StartPageData = {},
  gid?: number,
) {
  const { locale, json } = startPagePayload(agent, data);
  const dest = path.join(directory, START_FILE);
  const cached = preparedPages.get(directory);
  if (cached && cached.locale === locale && cached.json === json && cached.gid === gid) {
    const dirSt = lstatSync(directory, { throwIfNoEntry: false });
    if (dirSt) {
      if (unsafeStartFolder(dirSt)) throw new Error("Unsafe start page folder");
      if (gid === undefined || (dirSt.gid === gid && (dirSt.mode & 0o777) === 0o750)) {
        const destSt = lstatSync(dest, { throwIfNoEntry: false });
        if (destSt?.isFile() && destSt.mtimeMs === cached.mtimeMs && destSt.size === cached.size) return dest;
      }
    }
  }
  mkdirSync(path.dirname(directory), { recursive: true, mode: 0o755 });
  mkdirSync(directory, { recursive: true, mode: gid === undefined ? 0o755 : 0o750 });
  const st = lstatSync(directory);
  if (unsafeStartFolder(st)) throw new Error("Unsafe start page folder");
  if (gid !== undefined) {
    if (st.gid !== gid) chownSync(directory, 0, gid);
    if ((st.mode & 0o777) !== 0o750) chmodSync(directory, 0o750);
  }
  const html = renderStartPage(locale, json);
  if (!existsSync(dest) || readFileSync(dest, "utf8") !== html) {
    writeFileSync(`${dest}.tmp`, html, { mode: 0o644 });
    renameSync(`${dest}.tmp`, dest);
  }
  const destSt = lstatSync(dest);
  if (!preparedPages.has(directory) && preparedPages.size >= MAX_PREPARED_CACHE) {
    const oldest = preparedPages.keys().next().value;
    if (oldest !== undefined) preparedPages.delete(oldest);
  }
  preparedPages.set(directory, { locale, json, mtimeMs: destSt.mtimeMs, size: destSt.size, gid });
  return dest;
}

const agentGroups = new Map<number, number>();
export function prepareSystemStartPage(
  user: AgentUser,
  agent: Pick<AgentScope, "name" | "handle">,
  data: StartPageData,
) {
  let gid = agentGroups.get(user.uid);
  if (gid === undefined) {
    gid = agentGid(user.user);
    agentGroups.set(user.uid, gid);
  }
  return prepareStartPage(systemStartPage(user.uid), agent, data, gid);
}
