import { describe, expect, test } from "bun:test";
import { createContext, runInContext } from "node:vm";
import { appPageCsp, PAGE_CSP } from "../src/lib/isolated-page";
import { appRoute, createAppHost } from "../src/lib/local-app-host";
import { APP_LIBRARY_FILES, appLibraryTags } from "../src/lib/local-app-libs";
import { HOSTED_APP_FRAME_SANDBOX, hostedAppFrameHash, hostedAppPage, localAppPage } from "../src/lib/local-app-page";
import type { LocalAppRpcRequest, LocalAppRpcResponse } from "../src/local-apps/types";

/**
 * Both halves of an app's bridge (docs/adr/doug-0191-published-apps.md), the guest's real script run against the real
 * host with a window for each: what the frame sends is a stranger's, and only the host's own browser says a person
 * touched the page.
 */

const TOKEN = "t".repeat(43);
const BASE = "https://notes.example.net/_doug/lib";
type Listener = (event: never) => void;

/** The host's window, whose events and activation the test moves by hand. */
function hostPage() {
  const listeners = new Map<string, Set<Listener>>();
  const activation = { isActive: false };
  return {
    activation,
    count: () => [...listeners.values()].reduce((n, set) => n + set.size, 0),
    fire: (type: string, event: unknown = {}) => {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event as never);
    },
    addEventListener: (type: string, fn: Listener) => {
      listeners.set(type, (listeners.get(type) ?? new Set()).add(fn));
    },
    removeEventListener: (type: string, fn: Listener) => void listeners.get(type)?.delete(fn),
    navigator: { userActivation: activation },
  };
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

/** A host, and a frame whose messages the test writes itself. */
function raw(
  answer: (req: LocalAppRpcRequest) => Promise<LocalAppRpcResponse> = async () => ({ ok: true, result: 1 }),
) {
  const page = hostPage();
  const said: Record<string, unknown>[] = [];
  const asked: LocalAppRpcRequest[] = [];
  const routes: [string, string][] = [];
  const followed: string[][] = [];
  let at = 1_000_000;
  const frame = { contentWindow: { postMessage: (m: unknown) => void said.push(m as Record<string, unknown>) } };
  const host = createAppHost(frame, {
    appId: "la_AAAAAAAAAAAAAAAA",
    token: TOKEN,
    env: "live",
    theme: "dark",
    locale: "en",
    page,
    now: () => at,
    rpc: async (req) => {
      asked.push(req);
      return answer(req);
    },
    onRoute: (path, mode) => void routes.push([path, mode]),
    onSubscriptions: (names) => void followed.push([...names]),
  });
  let id = 0;
  const send = (data: object, source: unknown = frame.contentWindow) =>
    page.fire("message", { source, data: { dougbotApp: 1, token: TOKEN, ...data } });
  const rpc = async (method: string, params: object = {}, extra: object = {}) => {
    const mine = `m${++id}`;
    send({ type: "rpc", id: mine, method, params, engaged: false, ...extra });
    await settle();
    return said.find((m) => m.id === mine) as { ok: boolean; result?: unknown; error?: { code: string } } | undefined;
  };
  const pass = (ms: number) => {
    at += ms;
  };
  return { page, frame, host, said, asked, routes, followed, send, rpc, pass };
}

describe("the host", () => {
  test("hears its own frame and nobody else, with the token of this visit", async () => {
    const h = raw();
    const call = { type: "rpc", id: "x", method: "doug/db/list", params: {} };
    h.send(call, { postMessage() {} });
    h.send(call, null);
    h.send({ ...call, token: "other" });
    h.send({ ...call, dougbotApp: 2 });
    h.page.fire("message", { source: h.frame.contentWindow, data: "doug" });
    await settle();
    expect(h.asked).toHaveLength(0);
    expect(h.said).toHaveLength(0);
    expect((await h.rpc("doug/db/list", { collection: "notes" }))?.ok).toBe(true);
    expect(h.asked.map((r) => r.method)).toEqual(["doug/db/list"]);
    // A frame that went away takes no message, not even one from nowhere.
    h.frame.contentWindow = null as never;
    h.send(call, null);
    await settle();
    expect(h.asked).toHaveLength(1);
  });

  test("what needs a person asks this browser, never the app", async () => {
    const h = raw();
    const needing = [
      "doug/auth/signIn",
      "doug/auth/signOut",
      "doug/download",
      "doug/agent/trigger",
      "doug/agent/propose",
    ];
    for (const method of needing) {
      h.send({ type: "engaged" });
      expect((await h.rpc(method, {}, { engaged: true }))?.error?.code).toBe("engagement_required");
    }
    expect(h.asked).toHaveLength(0);

    // Reading needs nobody, and says that nobody was there, whatever the app said.
    await h.rpc("doug/db/list", {}, { engaged: true });
    expect(h.asked.at(-1)?.engaged).toBe(false);

    // The browser saw a touch inside the frame; or the page itself did.
    h.page.activation.isActive = true;
    expect((await h.rpc("doug/download"))?.ok).toBe(true);
    expect(h.asked.at(-1)?.engaged).toBe(true);
    h.page.activation.isActive = false;
    h.pass(60_000);
    expect((await h.rpc("doug/download"))?.ok).toBe(false);
    for (const type of ["pointerdown", "keydown"]) {
      h.page.fire(type);
      expect((await h.rpc("doug/download"))?.ok).toBe(true);
      h.pass(60_000);
      expect((await h.rpc("doug/download"))?.ok).toBe(false);
    }
  });

  test("an app's old names reach the same doors", async () => {
    const h = raw();
    expect((await h.rpc("dougbot/auth/signIn"))?.error?.code).toBe("engagement_required");
    await h.rpc("dougbot/state/get", { key: "a" });
    expect(h.asked.map((r) => r.method)).toEqual(["doug/state/get"]);
  });

  test("a path is this app's own or none", async () => {
    for (const path of ["/", "/a/b?x=1#y", "/v1.2/report.pdf", `/${"a".repeat(511)}`])
      expect(appRoute(path)).toBe(path);
    for (const path of [
      "",
      "a",
      "//example.com",
      "/\\example.com",
      "https://example.com",
      "javascript:alert(1)",
      "/_doug/auth/start",
      "/_DOUG",
      "/../../login",
      "/a/../_doug/auth/start",
      "/./a",
      "/%2e%2e/login",
      "/%2e%2e%2flogin",
      "/%5fdoug/auth/start",
      "/%2fexample.com",
      "/%5cfoo",
      "/%ZZ",
      "/a b",
      "/a\n",
      `/${"a".repeat(512)}`,
      7,
      null,
    ])
      expect(appRoute(path)).toBeNull();
    const h = raw();
    expect((await h.rpc("doug/route/push", { path: "//example.com" }))?.error?.code).toBe("invalid_request");
    expect((await h.rpc("doug/route/push", { path: "/../../login" }))?.error?.code).toBe("invalid_request");
    await h.rpc("doug/route/push", { path: "/one" });
    await h.rpc("doug/route/push", { path: "/one" });
    await h.rpc("doug/route/set", { path: "/two" });
    expect(h.routes).toEqual([
      ["/one", "push"],
      ["/two", "replace"],
    ]);
    expect((await h.rpc("doug/route/get"))?.result).toEqual({ path: "/two" });
    h.said.length = 0;
    h.host.setRoute("/two");
    h.host.setRoute("//example.com");
    h.host.setRoute("/three");
    expect(h.said).toEqual([{ dougbotAppHost: 1, token: TOKEN, type: "route", path: "/three" }]);
    expect(h.routes).toHaveLength(2);
  });

  test("a change reaches an app that follows it, and only for its own records", async () => {
    const h = raw();
    const event = { orgId: "o", appId: "la_AAAAAAAAAAAAAAAA", env: "live" as const, collection: "notes", rev: 1 };
    h.host.emit(event);
    expect(h.said).toHaveLength(0);
    await h.rpc("doug/db/subscribe", { collection: "notes" });
    expect((await h.rpc("doug/db/subscribe", { collection: "no such" }))?.error?.code).toBe("invalid_request");
    h.said.length = 0;
    h.host.emit({ ...event, env: "draft" });
    h.host.emit({ ...event, appId: "la_BBBBBBBBBBBBBBBB" });
    h.host.emit({ ...event, collection: "plans" });
    h.host.emit(event);
    expect(h.said.map((m) => m.type)).toEqual(["event"]);
    await h.rpc("doug/db/unsubscribe", { collection: "notes" });
    expect(h.followed).toEqual([["notes"], []]);
    for (let i = 0; i < 20; i++) expect((await h.rpc("doug/db/subscribe", { collection: `c${i}` }))?.ok).toBe(true);
    expect((await h.rpc("doug/db/subscribe", { collection: "c20" }))?.error?.code).toBe("rate_limited");
  });

  test("a frame that loops is held, and a failure is an answer", async () => {
    let open = () => {};
    const gate = new Promise<void>((done) => {
      open = done;
    });
    const h = raw(async (req) => {
      await gate;
      if (req.params?.boom) throw new Error("no luck");
      return { ok: true, result: null };
    });
    for (let i = 0; i < 64; i++) void h.rpc("doug/db/list", { boom: i === 0 });
    expect((await h.rpc("doug/db/list"))?.error?.code).toBe("rate_limited");
    open();
    await settle();
    expect(h.said.find((m) => m.id === "m1")).toMatchObject({ ok: false, error: { message: "no luck" } });
    for (let i = 0; i < 30; i++) await h.rpc("doug/error", { message: "x" });
    expect(h.asked.filter((r) => r.method === "doug/error")).toHaveLength(20);
  });

  test("once let go it neither hears nor speaks", async () => {
    const h = raw();
    h.host.dispose();
    expect(h.page.count()).toBe(0);
    h.host.setTheme("light");
    expect(h.said).toHaveLength(0);
  });
});

/** The guest's script as the page carries it, run in a window of its own. */
function guest(page: string, hash = "") {
  const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? "");
  const listeners = new Map<string, Listener[]>();
  const out: Record<string, unknown>[] = [];
  const parent = { postMessage: (m: unknown) => void out.push(structuredClone(m) as Record<string, unknown>) };
  const root = { dataset: {} as Record<string, string>, lang: "" };
  const win: Record<string, unknown> = {
    parent,
    location: { hash: hash && `#${hash}` },
    document: { documentElement: root, readyState: "complete", addEventListener() {} },
    addEventListener: (type: string, fn: Listener) => void listeners.set(type, [...(listeners.get(type) ?? []), fn]),
    URLSearchParams,
    setTimeout,
    queueMicrotask,
    Blob,
    // biome-ignore lint/suspicious/noExplicitAny: whatever the page defines
  } as any;
  win.window = win;
  const ctx = createContext(win);
  for (const script of scripts) runInContext(script, ctx);
  const fire = (type: string, event: object) => {
    for (const fn of listeners.get(type) ?? []) fn(event as never);
  };
  // biome-ignore lint/suspicious/noExplicitAny: the app's own view of it, which has no types
  const doug = win.doug as any;
  return { win, out, root, parent, fire, doug, run: (js: string) => runInContext(js, ctx) };
}

const released = () => hostedAppPage("<p>hi</p>", { appId: "la_AAAAAAAAAAAAAAAA", libBaseUrl: BASE });
const visit = { token: TOKEN, theme: "dark" as const, locale: "pt-BR", route: "/board/3" };

/** The guest and the host, each with the other's window. */
function pair(answer: (req: LocalAppRpcRequest) => Promise<LocalAppRpcResponse>) {
  const page = hostPage();
  const g = guest(released(), hostedAppFrameHash(visit));
  const contentWindow = {
    postMessage: (data: unknown) => void queueMicrotask(() => g.fire("message", { source: g.parent, data })),
  };
  const early = g.out.splice(0);
  g.parent.postMessage = (data) => void page.fire("message", { source: contentWindow, data: structuredClone(data) });
  const followed: string[][] = [];
  const host = createAppHost(
    { current: { contentWindow } },
    {
      appId: "la_AAAAAAAAAAAAAAAA",
      token: TOKEN,
      env: "live",
      theme: "dark",
      locale: "pt-BR",
      page,
      rpc: answer,
      onSubscriptions: (names) => void followed.push([...names]),
    },
  );
  return { ...g, page, host, followed, early };
}

describe("the guest", () => {
  test("a published page names nobody's visit: token, theme, language and path come after the #", async () => {
    const page = released();
    expect(page).not.toContain(TOKEN);
    const g = guest(page, hostedAppFrameHash(visit));
    await settle();
    expect(g.out).toEqual([{ dougbotApp: 1, token: TOKEN, type: "ready" }]);
    expect(g.doug).toBe(g.win.dougbot);
    expect([g.doug.env, g.doug.theme, g.doug.locale, g.doug.route.get()]).toEqual([
      "live",
      "dark",
      "pt-BR",
      "/board/3",
    ]);
    expect(g.root.lang).toBe("pt-BR");
    expect(Object.isFrozen(g.doug)).toBe(true);
  });

  test("a preview carries its own, and what it says can't close the script it is in", () => {
    const page = localAppPage("<p>hi</p>", {
      appId: "la_AAAAAAAAAAAAAAAA",
      theme: "light",
      locale: "en",
      token: "</script><b>",
      can: { state: true, connectors: false },
    });
    expect(page).not.toContain("</script><b>");
    const g = guest(page, "t=other&theme=dark");
    expect([g.doug.env, g.doug.theme]).toEqual(["draft", "light"]);
  });

  test("hears its host only: another window, or another visit's token, changes nothing", () => {
    const g = guest(released(), hostedAppFrameHash(visit));
    const theme = { dougbotAppHost: 1, token: TOKEN, type: "theme", theme: "light" };
    g.fire("message", { source: {}, data: theme });
    g.fire("message", { source: g.parent, data: { ...theme, token: "other" } });
    expect(g.doug.theme).toBe("dark");
    g.fire("message", { source: g.parent, data: theme });
    expect(g.doug.theme).toBe("light");
  });

  test("records: an update goes over the version the page saw, and a refusal carries its code", async () => {
    const asked: LocalAppRpcRequest[] = [];
    const g = pair(async (req) => {
      asked.push(req);
      if (req.method === "doug/db/list")
        return { ok: true, result: { records: [{ id: "r1", version: 4, data: {} }], nextCursor: null } };
      if (req.method === "doug/db/get") return { ok: true, result: { id: "r2", version: 9, data: {} } };
      if (req.method === "doug/db/update")
        return { ok: true, result: { id: req.params?.id, version: Number(req.params?.ifVersion) + 1, data: {} } };
      return { ok: false, error: { code: "version_conflict", message: "Record changed" } };
    });
    const notes = g.doug.db.collection("notes");
    await notes.list({ limit: 5 });
    await notes.update("r1", { title: "a" });
    await notes.update("r1", { title: "b" });
    await notes.update("r2", { title: "c" });
    await notes.update("r1", { title: "d" }, 2);
    expect(asked.filter((r) => r.method === "doug/db/update").map((r) => r.params?.ifVersion)).toEqual([4, 5, 9, 2]);
    const failed = await notes.delete("r1").catch((e: { code: string }) => e.code);
    expect(failed).toBe("version_conflict");
  });

  test("follows a collection once however many listen, and lets go with the last", async () => {
    const g = pair(async () => ({ ok: true, result: null }));
    const heard: string[] = [];
    const notes = g.doug.db.collection("notes");
    const [one, two] = [1, 2].map((n) =>
      notes.onChange((e: { collection: string }) => heard.push(`${n}:${e.collection}`)),
    );
    await settle();
    expect(g.followed).toEqual([["notes"]]);
    g.host.emit({ orgId: "o", appId: "la_AAAAAAAAAAAAAAAA", env: "live", collection: "notes", rev: 1 } as never);
    await settle();
    expect(heard).toEqual(["1:notes", "2:notes"]);
    one();
    await settle();
    expect(g.followed).toHaveLength(1);
    two();
    await settle();
    expect(g.followed.at(-1)).toEqual([]);
  });

  test("storage works for a visit, where the browser gives an opaque page none", () => {
    const g = guest(released(), hostedAppFrameHash(visit));
    expect(
      g.run(`localStorage.setItem("a", 1); localStorage.b = "2"; sessionStorage.setItem("c", "3");
        [localStorage.getItem("a"), localStorage.b, localStorage.length, localStorage.getItem("c"), Object.keys(localStorage).join()].join("|")`),
    ).toBe("1|2|2||a,b");
  });

  test("its own failures are told short, few and without what looks private", async () => {
    const asked: LocalAppRpcRequest[] = [];
    const g = pair(async (req) => {
      asked.push(req);
      return { ok: true, result: null };
    });
    for (let i = 0; i < 12; i++)
      g.fire("error", { message: `bad jane@example.org https://example.com/?k=1 ${"k".repeat(40)} ${i}`, error: null });
    await settle();
    expect(asked).toHaveLength(10);
    expect(asked[0]?.params?.message).toBe("bad [email] [url] [value] 0");
  });
});

describe("an app's page", () => {
  test("its policy opens only this server's shelf, and its frame no way out", () => {
    const csp = appPageCsp(BASE);
    expect(csp).toContain(`${BASE}/`);
    expect(csp).not.toContain("connect-src http");
    expect(csp.replaceAll(`${BASE}/`, "")).not.toContain("http");
    expect(released()).toContain(csp.split("; ")[0] ?? "");
    // With no shelf given, the policy of every other page.
    expect(
      localAppPage("<p></p>", {
        appId: "a",
        theme: "light",
        locale: "en",
        token: "t",
        can: { state: true, connectors: true },
        libs: ["three"],
      }),
    ).toContain(PAGE_CSP);
    expect(HOSTED_APP_FRAME_SANDBOX).not.toMatch(/same-origin|popups|top-navigation|modals/);
  });

  test("only the libraries it named, from the shelf", () => {
    expect(appLibraryTags([], BASE)).toBe("");
    const three = appLibraryTags(["three"], `${BASE}/`);
    expect(three).toContain(`"three":"${BASE}/${APP_LIBRARY_FILES.threeModule}"`);
    expect(three).toContain(`src="${BASE}/${APP_LIBRARY_FILES.threeGlobal}"`);
    expect(three).not.toContain("chart");
    expect(appLibraryTags(["chart"], BASE)).toContain(`src="${BASE}/${APP_LIBRARY_FILES.chartGlobal}"`);
  });
});
