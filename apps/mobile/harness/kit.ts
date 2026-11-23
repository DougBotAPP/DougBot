/**
 * Helpers the screen harness's fixtures share (harness/README.md): ids shaped like the server's, times relative to now,
 * and the routes' builders. Each area of the app has its own fixtures file under `areas/`.
 */

/** Ids shaped like the server's (review links are read only with uuids). */
export const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const ORG = id(1);
export const ME_ID = "u-ana";
const now = Date.now();
export const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
export const ahead = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
/** Today at h:m (the mockups' clock times), or yesterday when that is still ahead; `daysBack` more days before. */
export const at = (h: number, m: number, daysBack = 0) => {
  const d = new Date(now);
  d.setHours(h, m, 0, 0);
  if (d.getTime() > now) d.setDate(d.getDate() - 1);
  d.setDate(d.getDate() - daysBack);
  return d.toISOString();
};

/** One answer: a method, a path pattern and the body (or a function of the match, the URL and the request's JSON). */
export interface Fixture {
  method: string;
  pattern: RegExp;
  body: unknown | ((m: RegExpMatchArray, url: URL, json: unknown) => unknown);
}

/** A route under the workspace (`/api/app/organizations/{orgId}` + path, a regexp source). */
export const get = (path: string, body: Fixture["body"]): Fixture => ({
  method: "GET",
  pattern: new RegExp(`^/api/app/organizations/[^/]+${path}$`),
  body,
});
/** Any route by its whole path (a regexp source). */
export const fixed = (method: string, path: string, body: Fixture["body"]): Fixture => ({
  method,
  pattern: new RegExp(`^${path}$`),
  body,
});
/** A path segment, captured. */
export const ID = "([^/]+)";
