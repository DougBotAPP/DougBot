/**
 * A run's wait on the person opening a site in their own Chrome (`person_browser_open`,
 * docs/adr/doug-0079-person-browser.md, addendum 2026-12-18), kept apart from `open.ts` so the waits and the run hold
 * can name it without importing the tool, the card and the runs (an import cycle).
 */

const PREFIX = "person-browser:";

/** A run's wait on an open request: `person-browser:<request id>`. */
export const browserOpenWaitId = (requestId: string) => `${PREFIX}${requestId}`;

export const isBrowserOpenWaitId = (id: string | null | undefined) => typeof id === "string" && id.startsWith(PREFIX);

/** The request a wait id names, or null. */
export const browserOpenOfWait = (id: string) => (isBrowserOpenWaitId(id) ? id.slice(PREFIX.length) : null);
