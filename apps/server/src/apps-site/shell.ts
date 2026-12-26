import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { HOSTED_APP_FRAME_SANDBOX } from "@dougbot/client/lib/local-app-page";
import { APP_SHELL_CONFIG_ID, type AppShellConfig } from "@dougbot/client/lib/local-app-shell";
import { cachesEnabled } from "@dougbot/engine";

/**
 * A published app's outer page (docs/adr/doug-0191-published-apps.md): ours, the only one with the app's session, and
 * never holding a line of what the agent wrote, which loads in the frame below it.
 */

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch);

/** The outer page runs the build's own files, talks to this origin and frames it. No script written in the page runs. */
export const SHELL_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'self'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

export interface ShellPage {
  config: AppShellConfig;
  title: string;
  description: string | null;
  searchable: boolean;
  url: string;
}

function head({ config, title, description, searchable, url }: ShellPage): string {
  const metas: [string, string, string][] = [["property", "og:type", "website"]];
  // Every other page says nothing of itself, not even that an app is here.
  if (config.app) {
    metas.push(["property", "og:title", title], ["property", "og:url", url]);
    if (description) metas.push(["name", "description", description], ["property", "og:description", description]);
  }
  if (!searchable) metas.push(["name", "robots", "noindex, nofollow"]);
  // "<" alone: nothing in the data can close the block it stands in.
  const json = JSON.stringify(config).replace(/</g, "\\u003c");
  const tags = metas.map(([by, name, content]) => `<meta ${by}="${name}" content="${escapeHtml(content)}">`);
  return `${tags.join("")}<script type="application/json" id="${APP_SHELL_CONFIG_ID}">${json}</script>`;
}

const CSS = `:root{color-scheme:light dark;--bg:#f6f7f4;--ink:#0a0a0a;--soft:#565a52;--line:#dde0d8;--main:#9cfa05}
@media (prefers-color-scheme:dark){:root{--bg:#0c0d0c;--ink:#ededed;--soft:#999;--line:#262626}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;min-height:100dvh;display:flex;background:var(--bg);color:var(--ink);font:16px/1.5 Inter,system-ui,sans-serif}
main{display:flex;flex-direction:column;align-items:flex-start;gap:12px;width:min(100%,460px);margin:auto;padding:24px 16px}
h1{margin:0;font-size:24px;line-height:30px;text-wrap:balance;overflow-wrap:anywhere}
p{margin:0;color:var(--soft)}
a{display:inline-flex;align-items:center;height:40px;padding:0 16px;border-radius:12px;background:var(--main);color:#0a0a0a;font-weight:600;text-decoration:none}
a:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
body.framed{flex-direction:column}
body.framed h1{font-size:16px;line-height:24px;padding:8px 16px}
iframe{flex:1;width:100%;border:0}`;

/** A page of ours with one line and at most one way out: no such app, one that is closed, one that isn't theirs. */
export function sitePage(
  locale: string,
  page: { title: string; text: string },
  action?: { href: string; label: string },
): string {
  const button = action ? `<a href="${escapeHtml(action.href)}">${escapeHtml(action.label)}</a>` : "";
  return `<!doctype html><html lang="${escapeHtml(locale)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>${escapeHtml(page.title)}</title><style>${CSS}</style></head><body><main><h1>${escapeHtml(page.title)}</h1><p>${escapeHtml(page.text)}</p>${button}</main></body></html>`;
}

/** Where the build's outer page isn't here: the app still opens, without the bar and what it does. */
function plainShell(page: ShellPage): string {
  const { config, title } = page;
  const { app, base, words, locale } = config;
  const body = app
    ? `<body class="framed"><h1>${escapeHtml(title)}</h1><iframe src="${base}/_doug/frame/${app.releaseN}" title="${escapeHtml(title)}" sandbox="${HOSTED_APP_FRAME_SANDBOX}" allow="fullscreen *; autoplay *; gamepad *" referrerpolicy="no-referrer"></iframe></body>`
    : `<body><main><h1>${escapeHtml(words.gateTitle)}</h1><p>${escapeHtml(config.signIn.email || config.signIn.invite ? words.gateGuests : words.gateTeam)}</p><a href="${base}/_doug/auth/start">${escapeHtml(words.member)}</a></main></body>`;
  return `<!doctype html><html lang="${escapeHtml(locale)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>${head(page)}<style>${CSS}</style></head>${body}</html>`;
}

const SHELL_STAT_TTL_MS = 5_000;
const SHELL_CACHE_MAX = 64;

interface ShellTemplateEntry {
  stamp: string;
  html: string | null;
  checkedAt: number;
}
const shellTemplates = new Map<string, ShellTemplateEntry>();

async function readShellTemplate(webDir: string): Promise<string | null> {
  const now = Date.now();
  const ttl = cachesEnabled() ? SHELL_STAT_TTL_MS : 0;
  const cached = shellTemplates.get(webDir);
  if (cached && ttl > 0 && now - cached.checkedAt < ttl) return cached.html;
  const file = Bun.file(join(webDir, "app-shell.html"));
  if (!(await file.exists())) {
    if (shellTemplates.size >= SHELL_CACHE_MAX && !cached) shellTemplates.clear();
    shellTemplates.set(webDir, { stamp: "", html: null, checkedAt: now });
    return null;
  }
  const stamp = `${file.lastModified}:${file.size}`;
  if (cached && cached.stamp === stamp && cached.html !== null) {
    cached.checkedAt = now;
    return cached.html;
  }
  const html = await file.text();
  if (shellTemplates.size >= SHELL_CACHE_MAX && !cached) shellTemplates.clear();
  shellTemplates.set(webDir, { stamp, html, checkedAt: now });
  return html;
}

/** The built page with this visit's facts in it. */
export async function shellHtml(webDir: string | undefined, page: ShellPage): Promise<string> {
  const template = webDir ? await readShellTemplate(webDir) : null;
  if (template === null) return plainShell(page);
  // Replaced by functions: a `$&` in a title is the title's.
  return template
    .replace(/<html\b[^>]*>/i, () => `<html lang="${escapeHtml(page.config.locale)}">`)
    .replace(/<title>[\s\S]*?<\/title>/i, () => `<title>${escapeHtml(page.title)}</title>${head(page)}`);
}

/**
 * The build files the outer page loads, however deep: the only ones of the web app an app's address serves. Read once
 * per folder, since a running server's build doesn't change.
 */
const closures = new Map<string, Promise<ReadonlySet<string>>>();
export function shellAssets(webDir: string): Promise<ReadonlySet<string>> {
  let found = closures.get(webDir);
  if (!found) {
    found = readShellAssets(webDir).catch(() => new Set<string>());
    closures.set(webDir, found);
  }
  return found;
}
async function readShellAssets(webDir: string): Promise<Set<string>> {
  const all = new Set(await readdir(join(webDir, "assets")));
  const kept = new Set<string>();
  const read = async (path: string) => {
    for (const [name] of (await Bun.file(path).text()).matchAll(/[\w.-]+\.(?:js|css|woff2|svg|png)\b/g)) {
      if (!all.has(name) || kept.has(name)) continue;
      kept.add(name);
      if (/\.(?:js|css)$/.test(name)) await read(join(webDir, "assets", name));
    }
  };
  await read(join(webDir, "app-shell.html"));
  return kept;
}
