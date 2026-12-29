function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return end === value.length ? value : value.slice(0, end);
}

/**
 * What an agent writes runs apart from the app (ADR 0019): a frame sandboxed with no `allow-same-origin`, so an
 * opaque origin with none of our cookies, storage or DOM, and a page policy that cuts it off from the network. An
 * agent led astray by something it read must not be able to send what it knows out through a page that runs as soon
 * as it shows.
 *
 * The app's own policy adds what a page's can't: `frame-src` on our pages stops a frame navigating itself away, which
 * no policy inside it can (`apps/server/src/app.ts`).
 */

/** `allow-forms` too: without it a browser never fires `submit`, and a page's own form does nothing. */
export const PAGE_SANDBOX = "allow-scripts allow-forms";

export const PAGE_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "media-src data: blob:",
  "font-src data:",
  "form-action 'none'",
  "base-uri 'none'",
  "webrtc 'block'",
].join("; ");

/**
 * The same policy with the one thing an app's page adds: the libraries this server keeps at `libBase`
 * (docs/adr/doug-0191-published-apps.md), and what they need to run (WebAssembly, a worker of the page's own). It still
 * reaches nothing: `default-src 'none'` covers every connection. `libBase` is the server's, never the app's.
 */
export function appPageCsp(libBase: string): string {
  const at = new URL(`${stripTrailingSlashes(libBase)}/`);
  if (!/^https?:$/.test(at.protocol) || /[\s;,'"]/.test(at.href)) throw new Error("Not an address for a page's policy");
  return PAGE_CSP.replace(
    "script-src 'unsafe-inline'",
    `script-src 'unsafe-inline' 'wasm-unsafe-eval' ${at.href} blob:; worker-src blob:; connect-src 'none'`,
  );
}

/**
 * The page behind a fixed start, policy first. Nothing in the page can come before it: finding `<head>` to insert
 * after would land inside a comment like `<!-- <head> -->` and leave the page without a policy. The head stays open,
 * so the page's own `<html>` and `<head>` merge into these, and a doctype keeps it out of quirks mode.
 */
export function isolatedPage(html: string, head = "", csp = PAGE_CSP): string {
  const page = html.replace(/^\s*<!doctype[^>]*>/i, "");
  // No DNS prefetch either: a lookup of a name the page made up is a way out the policy doesn't cover everywhere.
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="x-dns-prefetch-control" content="off"><meta http-equiv="Content-Security-Policy" content="${csp}">${head}${page}`;
}
