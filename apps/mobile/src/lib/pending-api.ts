import { appHeaders, readCookie } from "./auth";
import { serverUrl } from "./server";

/**
 * Requests to routes the redesign's server pieces add (Nova sessão, a person's call request, their own number:
 * docs/adr/doug-0056-redesign-vidro-celular.md) before `@dougbot/client` has them on this branch. Same session and headers as
 * every other call (`createApi`). A server from before them answers 404 or 405: `missing`, so each screen falls back.
 */
export class PendingRouteError extends Error {
  constructor(
    readonly status: number,
    readonly missing: boolean,
  ) {
    super(`request failed (${status})`);
  }
}

export async function pendingRequest<T>(path: string, init: { method?: string; json?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = { ...appHeaders(await readCookie()), Accept: "application/json" };
  if (init.json !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${serverUrl()}${path}`, {
    method: init.method ?? (init.json !== undefined ? "POST" : "GET"),
    headers,
    ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : {}),
  });
  if (!res.ok) throw new PendingRouteError(res.status, res.status === 404 || res.status === 405);
  return (res.status === 204 ? undefined : await res.json()) as T;
}

export const orgPath = (orgId: string) => `/api/app/organizations/${encodeURIComponent(orgId)}`;

/** Whether the server refused it to this person (403: "Nova sessão" where they may only read). */
export const refused = (e: unknown) => e instanceof PendingRouteError && e.status === 403;

/** Whether an error says the server doesn't have the route yet. */
export const routeMissing = (e: unknown) => e instanceof PendingRouteError && e.missing;
