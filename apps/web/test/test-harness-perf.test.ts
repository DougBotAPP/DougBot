import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { setClientProductName } from "@dougbot/i18n/brand";
import { cleanup } from "@testing-library/react";
import { createElement } from "react";
import { createI18n, rebrandLoaded } from "@/i18n";
import { createFakeApi, fakeCrmOf, fakeKanbanOf, fakeLiveOf, fakeMailOf, fakePortalOf, seedState } from "./fake-api";
import { makeServices, renderApp, renderPage, screen } from "./render";

const REPO_ROOT = resolve(import.meta.dir, "../../..");

afterEach(() => {
  cleanup();
  setClientProductName(null);
});

describe("web test harness performance invariants", () => {
  test("createI18n starts with only the requested locale (plus English fallback) and lazily loads others", async () => {
    const enOnly = createI18n("en");
    expect(Object.keys(enOnly.store.data)).toEqual(["en"]);

    const pt = createI18n("pt-BR");
    expect(Object.keys(pt.store.data).sort()).toEqual(["en", "pt-BR"]);

    // Direct changeLanguage, getFixedT, and getResourceBundle lazily add the target locale.
    await pt.changeLanguage("de");
    expect(pt.hasResourceBundle("de", "translation")).toBe(true);
    expect(pt.t("common.save")).toBeTruthy();

    const esT = pt.getFixedT("es");
    expect(pt.hasResourceBundle("es", "translation")).toBe(true);
    expect(esT("common.save")).toBeTruthy();

    // Direct getResource and t(..., { lng }) also lazily load the target language.
    expect(pt.getResource("it", "translation", "common.save")).toBeTruthy();
    expect(pt.hasResourceBundle("it", "translation")).toBe(true);
    expect(pt.t("common.save", { lng: "nl" })).toBeTruthy();
    expect(pt.hasResourceBundle("nl", "translation")).toBe(true);

    // Dynamic client branding applies to both already-loaded and subsequently-loaded locales.
    setClientProductName("Padaria Sol");
    rebrandLoaded(enOnly);
    expect(enOnly.t("app.tabTitle")).toStartWith("Padaria Sol · ");
    expect(enOnly.getResourceBundle("fr", "translation").app.tabTitle).toStartWith("Padaria Sol · ");
  });

  test("createFakeApi lazily instantiates rare subsystems and shares one instance between client and fake*Of", () => {
    const api = createFakeApi(seedState());
    expect(fakeLiveOf.peek(api)).toBeUndefined();
    expect(fakeCrmOf.peek(api)).toBeUndefined();
    expect(fakeKanbanOf.peek(api)).toBeUndefined();
    expect(fakeMailOf.peek(api)).toBeUndefined();
    expect(fakePortalOf.peek(api)).toBeUndefined();

    // Accessing fake*Of instantiates on demand and matches the lazy getter on `api`.
    const mail = fakeMailOf.get(api);
    expect(mail).toBeDefined();
    if (!mail) throw new Error("expected lazy mail fake");
    expect(fakeMailOf.peek(api)).toBe(mail);
    expect(api.mail).toBe(mail.client);

    // Overwriting a lazy property before first read works without throwing.
    const api2 = createFakeApi(seedState());
    const stubMail = { ...mail.client };
    api2.mail = stubMail;
    expect(api2.mail).toBe(stubMail);
    expect(fakeMailOf.peek(api2)).toBeUndefined();
  });

  test("QueryClient disables 5-minute GC timers and leaves zero long timers after 50 renderPage unmounts", async () => {
    const api = createFakeApi(seedState());
    const services = makeServices(api);
    expect(services.queryClient.getDefaultOptions().queries?.gcTime).toBe(Number.POSITIVE_INFINITY);
    expect(services.queryClient.getDefaultOptions().mutations?.gcTime).toBe(Number.POSITIVE_INFINITY);

    const longTimers = new Set<unknown>();
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      const id = origSetTimeout(
        (...args: unknown[]) => {
          longTimers.delete(id);
          return fn(...args);
        },
        ms,
        ...rest,
      );
      if ((ms ?? 0) >= 60_000) longTimers.add(id);
      return id;
    }) as typeof setTimeout;
    (globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = ((id: unknown) => {
      longTimers.delete(id);
      return origClearTimeout(id as ReturnType<typeof setTimeout>);
    }) as typeof clearTimeout;

    try {
      for (let i = 0; i < 50; i++) {
        const rendered = await renderPage(createElement("div", null, `probe-${i}`), { api });
        await rendered.services.queryClient.fetchQuery({ queryKey: ["perf-probe", i], queryFn: async () => i });
        rendered.unmount();
        expect(rendered.services.queryClient.getQueryCache().getAll()).toHaveLength(0);
      }
      expect(longTimers.size).toBe(0);
    } finally {
      for (const id of longTimers) origClearTimeout(id as ReturnType<typeof setTimeout>);
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  test("renderApp splits routes lazily so opening /login skips unrelated heavy page modules", async () => {
    const api = createFakeApi(seedState({ me: null }));
    const rendered = await renderApp("/login", { api });
    expect(screen().getByRole("button", { name: "Continuar" })).toBeTruthy();

    const loadedPaths = Object.keys(require.cache);
    expect(loadedPaths.some((p) => p.includes("apps/web/src/pages/AuthPage"))).toBe(true);
    expect(loadedPaths.some((p) => p.includes("apps/web/src/components/live/LiveFilePage"))).toBe(false);
    expect(loadedPaths.some((p) => p.includes("apps/web/src/pages/KanbanBoardPage"))).toBe(false);
    expect(loadedPaths.some((p) => p.includes("apps/web/src/pages/CalendarPage"))).toBe(false);
    expect(loadedPaths.some((p) => p.includes("apps/web/src/pages/DocsPage"))).toBe(false);
    // Opening a non-live screen never loads Yjs or constructs FakeLiveServer.
    expect(fakeLiveOf.peek(api)).toBeUndefined();
    rendered.unmount();
  });

  test("DOM preload drops unused user-event and dom.ts tracks only core patched prototypes", () => {
    const cached = Object.keys(require.cache);
    expect(cached.some((p) => p.includes("@testing-library/user-event"))).toBe(false);
    const domState = (globalThis as { __agentesDom?: { made?: Map<unknown, unknown> } }).__agentesDom;
    // <= 20 in shared workers (18 core prototypes + document), 0 in isolated workers.
    expect(domState?.made?.size ?? 0).toBeLessThanOrEqual(20);
  });

  test("PG18 test harness uses FILE_COPY, singleton admin pool, and non-durable ephemeral tmpfs flags", () => {
    const pgliteSrc = readFileSync(resolve(REPO_ROOT, "packages/db/test/pglite.ts"), "utf8");
    expect(pgliteSrc).toContain("STRATEGY FILE_COPY");
    expect(pgliteSrc).toContain("adminPools");

    const ciSrc = readFileSync(resolve(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");
    const pgJobIdx = ciSrc.indexOf("test-postgres:");
    expect(pgJobIdx).toBeGreaterThan(-1);
    const pgJobSection = ciSrc.slice(pgJobIdx, pgJobIdx + 1200);
    for (const flag of [
      "POSTGRES_INITDB_ARGS",
      "fsync=off",
      "synchronous_commit=off",
      "full_page_writes=off",
      "wal_level=minimal",
      "max_wal_senders=0",
      "checkpoint_timeout=1h",
    ]) {
      expect(pgJobSection).toContain(flag);
    }
  });
});
