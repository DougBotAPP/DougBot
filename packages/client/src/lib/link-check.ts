/**
 * "Na pele do cliente": before a message with links goes, they can be opened as whoever reads it would
 * (`POST …/channels/{channelId}/links/check`, `packages/engine/src/link-check.ts`): a file of this workspace by the
 * app's own rules for the others in the conversation, any other link with none of the author's sign-ins, through the
 * server's public-address guard. Links to this server's own files are checked as soon as they are typed (nothing
 * leaves the server); outside links only when the person asks, so typing a link never visits it on its own.
 */

import { driveFileOf, type LinkCheck, type LinkVerdict } from "@dougbot/tokens/message-links";
import type { TFunction } from "i18next";

export {
  LINKS_CHECKED,
  type LinkCheck,
  type LinkVerdict,
  linksToCheck as draftLinks,
} from "@dougbot/tokens/message-links";

export const isOwnFileLink = (url: string, origin: string | null | undefined) => driveFileOf(url, origin) !== null;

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

/** A positive receipt needs a positive answer for every draft link, including the ones checked automatically. */
export function linkNotice(
  t: TFunction,
  state: {
    links: string[];
    results: LinkCheck[];
    pending: string[];
    checking: boolean;
    failed: boolean;
  },
) {
  const { links, results, pending, checking, failed } = state;
  if (!links.length) return null;
  const issue = linkTrouble(results)[0] ?? results.find((c) => c.verdict === "unchecked");
  const open = !issue && links.every((url) => results.some((c) => c.url === url && c.verdict === "open"));
  if (!issue && !open && !pending.length) return null;
  const words = issue
    ? linkLine(t, issue)
    : checking
      ? t("promiseCheck.links.checking")
      : failed
        ? t("promiseCheck.links.failed")
        : open
          ? t("promiseCheck.links.allOpen", { count: links.length })
          : null;
  const action =
    !pending.length || checking
      ? null
      : failed
        ? t("promiseCheck.links.retry")
        : t("promiseCheck.links.test", { count: pending.length });
  return { words, action, open, issue };
}

function linkLine(t: TFunction, c: LinkCheck) {
  const site = linkLabel(c.url);
  if (c.verdict === "asks_access" && c.blocked) return t("promiseCheck.links.blocked", { count: c.blocked });
  if (c.verdict === "asks_access") return t("promiseCheck.links.asksAccess", { site });
  if (c.verdict === "broken") return t("promiseCheck.links.broken", { site });
  return t("promiseCheck.links.unchecked", { site });
}
