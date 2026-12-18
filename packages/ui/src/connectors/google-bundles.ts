/**
 * The Google Workspace connector's permission bundles, the same for the server and the apps
 * (docs/adr/doug-0099-native-google-workspace.md, addendum 2026-12-17): what each bundle asks Google for, which wider
 * one covers it, what a sign-in that granted some scopes may do, and which bundle a task needs. Pure data and
 * functions: no I/O.
 *
 * A sign-in asks for the least it needs. Reading the agenda asks `calendar.readonly`, never the whole calendar;
 * reading mail asks `gmail.readonly`, never `gmail.modify` and `gmail.send`. The wider bundle is asked for only when
 * the person picks it or a task needs it, and Google's incremental consent (`include_granted_scopes`) adds it to what
 * the sign-in already had.
 */

const G = "https://www.googleapis.com/auth/";

export const GOOGLE_SCOPES = {
  calendar: `${G}calendar`,
  calendarRead: `${G}calendar.readonly`,
  drive: `${G}drive`,
  driveFile: `${G}drive.file`,
  gmailRead: `${G}gmail.readonly`,
  gmailModify: `${G}gmail.modify`,
  gmailCompose: `${G}gmail.compose`,
  gmailSend: `${G}gmail.send`,
} as const;

/** Every bundle, in the order the apps show them: per area, the narrow one first. */
export const GOOGLE_BUNDLE_ORDER = ["calendar_read", "calendar", "drive_file", "drive", "gmail_read", "gmail"] as const;
export type GoogleBundleId = (typeof GOOGLE_BUNDLE_ORDER)[number];

/** The scopes Google is asked for, by bundle. */
export const GOOGLE_BUNDLE_SCOPES: Record<GoogleBundleId, readonly string[]> = {
  calendar_read: [GOOGLE_SCOPES.calendarRead],
  calendar: [GOOGLE_SCOPES.calendar],
  drive_file: [GOOGLE_SCOPES.driveFile],
  drive: [GOOGLE_SCOPES.drive],
  gmail_read: [GOOGLE_SCOPES.gmailRead],
  gmail: [GOOGLE_SCOPES.gmailModify, GOOGLE_SCOPES.gmailCompose, GOOGLE_SCOPES.gmailSend],
};

/** The narrower bundle a wider one also gives: the whole calendar reads it, the whole Drive has the app's files. */
export const GOOGLE_BUNDLE_COVERS: Partial<Record<GoogleBundleId, GoogleBundleId>> = {
  calendar: "calendar_read",
  drive: "drive_file",
  gmail: "gmail_read",
};

/** The area a bundle belongs to: one bundle per area is picked, the wider one replacing the narrower. */
export const GOOGLE_BUNDLE_AREA: Record<GoogleBundleId, "calendar" | "drive" | "gmail"> = {
  calendar_read: "calendar",
  calendar: "calendar",
  drive_file: "drive",
  drive: "drive",
  gmail_read: "gmail",
  gmail: "gmail",
};

/**
 * What the connector's access scopes (the catalog's `calendar.read`, `gmail.write`…) need of the sign-in: any one of
 * these Google scopes. Reading takes the read-only scope or the full one; writing only the full one.
 */
export const GOOGLE_ACCESS_SCOPES: Record<string, readonly string[]> = {
  "calendar.read": [GOOGLE_SCOPES.calendar, GOOGLE_SCOPES.calendarRead],
  "calendar.write": [GOOGLE_SCOPES.calendar],
  "drive.read": [GOOGLE_SCOPES.drive, GOOGLE_SCOPES.driveFile],
  "drive.write": [GOOGLE_SCOPES.drive, GOOGLE_SCOPES.driveFile],
  "gmail.read": [GOOGLE_SCOPES.gmailModify, GOOGLE_SCOPES.gmailRead],
  "gmail.write": [GOOGLE_SCOPES.gmailModify, GOOGLE_SCOPES.gmailCompose, GOOGLE_SCOPES.gmailSend],
};

/** The bundle each access scope is granted by, narrowest first (Drive's whole bundle where the server offers it). */
const ACCESS_BUNDLES: Record<string, readonly GoogleBundleId[]> = {
  "calendar.read": ["calendar_read", "calendar"],
  "calendar.write": ["calendar"],
  "drive.read": ["drive", "drive_file"],
  "drive.write": ["drive", "drive_file"],
  "gmail.read": ["gmail_read", "gmail"],
  "gmail.write": ["gmail"],
};

export const GOOGLE_ACCESS = Object.keys(ACCESS_BUNDLES);

export const isGoogleBundle = (b: string): b is GoogleBundleId =>
  (GOOGLE_BUNDLE_ORDER as readonly string[]).includes(b);

const scopeSet = (scopes: Iterable<string> | string) =>
  new Set(typeof scopes === "string" ? scopes.split(/[\s,]+/).filter(Boolean) : scopes);

/**
 * The bundles a sign-in with these Google scopes has, the narrower ones a wider one covers included (a sign-in with
 * the whole calendar has `calendar_read` too).
 */
export function grantedGoogleBundles(scopes: Iterable<string> | string): GoogleBundleId[] {
  const have = scopeSet(scopes);
  const out = new Set<GoogleBundleId>();
  for (const b of GOOGLE_BUNDLE_ORDER) {
    if (!GOOGLE_BUNDLE_SCOPES[b].every((s) => have.has(s))) continue;
    out.add(b);
    const narrower = GOOGLE_BUNDLE_COVERS[b];
    if (narrower) out.add(narrower);
  }
  return GOOGLE_BUNDLE_ORDER.filter((b) => out.has(b));
}

/** Whether `granted` bundles give every one of `wanted` (itself, or a wider bundle that covers it). */
export function googleBundlesCover(granted: readonly string[], wanted: readonly string[]): boolean {
  const have = new Set(granted);
  for (const b of granted) {
    const narrower = isGoogleBundle(b) ? GOOGLE_BUNDLE_COVERS[b] : undefined;
    if (narrower) have.add(narrower);
  }
  return wanted.every((b) => have.has(b));
}

/** Whether a sign-in with these Google scopes may do what an access scope (`calendar.read`…) needs. */
export function googleAccessAllowed(access: string, scopes: Iterable<string> | string): boolean {
  const need = GOOGLE_ACCESS_SCOPES[access];
  if (!need) return true;
  const have = scopeSet(scopes);
  return need.some((s) => have.has(s));
}

/**
 * The bundles to ask for so a sign-in may do every one of `access` (`gmail.read`, `calendar.write`…), among the ones
 * the server offers: the narrowest that gives each. Null when one of them isn't offered here.
 */
export function bundlesForAccess(access: readonly string[], offered: readonly string[]): GoogleBundleId[] | null {
  const out = new Set<GoogleBundleId>();
  for (const a of access) {
    const pick = (ACCESS_BUNDLES[a] ?? []).find((b) => offered.includes(b));
    if (!pick) return null;
    out.add(pick);
  }
  return GOOGLE_BUNDLE_ORDER.filter((b) => out.has(b));
}

/**
 * The offered bundles with each wider one's narrower bundle added (an operator who offers the whole calendar offers
 * reading it alone too), in display order.
 */
export function offeredGoogleBundles(configured: readonly string[]): GoogleBundleId[] {
  const out = new Set<GoogleBundleId>();
  for (const b of configured) {
    if (!isGoogleBundle(b)) continue;
    out.add(b);
    const narrower = GOOGLE_BUNDLE_COVERS[b];
    if (narrower && b !== "drive") out.add(narrower);
  }
  return GOOGLE_BUNDLE_ORDER.filter((b) => out.has(b));
}

/** What a sign-in starts with when nobody picked anything and no task asked for more: the agenda, read only. */
export function defaultGoogleBundles(offered: readonly string[]): GoogleBundleId[] {
  const first =
    (["calendar_read", "drive_file", "gmail_read"] as const).find((b) => offered.includes(b)) ??
    GOOGLE_BUNDLE_ORDER.find((b) => offered.includes(b));
  return first ? [first] : [];
}

/**
 * The picker's state after one bundle is switched: one per area, the wider replacing the narrower and back; what the
 * server doesn't offer is dropped.
 */
export function toggleGoogleBundle(
  current: readonly string[],
  bundle: GoogleBundleId,
  on: boolean,
  offered: readonly string[],
): GoogleBundleId[] {
  const next = new Set(current.filter(isGoogleBundle));
  if (on) {
    for (const b of [...next]) if (GOOGLE_BUNDLE_AREA[b] === GOOGLE_BUNDLE_AREA[bundle]) next.delete(b);
    next.add(bundle);
  } else next.delete(bundle);
  return GOOGLE_BUNDLE_ORDER.filter((b) => next.has(b) && offered.includes(b));
}

/**
 * Whether the picker signs Google in with exactly what is ticked (`exact`), so a bundle may be unticked: only on the
 * connection's own Reconectar (`ownReconnect`) and with no agent's card asking. Anywhere else (the gallery's Conectar
 * with a sign-in there already, a card, the meetings hub, a notice) a sign-in only widens what it has
 * (docs/adr/doug-0099-native-google-workspace.md, addendum 2026-12-17).
 */
export function googlePicksExactly(o: { ownReconnect: boolean; asked?: readonly string[] }): boolean {
  return o.ownReconnect && !o.asked?.length;
}

/**
 * Whether switching `bundle` on the picker would leave out something the sign-in already has (`granted`): answering an
 * agent's card or any other flow that widens a sign-in never asks for less, so that box stays as it is. Only the
 * connection's own screen, which may untick one, leaves every box free.
 */
export function googleBundleLocked(
  current: readonly string[],
  bundle: GoogleBundleId,
  granted: readonly string[],
  offered: readonly string[],
): boolean {
  const kept = granted.filter((b) => offered.includes(b));
  if (kept.length === 0) return false;
  const next = toggleGoogleBundle(current, bundle, !current.includes(bundle), offered);
  return !googleBundlesCover(next, kept);
}

/**
 * What the picker opens with: the bundles the sign-in already has (wider ones only, one per area) joined by what a
 * task asked for, or the default when there is neither.
 */
export function initialGoogleBundles(input: {
  offered: readonly string[];
  granted?: readonly string[];
  asked?: readonly string[];
}): GoogleBundleId[] {
  let picked: GoogleBundleId[] = [];
  for (const b of [...(input.granted ?? []), ...(input.asked ?? [])]) {
    if (!isGoogleBundle(b) || !input.offered.includes(b)) continue;
    const area = GOOGLE_BUNDLE_AREA[b];
    const there = picked.find((p) => GOOGLE_BUNDLE_AREA[p] === area);
    // The wider of two in one area stays.
    if (there && (there === b || GOOGLE_BUNDLE_COVERS[there] === b)) continue;
    picked = toggleGoogleBundle(picked, b, true, input.offered);
  }
  return picked.length > 0 ? picked : defaultGoogleBundles(input.offered);
}
