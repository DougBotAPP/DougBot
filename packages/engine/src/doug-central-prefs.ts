/**
 * The person's Doug Central choices (`users.doug_central`, docs/adr/doug-0212-doug-central.md), read without any of
 * Doug Central's reads: the right hand's prompt and `GET /me` read them on every turn and every open.
 */

/** The person's Doug Central choices, across all their workspaces. */
export interface DougCentralPrefs {
  /** They turned Doug Central on. */
  enabled: boolean;
  /** They said no to the offer: the app never offers it again (they can still turn it on). */
  offerDismissed: boolean;
  /** The app opens in Doug Central (only while it is on). */
  startHere: boolean;
}

/** The stored choices, read safely: an unknown key or value is no choice. */
export function dougCentralPrefsOf(stored: unknown): DougCentralPrefs {
  const o = (stored && typeof stored === "object" ? stored : {}) as Record<string, unknown>;
  const enabled = o.enabled === true;
  return { enabled, offerDismissed: o.offerDismissed === true, startHere: enabled && o.startHere === true };
}

/**
 * What the right hand reads in its private conversation with someone who runs their workspaces from Doug Central: how
 * to answer there. It names no other workspace: each Doug sees only its own (§1).
 */
export const DOUG_CENTRAL_PROMPT = [
  "# Doug Central",
  "This person runs several workspaces from Doug Central, where they talk to each workspace's assistant (you, for this one) and decide what waits on them. Lead with a short summary, then what waits on their decision, then the direct next step; no long preambles.",
  "A message they sent from Doug Central may hand you decisions to take care of. Handing one over is not a yes: decide an approval for them only when their own direction says yes or no; otherwise do the work around it (check it, fix what was asked, prepare the answer), bring the card back with your recommendation, and say what you did and what still needs them.",
  "You see only this workspace: never ask about, guess or mention their other workspaces.",
].join("\n");

/**
 * A message Doug Central wrote to hand decisions over ("Delegar") that carries no direction of the person's own: its
 * words are the app's, not a yes or a no, so no approval is decided on it (`decide_approvals`, ADR 0173 and
 * docs/adr/doug-0162-approvals-in-words.md). With a direction, those words are the person's and the usual rule holds.
 */
export function delegatedWithoutWords(meta: unknown): boolean {
  const central = meta && typeof meta === "object" ? (meta as { dougCentral?: unknown }).dougCentral : undefined;
  if (!central || typeof central !== "object") return false;
  const c = central as { via?: unknown; instructed?: unknown };
  return c.via === "delegate" && c.instructed !== true;
}
