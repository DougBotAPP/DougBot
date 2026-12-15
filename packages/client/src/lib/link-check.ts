/**
 * "Na pele do cliente": before a message with links goes, they can be opened as whoever reads it would
 * (`POST …/channels/{channelId}/links/check`, `packages/engine/src/link-check.ts`): a file of this workspace by the
 * app's own rules for the others in the conversation, any other link with none of the author's sign-ins, through the
 * server's public-address guard. Links to this server's own files are checked as soon as they are typed (nothing
 * leaves the server); outside links only when the person asks, so typing a link never visits it on its own.
 */

export type LinkVerdict = "open" | "asks_access" | "broken" | "unchecked";

export interface LinkCheck {
  url: string;
  verdict: LinkVerdict;
  /** A file here: how many people of the conversation can't open it. */
  blocked?: number;
}

/** The server checks at most this many per message. */
export const LINKS_CHECKED = 5;

/** The links of a draft, in order, each once (http and https), trailing punctuation off. Same rule as the server. */
export function draftLinks(text: string): string[] {
  const found = text.match(/https?:\/\/[^\s<>()"'`]+/gi) ?? [];
  return [...new Set(found.map((u) => u.replace(/[.,;:!?)\]}]+$/, "")))].slice(0, LINKS_CHECKED);
}

/** Whether a link is one of this server's own files (`/org/<org>/drive/<id>`), checked with no outside visit. */
export function isOwnFileLink(url: string, origin: string | null | undefined): boolean {
  if (!origin) return false;
  try {
    const u = new URL(url);
    return u.origin === new URL(origin).origin && /^\/org\/[0-9a-f-]{36}\/drive\/[0-9a-f-]{36}(\/|$)/i.test(u.pathname);
  } catch {
    return false;
  }
}

/** A link's short name for a line: its host, and a file's last path piece when that's all there is. */
export function linkLabel(url: string): string {
  try {
    const u = new URL(url);
    return u.hostname.replace(/^www\./, "");
  } catch {
    return url.slice(0, 40);
  }
}

/** What the line says, worst first: a link that asks for access, then one that isn't there. */
export function linkTrouble(checks: readonly LinkCheck[]): LinkCheck[] {
  const rank: Record<LinkVerdict, number> = { asks_access: 0, broken: 1, unchecked: 2, open: 3 };
  return checks
    .filter((c) => c.verdict === "asks_access" || c.verdict === "broken")
    .sort((a, b) => rank[a.verdict] - rank[b.verdict]);
}
