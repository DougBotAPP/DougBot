/**
 * Keeping a file on the phone and saying what happened. No native module here (each caller hands its own), so every
 * way it can end is tested: saved, the share sheet when the phone refuses, or an error the caller explains.
 */

export interface KeepDeps {
  /** Whether the phone saves by itself (`canSaveToDevice`). */
  canSave: () => boolean;
  save: () => Promise<boolean>;
  /** Opens the system's share sheet; throws when there is none. */
  share: () => Promise<void>;
  /** The sheet is about to open: `refused` when the phone was to save the file and didn't. */
  onSheet: (refused: boolean) => void;
  /** iOS asks where to save, so "not saved" there is the person closing it. */
  asksWhere: boolean;
}

/**
 * Saves the file, or opens the share sheet where the phone can't or refuses (Android's Downloads takes at most 32 of
 * one name, and some phones refuse the folder). "canceled" is only ever the person's own choice.
 */
export async function keepOnPhone(deps: KeepDeps): Promise<"saved" | "canceled" | "shared"> {
  const able = deps.canSave();
  if (able) {
    const saved = await deps.save().catch(() => null);
    if (saved) return "saved";
    if (saved === false && deps.asksWhere) return "canceled";
  }
  deps.onSheet(able);
  await deps.share();
  return "shared";
}

export type DownloadProblem = "signIn" | "gone" | "server" | "slow" | "offline" | "space" | "sheetOpen" | "unknown";

/**
 * Why a download failed, from what the phone's downloader says (Android "…response has status: 500", iOS "server
 * returned HTTP 500", OkHttp's and the system's own words) or the API's error.
 */
export function downloadProblem(error: unknown): DownloadProblem {
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  const known = (error as { status?: unknown } | null)?.status;
  const status =
    typeof known === "number" ? known : Number(/(?:status:?|HTTP)\s*(\d{3})\b/i.exec(text)?.[1] ?? Number.NaN);
  if (status === 401 || status === 403) return "signIn";
  if (status === 404 || status === 410) return "gone";
  if (status === 408 || status === 504) return "slow";
  if (status >= 400) return "server";
  if (/ENOSPC|no space|not enough (?:disk )?space/i.test(text)) return "space";
  if (/time(?:d)?[ -]?out/i.test(text)) return "slow";
  if (/another share/i.test(text)) return "sheetOpen";
  if (
    /unable to resolve host|failed to connect|connection|network|offline|internet|unexpected end|stream was reset|EOF|socket|ssl/i.test(
      text,
    )
  )
    return "offline";
  return "unknown";
}

/**
 * The phone's own words, for a reason nobody foresaw: the innermost cause of a native call ("Call to function … has
 * been rejected. → Caused by: …"), with no address in it, short enough for a notice.
 */
export function problemDetail(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return (text.split(/Caused by:/i).at(-1) ?? text)
    .replace(/\S+:\/\/\S+/g, "")
    .replace(/^(?:\s*[\w$.]*(?:Exception|Error):)+/, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
}

/** Block a second press even before React renders the busy state. A sheet can
 * outlive the next download, so its completion may release only its own turn. */
export function fileActions<T extends string>(display: (action: T | null) => void) {
  let active = false;
  return async (action: T, work: (release: () => void) => Promise<void>) => {
    if (active) return;
    active = true;
    display(action);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      active = false;
      display(null);
    };
    try {
      await work(release);
    } finally {
      release();
    }
  };
}
