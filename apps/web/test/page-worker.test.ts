import { describe, expect, test } from "bun:test";
import { keepPageHere, PAGE_MESSAGE } from "@/lib/page-worker";

const ORIGIN = "https://app.test";
const SOURCE = await Bun.file(new URL("../public/sw.js", import.meta.url).pathname).text();
const page = (v: string) =>
  `<html lang="en"><head><link rel="stylesheet" crossorigin href="/assets/index-${v}.css"></head><body><script type="module" crossorigin src="/assets/index-${v}.js"></script></body></html>`;
/** A build's version, 8 characters like the names' hashes. */
const A = "aaaaaaaa";
const B = "bbbbbbbb";
const files = (v: string) => [`index-${v}.js`, `index-${v}.css`, `chat-${v}.js`, `rare-${v}.js`];

type Reply = Response & { from?: string };
/** A response as a browser's fetch gives it: `type` and `redirected` can't be set on one made by hand. */
const reply = (body: string, init: { status?: number; type?: string; headers?: Record<string, string> } = {}) => {
  const make = (): Reply => {
    const r = new Response(init.status === 0 ? null : body, { status: init.status || 200, headers: init.headers });
    Object.defineProperty(r, "type", { value: init.type ?? "basic" });
    if (init.status === 0) Object.defineProperty(r, "ok", { value: false });
    Object.defineProperty(r, "clone", { value: make });
    return r;
  };
  return make();
};

function cacheStorage() {
  const all = new Map<string, Map<string, Reply>>();
  const path = (r: string | { url: string }) => new URL(typeof r === "string" ? r : r.url, ORIGIN).pathname;
  return {
    all,
    async open(name: string) {
      const entries = all.get(name) ?? new Map<string, Reply>();
      all.set(name, entries);
      return {
        match: async (r: string | { url: string }) => entries.get(path(r))?.clone(),
        put: async (r: string | { url: string }, res: Reply) => void entries.set(path(r), res),
        delete: async (r: string | { url: string }) => entries.delete(path(r)),
        keys: async () => [...entries.keys()].map((p) => ({ url: ORIGIN + p })),
      };
    },
    keys: async () => [...all.keys()],
    delete: async (name: string) => all.delete(name),
  };
}

/** The worker with a server that serves one build, as after a deploy (`server.build`). */
function worker() {
  const caches = cacheStorage();
  const listeners = new Map<string, (event: unknown) => void>();
  const asked: string[] = [];
  const posted: unknown[] = [];
  const server: { build: string; answer?: (path: string) => Reply } = { build: A };
  const fetch = async (r: string | { url: string }) => {
    const path = new URL(typeof r === "string" ? r : r.url, ORIGIN).pathname;
    asked.push(path);
    if (server.answer) return server.answer(path);
    if (path === "/app-files.json") return reply(JSON.stringify(files(server.build)));
    if (path.startsWith("/assets/"))
      return files(server.build).includes(path.slice(8)) ? reply(path) : reply("Not found", { status: 404 });
    return reply(page(server.build), { headers: { "content-type": "text/html; charset=utf-8" } });
  };
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
    skipWaiting: () => {},
    clients: { claim: async () => {}, get: async () => ({ postMessage: (m: unknown) => posted.push(m) }) },
  };
  new Function("self", "caches", "fetch", SOURCE)(self, caches, fetch);
  /** What a request gets, and everything the worker does after it; null when it is left to the browser. */
  const request = async (path: string, more: Record<string, unknown> = {}) => {
    asked.length = 0;
    const waits: Promise<unknown>[] = [];
    let answer: Promise<Response> | null = null;
    listeners.get("fetch")?.({
      request: { url: ORIGIN + path, method: "GET", mode: "cors", destination: "", cache: "default", ...more },
      resultingClientId: "tab",
      respondWith: (p: Promise<Response>) => {
        answer = p;
      },
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    });
    if (!answer) return null;
    const res = await (answer as Promise<Response>);
    const before = [...asked];
    await Promise.all(waits);
    return { text: await res.text(), before };
  };
  const open = (path = "/org/o1/dm/agent/a1", more = {}) =>
    request(path, { mode: "navigate", destination: "document", ...more });
  return { server, caches, posted, request, open, kept: () => caches.all.get("dougbot-page-v1")?.has("/index.html") };
}

describe("the page kept on this computer", () => {
  test("the first opening comes from the server, the next at once from here, whatever the workspace's address", async () => {
    const sw = worker();
    expect((await sw.open())?.before).toEqual(["/org/o1/dm/agent/a1"]);
    const again = await sw.open("/org/o2/home");
    // The server is asked beside it, never waited for.
    expect(again?.before).not.toContain("/org/o2/home");
    expect(again?.text).toBe(page(A));
    expect(sw.posted).toEqual([]);
  });

  test("after a deploy: the build in hand opens, the new one is fetched with the files this browser had used, and the tab is told", async () => {
    const sw = worker();
    await sw.open();
    await sw.request(`/assets/chat-${A}.js`);
    sw.server.build = B;
    expect((await sw.open())?.text).toBe(page(A));
    expect(sw.posted).toEqual([{ type: PAGE_MESSAGE }]);
    // The next opening is the new build, with nothing left to ask the server for.
    expect((await sw.open())?.text).toBe(page(B));
    expect((await sw.request(`/assets/chat-${B}.js`))?.before).toEqual([]);
    expect((await sw.request(`/assets/rare-${B}.js`))?.before).toEqual([`/assets/rare-${B}.js`]);
  });

  test("a reload always asks the server: how the app moves to a new build, and how a person mends a page", async () => {
    const sw = worker();
    await sw.open();
    sw.server.build = B;
    expect((await sw.open(undefined, { isReloadNavigation: true }))?.text).toBe(page(B));
    expect((await sw.open(undefined, { cache: "no-cache" }))?.before).toEqual(["/org/o1/dm/agent/a1"]);
  });

  test("the app asking which build is out gets its answer once that page is the one kept", async () => {
    const sw = worker();
    await sw.open();
    sw.server.build = B;
    expect((await sw.request("/index.html"))?.text).toBe(page(B));
    expect((await sw.open())?.text).toBe(page(B));
  });

  test("a build half out (its files not all there) is never kept: the next opening asks the server", async () => {
    const sw = worker();
    await sw.open();
    sw.server.answer = (path) =>
      path.startsWith("/assets/") || path === "/app-files.json"
        ? reply("Not found", { status: 404 })
        : reply(page(B), { headers: { "content-type": "text/html" } });
    await sw.open();
    expect(sw.kept()).toBeFalsy();
  });

  test("a gateway asking to sign in again is seen on the next opening; a server restarting or no network changes nothing", async () => {
    const sw = worker();
    await sw.open();
    sw.server.answer = () => reply("restarting", { status: 503 });
    expect((await sw.open())?.text).toBe(page(A));
    sw.server.answer = () => {
      throw new TypeError("Failed to fetch");
    };
    expect((await sw.open())?.text).toBe(page(A));
    expect(sw.kept()).toBe(true);
    sw.server.answer = () => reply("", { status: 0, type: "opaqueredirect" });
    await sw.open();
    expect(sw.kept()).toBeFalsy();
  });

  test("nothing else is touched: sign-in, the landing, a client's page, a frame, the API", async () => {
    const sw = worker();
    for (const path of ["/", "/login", "/p/token", "/invite/x", "/organizations"])
      expect(await sw.open(path)).toBeNull();
    expect(await sw.open(undefined, { destination: "iframe" })).toBeNull();
    expect(await sw.request("/api/app/me")).toBeNull();
    expect(await sw.request("/org/o1/home", { method: "POST", mode: "navigate", destination: "document" })).toBeNull();
  });
});

describe("registering it", () => {
  const container = (controller: unknown) => {
    const target = new EventTarget() as EventTarget & Record<string, unknown>;
    const registered: string[] = [];
    target.controller = controller;
    target.register = async (url: string) => registered.push(url);
    return { target: target as unknown as ServiceWorkerContainer, registered };
  };

  test("the first time it asks the server for this page through the worker; later only when told of a newer build", () => {
    let asked = 0;
    const askServer = async () => void asked++;
    const first = container(null);
    keepPageHere(first.target, { framed: false, askServer });
    expect(first.registered).toEqual(["/sw.js"]);
    first.target.dispatchEvent(new Event("controllerchange"));
    expect(asked).toBe(1);
    const later = container({});
    keepPageHere(later.target, { framed: false, askServer });
    later.target.dispatchEvent(new Event("controllerchange"));
    later.target.dispatchEvent(new MessageEvent("message", { data: { type: "agentes.push.open" } }));
    expect(asked).toBe(1);
    later.target.dispatchEvent(new MessageEvent("message", { data: { type: PAGE_MESSAGE } }));
    expect(asked).toBe(2);
  });

  test("never in a frame, and nothing where the browser has no workers", () => {
    const framed = container(null);
    keepPageHere(framed.target, { framed: true });
    expect(framed.registered).toEqual([]);
    expect(() => keepPageHere(undefined, { framed: false })).not.toThrow();
  });
});
