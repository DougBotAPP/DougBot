import type { Database } from "@dougbot/db";
import { driveFileOf, LINKS_CHECKED, type LinkCheck, type LinkVerdict } from "@dougbot/tokens/message-links";
import { blockedFileRecipients } from "./artifacts";
import { cachesEnabled } from "./cache";
import { requireChannelAccess } from "./channels";
import { publicHttpsFetch } from "./net-guard";

/**
 * "Na pele do cliente": the links of a message about to go, opened as whoever reads it would, before it is sent.
 *
 * - A link to a file of this workspace is checked by the app's own rule (`blockedFileRecipients`)
 *   for each other person of the conversation: nothing leaves the server.
 * - Any other link is asked for with no cookie, no session and no key of the author's, through `publicHttpsFetch`: https
 *   only, every address the name resolves to public (never a private network, loopback or a cloud's metadata), the
 *   socket pinned to one of them, each redirect checked the same way, the time and the size capped. What comes back
 *   says whether the page opens, asks to sign in or for access, or isn't there.
 *
 * Nothing here is sent anywhere else, and a link that can't be checked says so (`unchecked`), never "open".
 */

export { driveFileOf, type LinkCheck, type LinkVerdict, linksToCheck } from "@dougbot/tokens/message-links";

export const LINK_CHECK_LIMITS = {
  /** Links checked per message. */
  urls: LINKS_CHECKED,
  /** Redirects followed, each checked like the first address. */
  hops: 4,
  timeoutMs: 5_000,
  /** What of a page is read to tell a sign-in wall. */
  bodyBytes: 64 * 1024,
  /** How long an answer is kept, per server process. */
  cacheMs: 10 * 60_000,
  cacheEntries: 500,
} as const;

/** Where a redirect to sign in goes: the big identity providers and any path that reads as a sign-in. */
const SIGN_IN_HOSTS =
  /(^|\.)(accounts\.google\.com|login\.microsoftonline\.com|login\.live\.com|appleid\.apple\.com|auth0\.com|okta\.com|login\.salesforce\.com)$/i;
const SIGN_IN_PATH =
  /\/(login|signin|sign-in|sign_in|log-in|auth|sso|servicelogin|session\/new|users\/sign_in)(\/|$|\?)/i;

/** What a page that asks for access says, in the languages people send links in. */
const ASKS_ACCESS_WORDS = [
  /request access/i,
  /you need (permission|access)/i,
  /ask for access/i,
  /access denied/i,
  /sign in to (continue|view|access)/i,
  /log ?in to (continue|view)/i,
  /solicitar acesso/i,
  /pedir acesso/i,
  /voc[eê] precisa de (permiss[aã]o|acesso)/i,
  /fa[cç]a login para/i,
  /acesso negado/i,
  /solicitar permiso/i,
  /necesitas (permiso|acceso)/i,
];

/** Whether a sign-in address: a known provider's or a path that reads as one. */
export function isSignInAddress(raw: string): boolean {
  try {
    const url = new URL(raw);
    return SIGN_IN_HOSTS.test(url.hostname) || SIGN_IN_PATH.test(`${url.pathname}${url.search ? "?" : ""}`);
  } catch {
    return false;
  }
}

/** One answer read as a verdict: a status, where it redirects to, and the first bytes of the page. */
export function classifyLinkAnswer(answer: {
  status: number;
  location?: string | null;
  body?: string;
}): LinkVerdict | "redirect" {
  const { status } = answer;
  if (status === 401 || status === 403 || status === 407) return "asks_access";
  if (status === 404 || status === 410) return "broken";
  if (status >= 300 && status < 400) {
    if (!answer.location) return "unchecked";
    return isSignInAddress(answer.location) ? "asks_access" : "redirect";
  }
  if (status >= 200 && status < 300) {
    const body = answer.body ?? "";
    const passwordField = /<input[^>]+type=["']?password/i.test(body);
    if (passwordField || ASKS_ACCESS_WORDS.some((w) => w.test(body))) return "asks_access";
    return "open";
  }
  return "unchecked";
}

const answers = new Map<string, { verdict: LinkVerdict; at: number }>();

function remembered(url: string, now: number): LinkVerdict | null {
  if (!cachesEnabled()) return null;
  const hit = answers.get(url);
  return hit && now - hit.at < LINK_CHECK_LIMITS.cacheMs ? hit.verdict : null;
}

function remember(url: string, verdict: LinkVerdict, now: number) {
  if (!cachesEnabled() || verdict === "unchecked") return;
  if (answers.size >= LINK_CHECK_LIMITS.cacheEntries) answers.delete(answers.keys().next().value as string);
  answers.set(url, { verdict, at: now });
}

async function firstBytes(res: Response, max: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < max) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return new TextDecoder().decode(Buffer.concat(chunks, Math.min(total, max)));
}

/** One outside link, opened as a stranger would: no cookie, no key, each hop through the public-address guard. */
export async function openAsStranger(raw: string, open: typeof fetch): Promise<LinkVerdict> {
  try {
    let at = new URL(raw);
    for (let hop = 0; hop <= LINK_CHECK_LIMITS.hops && at.protocol === "https:"; hop++) {
      const res = await open(at.toString(), {
        method: "GET",
        redirect: "manual",
        headers: { accept: "text/html,*/*;q=0.5", "user-agent": "DougBot link check" },
        signal: AbortSignal.timeout(LINK_CHECK_LIMITS.timeoutMs),
      });
      const isPage = res.ok && res.headers.get("content-type")?.toLowerCase().includes("html");
      const body = isPage ? await firstBytes(res, LINK_CHECK_LIMITS.bodyBytes) : "";
      if (!isPage) await res.body?.cancel().catch(() => undefined);
      const location = res.headers.get("location");
      const next = location && res.status >= 300 && res.status < 400 ? new URL(location, at) : null;
      const verdict = classifyLinkAnswer({ status: res.status, location: next?.href, body });
      if (verdict !== "redirect") return verdict;
      if (!next) return "unchecked";
      at = next;
    }
  } catch {
    // Refused address, bad redirect or interrupted response. Keep the other links' results.
    return "unchecked";
  }
  return "unchecked";
}

export interface LinkCheckDeps {
  db: Database;
  /** This server's address: links to its own files are checked by its rules, never fetched. */
  publicUrl?: string;
  /** Tests: a fake web. Default: `publicHttpsFetch`, the public-address guard on every request. */
  fetch?: typeof fetch;
  now?: () => number;
}

/**
 * The links of `text` as the others in that conversation would open them. The caller must be able to read the
 * conversation; a file of this workspace they can't open themselves comes back `unchecked`, never told apart.
 */
export async function checkLinksAsRecipient(
  deps: LinkCheckDeps,
  input: { orgId: string; userId: string; channelId: string; urls: string[] },
): Promise<LinkCheck[]> {
  const { db } = deps;
  const { channel } = await requireChannelAccess(db, input.userId, input.orgId, input.channelId);
  const urls = [...new Set(input.urls)].slice(0, LINK_CHECK_LIMITS.urls);
  const open = deps.fetch ?? publicHttpsFetch();
  const now = deps.now ?? Date.now;
  const files = urls.map((url) => driveFileOf(url, deps.publicUrl));
  const ids = files.flatMap((f) => (f?.orgId === input.orgId ? [f.artifactId] : []));
  const counts = blockedFileRecipients(db, input.orgId, input.userId, channel, ids);
  return Promise.all(
    urls.map(async (url, i): Promise<LinkCheck> => {
      const file = files[i];
      if (file) {
        const blocked = file.orgId === input.orgId ? (await counts).get(file.artifactId) : undefined;
        if (blocked === undefined) return { url, verdict: "unchecked" };
        return blocked > 0 ? { url, verdict: "asks_access", blocked } : { url, verdict: "open" };
      }
      const known = remembered(url, now());
      if (known) return { url, verdict: known };
      const verdict = await openAsStranger(url, open);
      remember(url, verdict, now());
      return { url, verdict };
    }),
  );
}
