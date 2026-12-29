import type { VideoReview, VideoReviewNote, VideoReviewStatus } from "@dougbot/client";

export { elapsedClock as noteTime, linkedReviewIds as reviewIdsOf } from "@dougbot/client";

/*
 * The phone's Revisor (docs/adr/doug-0007-video-review.md): the rules its screens share, with no React in them.
 */

/** Until the video says otherwise: what the agents render shorts at (the web's default too). */
export const REVIEW_FPS = 25;
/** A version's notes, the whole video's last, the rest by time. */
export function notesOf(notes: VideoReviewNote[], version: number): VideoReviewNote[] {
  return notes
    .filter((n) => n.version === version)
    .sort((a, b) => (a.atMs ?? Number.POSITIVE_INFINITY) - (b.atMs ?? Number.POSITIVE_INFINITY));
}

/** The file of one version (the newest when it isn't listed). */
export function versionFile(review: Pick<VideoReview, "versions" | "artifactId">, version: number): string | null {
  return review.versions.find((v) => v.version === version)?.artifactId ?? review.artifactId;
}

/** Whether the shown version may still take notes and a decision: the newest, while it is in review. */
export const reviewOpen = (review: Pick<VideoReview, "status" | "version">, shown: number) =>
  review.status === "in_review" && shown === review.version;

/** The notes not yet sent on the newest version: "Pedir ajustes" needs one, or a word. */
export const unsentOf = (review: Pick<VideoReview, "notes" | "version">) =>
  review.notes.filter((n) => n.version === review.version && !n.sent).length;

/** A fraction kept on the picture. */
export const fraction = (v: number) => Math.max(0, Math.min(1, v));

/** The picture's box in the room it has: the video's own shape, as wide as it can be and no taller than `maxHeight`. */
export function pictureBox(aspect: number, width: number, maxHeight: number): { width: number; height: number } {
  const a = aspect > 0 && Number.isFinite(aspect) ? aspect : 9 / 16;
  const h = Math.min(width / a, maxHeight);
  return { width: Math.round(h * a), height: Math.round(h) };
}

/** The status chip's look: what waits on the reviewer is amber. */
export const statusTone = (status: VideoReviewStatus): "wait" | "neutral" =>
  status === "in_review" ? "wait" : "neutral";
export const statusIcon = (status: VideoReviewStatus) =>
  status === "in_review" ? "eye" : status === "approved" ? "check" : status === "archived" ? "archive" : "pen";

/** Whether I send this work's next version: I sent it, and it isn't approved or archived (docs/adr/doug-0015-team-work-review.md). */
export const sendsNext = (
  review: { sender?: { id: string } | null; status: VideoReviewStatus },
  meId: string | null,
): boolean =>
  Boolean(meId) && review.sender?.id === meId && review.status !== "approved" && review.status !== "archived";

/**
 * Where "Pedir ajustes" tells the decider the notes go: the agent, the person who sent it from a task (they send the
 * next one from the task), or the person who sent it from Revisão (they send the next one here).
 */
export function changesHintOf(
  review: { sender?: { name: string } | null; taskId?: string | null },
  w: {
    changesHint: string;
    editor: { changesHint: (name: string) => string };
    team: { changesHint: (name: string) => string };
  },
): string {
  if (!review.sender) return w.changesHint;
  return review.taskId ? w.editor.changesHint(review.sender.name) : w.team.changesHint(review.sender.name);
}

/**
 * The most a file sent as a `filePart` (media.ts) may weigh. Its bytes are read whole into the app's memory and copied
 * once more on their way out, so a long video from the library could get the app closed by the system: past this the
 * upload fails as too large (the 413 the server would say) before a byte is read.
 */
export const FILE_PART_MAX_BYTES = 200 * 1024 * 1024;

/** Whether a file of `size` bytes (unknown: the system couldn't say, and the server's limit decides) fits a `filePart`. */
export const fitsFilePart = (size: number | null | undefined) => (size ?? 0) <= FILE_PART_MAX_BYTES;

/**
 * The timeline's pins on the Revisão tab (the redesign's `rev`): one per note at a moment, in time order, placed by
 * its share of the stretch the notes cover (the tab has no video's length; the last note sits at nine tenths), and
 * whether it was already handled. Notes about the whole video have no pin.
 */
export function notePins(
  notes: readonly Pick<VideoReviewNote, "id" | "atMs" | "endMs" | "sent">[],
): { id: string; at: number; sent: boolean }[] {
  const timed = notes.filter((n): n is typeof n & { atMs: number } => n.atMs !== null).sort((a, b) => a.atMs - b.atMs);
  const end = timed.reduce((x, n) => Math.max(x, n.endMs ?? n.atMs, n.atMs), 0);
  if (timed.length === 0) return [];
  const span = end > 0 ? end / 0.9 : 1;
  return timed.map((n) => ({ id: n.id, at: end > 0 ? fraction(n.atMs / span) : 0.5, sent: n.sent }));
}

/** Approved versions expose the primary actions in the footer. Missing slides may still have a ZIP. */
export function downloadDock(
  review: Pick<VideoReview, "version" | "status">,
  version: number,
  file: boolean,
  zip: boolean,
) {
  if (review.status !== "approved" || review.version !== version) return [];
  const actions: ("download" | "photos" | "zip")[] = [];
  if (file) {
    if (!zip) actions.push("photos");
    actions.push("download");
  }
  if (zip) actions.push("zip");
  return actions;
}
