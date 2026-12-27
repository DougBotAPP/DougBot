import { type GitProxyDeps, handleGitProxy } from "@dougbot/engine";
import type { OpenAPIHono } from "@hono/zod-openapi";

/**
 * The git proxy for agents' computers (docs/adr/0024-git-proxy.md):
 * `/api/git/{orgId}/{connectionId}/{owner}/{repo}.git/{info/refs|git-upload-pack|git-receive-pack}`.
 * No session cookie: the computer signs in with its own short-lived git
 * credential (HTTP Basic). Bodies are passed through as bytes.
 */
function rawPathname(url: string): string {
  const scheme = url.indexOf("://");
  const start = scheme >= 0 ? url.indexOf("/", scheme + 3) : 0;
  if (start < 0) return "/";
  const q = url.indexOf("?", start);
  const h = url.indexOf("#", start);
  let end = url.length;
  if (q >= 0 && q < end) end = q;
  if (h >= 0 && h < end) end = h;
  const path = url.slice(start, end);
  // Fall back to full WHATWG URL parsing when dot-segments or backslashes need normalization.
  if (path.includes("/.") || path.includes("\\")) return new URL(url).pathname;
  return path;
}

export function registerGitProxy(api: OpenAPIHono, deps: GitProxyDeps) {
  api.on(["GET", "POST"], "/git/:orgId/:connectionId/*", async (c) => {
    const { orgId, connectionId } = c.req.param();
    const prefix = `/api/git/${orgId}/${connectionId}/`;
    const pathname = rawPathname(c.req.url);
    if (!pathname.startsWith(prefix)) return c.text("not found", 404);
    return handleGitProxy(deps, c.req.raw, { orgId, connectionId, path: pathname.slice(prefix.length) });
  });
}
