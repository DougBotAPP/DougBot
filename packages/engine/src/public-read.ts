import { assertPublicHttpsUrl, type ResolveHost } from "./net-guard";
import { bodyOf } from "./people/http";

/**
 * A quick look at a public page for what the server itself wants of it (a company's contacts, the pages a site lists):
 * one GET with every hop checked by the public-address guard, only the body's first part, and null for anything that
 * can't be read. What an agent asked to read goes by `web_fetch`, which says why it failed.
 */

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface PublicReadDeps {
  fetch: Fetch;
  resolveHost?: ResolveHost | undefined;
  /** The workspace's own way out, when it has one (`EgressFetch.wayOut`). */
  lent?: ((orgId: string) => Promise<Fetch | null>) | undefined;
}

export interface PublicBody {
  url: URL;
  body: string;
}

const USER_AGENT = "Mozilla/5.0 (compatible; DougBot; +https://dougbot.app)";
const MAX_BYTES = 700 * 1024;
const MAX_HOPS = 4;
const PAGE_MS = 4000;

export function createPublicReader(deps: PublicReadDeps) {
  /** `types`: the content types worth reading; a body that names none is taken for HTML. */
  return async (
    raw: string,
    orgId: string,
    { types = /html/i, signal }: { types?: RegExp; signal?: AbortSignal | undefined } = {},
  ): Promise<PublicBody | null> => {
    const wait = AbortSignal.timeout(PAGE_MS);
    const stop = signal ? AbortSignal.any([signal, wait]) : wait;
    const lent = await deps.lent?.(orgId).catch(() => null);
    let next = raw;
    try {
      for (let hop = 0; hop <= MAX_HOPS; hop++) {
        const at = await assertPublicHttpsUrl(next.replace(/^http:\/\//i, "https://"), deps.resolveHost);
        const init: RequestInit = {
          redirect: "manual",
          headers: { "user-agent": USER_AGENT, accept: "text/html,*/*;q=0.5", "accept-language": "pt-BR,pt;q=0.9" },
          signal: stop,
        };
        const res = await (lent
          ? lent(at.toString(), init).catch(() => deps.fetch(at.toString(), init))
          : deps.fetch(at.toString(), init));
        const location = res.headers.get("location");
        if (res.status >= 300 && res.status < 400 && location) {
          await res.body?.cancel();
          next = new URL(location, at).toString();
          continue;
        }
        if (!res.ok || !types.test(res.headers.get("content-type") ?? "text/html")) {
          await res.body?.cancel();
          return null;
        }
        return { url: at, body: new TextDecoder().decode(await bodyOf(res, MAX_BYTES, { cut: true, signal: stop })) };
      }
    } catch {
      signal?.throwIfAborted();
    }
    return null;
  };
}
export type PublicReader = ReturnType<typeof createPublicReader>;
