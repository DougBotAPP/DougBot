import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { keys, type Me, type OrgSummary } from "@dougbot/client";
import {
  createMemoryHistory,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { memo, StrictMode, useState } from "react";
import { AppProviders } from "@/app/providers";
import type { RouterContext } from "@/app/router-context";
import { FilePill, FileRef, type PillFile } from "@/chat/FileRef";
import { FoldedBody } from "@/chat/FoldedBody";
import { IdRef } from "@/chat/IdRef";
import { LinkPill } from "@/chat/LinkPill";
import { MessageRef } from "@/chat/MessageRef";
import { MissionPanelProvider, useMissionPanel } from "@/components/missions/mission-panel";
import { OrgProvider } from "@/components/org-context";
import { useMembersColumn } from "@/hooks/useMembersColumn";
import { googleAccountFor, keepGoogleAccount } from "@/lib/google-account";
import { SESSION_TABS_CHANNELS, storedSessionTabs, storeSessionTabs } from "@/lib/session-tabs-store";
import { lastPlace, rememberPlace } from "@/lib/start";
import { STORAGE_KEYS } from "@/lib/storage";
import { lastVisit, markVisit } from "@/lib/welcome";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { makeServices, settle } from "./render";

function countStorageOps<T>(fn: () => T) {
  const origGet = localStorage.getItem.bind(localStorage);
  const origSet = localStorage.setItem.bind(localStorage);
  const origParse = JSON.parse;
  const origStringify = JSON.stringify;
  let getItem = 0;
  let setItem = 0;
  let parse = 0;
  let stringify = 0;
  const getItemKeys: string[] = [];
  Object.defineProperty(localStorage, "getItem", {
    configurable: true,
    writable: true,
    value(key: string) {
      getItem++;
      getItemKeys.push(key);
      return origGet(key);
    },
  });
  Object.defineProperty(localStorage, "setItem", {
    configurable: true,
    writable: true,
    value(key: string, value: string) {
      setItem++;
      return origSet(key, value);
    },
  });
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    parse++;
    return origParse(...args);
  }) as typeof JSON.parse;
  JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
    stringify++;
    return origStringify(...args);
  }) as typeof JSON.stringify;
  try {
    const result = fn();
    return { result, getItem, getItemKeys, setItem, parse, stringify };
  } finally {
    Object.defineProperty(localStorage, "getItem", { configurable: true, writable: true, value: origGet });
    Object.defineProperty(localStorage, "setItem", { configurable: true, writable: true, value: origSet });
    JSON.parse = origParse;
    JSON.stringify = origStringify;
  }
}

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("MissionPanelProvider context memoization", () => {
  test("keeps context identity stable so memoized consumers render once across 50 parent re-renders", () => {
    const consumerIds = Array.from({ length: 10 }, (_, i) => `consumer-${i}`);
    const counts = new Array<number>(consumerIds.length).fill(0);
    const seenApis: unknown[] = [];

    const Consumer = memo(function Consumer({ index }: { index: number }) {
      const api = useMissionPanel();
      counts[index] = (counts[index] ?? 0) + 1;
      if (index === 0) seenApis.push(api);
      return <div data-consumer={index}>{api ? "ready" : "none"}</div>;
    });

    let bump = () => {};
    function Harness() {
      const [tick, setTick] = useState(0);
      bump = () => setTick((n) => n + 1);
      return (
        <div data-tick={tick}>
          <MissionPanelProvider>
            {consumerIds.map((id, index) => (
              <Consumer key={id} index={index} />
            ))}
          </MissionPanelProvider>
        </div>
      );
    }

    render(<Harness />);
    expect(counts).toEqual(new Array(10).fill(1));
    for (let i = 0; i < 50; i++) {
      act(() => bump());
    }
    expect(counts).toEqual(new Array(10).fill(1));
    expect(seenApis).toHaveLength(1);
  });
});

describe("useMembersColumn storage sync across org switches", () => {
  test("reads localStorage once per org switch instead of on every subsequent render", () => {
    const state = seedState();
    const me = state.me as Me;
    const org1 = me.organizations[0] as OrgSummary;
    const org2: OrgSummary = { ...org1, id: "00000000-0000-4000-8000-000000000099", name: "Org 2" };
    const key1 = `${STORAGE_KEYS.membersColumn}.${me.user.id}.${org1.id}`;
    const key2 = `${STORAGE_KEYS.membersColumn}.${me.user.id}.${org2.id}`;
    localStorage.setItem(key1, "1");
    localStorage.setItem(key2, "0");

    const services = makeServices(createFakeApi(state));
    let latestToggle = () => {};
    let latestOpen = false;

    function Probe() {
      const col = useMembersColumn();
      latestToggle = col.toggle;
      latestOpen = col.open;
      return <span data-open={String(col.open)}>{col.open ? "open" : "closed"}</span>;
    }

    let selectOrg: (next: OrgSummary) => void = () => {};
    let bump = () => {};
    function Harness() {
      const [org, setOrg] = useState<OrgSummary>(org1);
      const [tick, setTick] = useState(0);
      selectOrg = setOrg;
      bump = () => setTick((n) => n + 1);
      return (
        <AppProviders services={services}>
          <OrgProvider org={org} me={me}>
            <div data-tick={tick}>
              <Probe />
            </div>
          </OrgProvider>
        </AppProviders>
      );
    }

    const mounted = countStorageOps(() => render(<Harness />));
    expect(mounted.getItemKeys.filter((k) => k === key1)).toHaveLength(1);
    expect(latestOpen).toBe(true);

    const sameOrg = countStorageOps(() => {
      for (let i = 0; i < 50; i++) act(() => bump());
    });
    expect(sameOrg.getItem).toBe(0);

    // Switch to org2: reads storage ONCE for the new key, then 0 reads for 100 renders.
    const switched = countStorageOps(() => {
      act(() => selectOrg(org2));
      for (let i = 0; i < 100; i++) act(() => bump());
    });
    expect(switched.getItem).toBe(1);
    expect(latestOpen).toBe(false);

    // Toggle on org2 writes once and stays cached across further renders.
    const toggled = countStorageOps(() => {
      act(() => latestToggle());
      for (let i = 0; i < 20; i++) act(() => bump());
    });
    expect(toggled.setItem).toBe(1);
    expect(toggled.getItem).toBe(0);
    expect(localStorage.getItem(key2)).toBe("1");
    expect(latestOpen).toBe(true);

    // Externally updating org1 while away is observed when switching back to org1.
    localStorage.setItem(key1, "0");
    const backToOrg1 = countStorageOps(() => {
      act(() => selectOrg(org1));
      for (let i = 0; i < 50; i++) act(() => bump());
    });
    expect(backToOrg1.getItem).toBe(1);
    expect(latestOpen).toBe(false);
  });

  test("stays consistent under React StrictMode across org switch and toggle", () => {
    const state = seedState();
    const me = state.me as Me;
    const org1 = me.organizations[0] as OrgSummary;
    const org2: OrgSummary = { ...org1, id: "00000000-0000-4000-8000-000000000088", name: "Org Strict" };
    localStorage.setItem(`${STORAGE_KEYS.membersColumn}.${me.user.id}.${org1.id}`, "0");
    localStorage.setItem(`${STORAGE_KEYS.membersColumn}.${me.user.id}.${org2.id}`, "1");
    const services = makeServices(createFakeApi(state));

    let latestOpen = false;
    let selectOrg: (next: OrgSummary) => void = () => {};
    let bump = () => {};

    function Probe() {
      const col = useMembersColumn();
      latestOpen = col.open;
      return <span>{col.open ? "on" : "off"}</span>;
    }
    function Harness() {
      const [org, setOrg] = useState<OrgSummary>(org1);
      const [tick, setTick] = useState(0);
      selectOrg = setOrg;
      bump = () => setTick((n) => n + 1);
      return (
        <StrictMode>
          <AppProviders services={services}>
            <OrgProvider org={org} me={me}>
              <div data-tick={tick}>
                <Probe />
              </div>
            </OrgProvider>
          </AppProviders>
        </StrictMode>
      );
    }

    render(<Harness />);
    expect(latestOpen).toBe(false);
    act(() => selectOrg(org2));
    expect(latestOpen).toBe(true);
    const postSwitch = countStorageOps(() => {
      for (let i = 0; i < 30; i++) act(() => bump());
    });
    expect(postSwitch.getItem).toBe(0);
  });
});

describe("raw-string-validated storage caches", () => {
  test("start.ts: empty fast-path, cached reads, no-op write skip, and full external invalidation", () => {
    const empty = countStorageOps(() => {
      for (let i = 0; i < 100; i++) expect(lastPlace("org-0")).toBeNull();
    });
    expect(empty.getItem).toBe(0);
    expect(empty.parse).toBe(0);

    for (let i = 0; i < 60; i++) rememberPlace(`org-${i}`, `/org/org-${i}/c/ch-${i}`);

    const hot = countStorageOps(() => {
      for (let i = 0; i < 200; i++) {
        expect(lastPlace(`org-${i % 60}`)).toBe(`/org/org-${i % 60}/c/ch-${i % 60}`);
        rememberPlace("org-59", "/org/org-59/c/ch-59");
      }
    });
    expect(hot.parse).toBe(0);
    expect(hot.stringify).toBe(0);
    expect(hot.setItem).toBe(0);

    // Direct external setItem + storage event immediately invalidates cache.
    localStorage.setItem(STORAGE_KEYS.lastPlace, JSON.stringify({ "org-1": "/org/org-1/c/external" }));
    window.dispatchEvent(new Event("storage"));
    expect(lastPlace("org-1")).toBe("/org/org-1/c/external");
    expect(lastPlace("org-2")).toBeNull();

    // localStorage.clear() + setItem(otherKey) must never return stale cached data.
    localStorage.clear();
    localStorage.setItem("unrelated.key", "1");
    expect(lastPlace("org-1")).toBeNull();

    // Corrupt JSON fails safely and recovers on next rememberPlace.
    localStorage.setItem(STORAGE_KEYS.lastPlace, "{broken");
    expect(lastPlace("org-1")).toBeNull();
    rememberPlace("org-1", "/org/org-1/c/recovered");
    expect(lastPlace("org-1")).toBe("/org/org-1/c/recovered");
  });

  test("welcome.ts: empty fast-path, cached reads, no-op write skip, and full external invalidation", () => {
    const empty = countStorageOps(() => {
      for (let i = 0; i < 100; i++) expect(lastVisit("org-0")).toBeNull();
    });
    expect(empty.getItem).toBe(0);
    expect(empty.parse).toBe(0);

    for (let i = 0; i < 60; i++) markVisit(`org-${i}`, 1_700_000_000_000 + i);

    const hot = countStorageOps(() => {
      for (let i = 0; i < 200; i++) {
        expect(lastVisit(`org-${i % 60}`)).toBe(1_700_000_000_000 + (i % 60));
        markVisit("org-59", 1_700_000_000_059);
      }
    });
    expect(hot.parse).toBe(0);
    expect(hot.stringify).toBe(0);
    expect(hot.setItem).toBe(0);

    // Direct external setItem + storage event immediately invalidates cache.
    const welcomeKey = localStorage.key(0) as string;
    expect(welcomeKey).toBeTruthy();
    localStorage.setItem(welcomeKey, JSON.stringify({ "org-1": 999_999 }));
    window.dispatchEvent(new Event("storage"));
    expect(lastVisit("org-1")).toBe(999_999);
    expect(lastVisit("org-2")).toBeNull();

    // localStorage.clear() + setItem(otherKey) must never return stale cached data.
    localStorage.clear();
    localStorage.setItem("unrelated.key", "1");
    expect(lastVisit("org-1")).toBeNull();
  });

  test("session-tabs-store.ts: empty fast-path, cached reads, no-op skip, LRU order, immutability, and invalidation", () => {
    const empty = countStorageOps(() => {
      for (let i = 0; i < 100; i++) expect(storedSessionTabs("u1", "org-0", "ch-0")).toBeNull();
    });
    expect(empty.getItem).toBe(0);
    expect(empty.parse).toBe(0);

    for (let i = 0; i < SESSION_TABS_CHANNELS; i++) {
      storeSessionTabs("u1", "org-0", `ch-${i}`, [`r-${i}-a`, `r-${i}-b`]);
    }

    const hot = countStorageOps(() => {
      for (let i = 0; i < 200; i++) {
        expect(storedSessionTabs("u1", "org-0", `ch-${i % SESSION_TABS_CHANNELS}`)).toEqual([
          `r-${i % SESSION_TABS_CHANNELS}-a`,
          `r-${i % SESSION_TABS_CHANNELS}-b`,
        ]);
        storeSessionTabs("u1", "org-0", "ch-59", ["r-59-a", "r-59-b"]);
      }
    });
    expect(hot.parse).toBe(0);
    expect(hot.stringify).toBe(0);
    expect(hot.setItem).toBe(0);

    // Returning a copy prevents callers from mutating the cache.
    const tabs = storedSessionTabs("u1", "org-0", "ch-59");
    expect(tabs).toEqual(["r-59-a", "r-59-b"]);
    tabs?.push("mutated");
    expect(storedSessionTabs("u1", "org-0", "ch-59")).toEqual(["r-59-a", "r-59-b"]);

    // LRU promotion: touching ch-0 promotes it, so adding ch-60 evicts ch-1 instead of ch-0.
    storeSessionTabs("u1", "org-0", "ch-0", ["r-0-a", "r-0-b"]);
    storeSessionTabs("u1", "org-0", "ch-60", ["r-60-a"]);
    expect(storedSessionTabs("u1", "org-0", "ch-0")).toEqual(["r-0-a", "r-0-b"]);
    expect(storedSessionTabs("u1", "org-0", "ch-1")).toBeNull();
    expect(storedSessionTabs("u1", "org-0", "ch-60")).toEqual(["r-60-a"]);

    // Direct external setItem + localStorage.clear() + setItem(otherKey) invalidation safety.
    const key = `${STORAGE_KEYS.sessionTabs}.u1.org-0`;
    localStorage.setItem(key, JSON.stringify({ "ch-ext": ["x1"] }));
    window.dispatchEvent(new Event("storage"));
    expect(storedSessionTabs("u1", "org-0", "ch-ext")).toEqual(["x1"]);
    expect(storedSessionTabs("u1", "org-0", "ch-60")).toBeNull();

    localStorage.clear();
    localStorage.setItem("unrelated.key", "1");
    expect(storedSessionTabs("u1", "org-0", "ch-ext")).toBeNull();
  });

  test("google-account.ts: empty fast-path, O(1) Map cache, no-op skip, precedence, and external invalidation", () => {
    const empty = countStorageOps(() => {
      for (let i = 0; i < 100; i++) expect(googleAccountFor("doc-0", null)).toBe(0);
    });
    expect(empty.getItem).toBe(0);
    expect(empty.parse).toBe(0);

    for (let i = 0; i < 60; i++) keepGoogleAccount(`doc-${i}`, i % 5);

    const hot = countStorageOps(() => {
      for (let i = 0; i < 200; i++) {
        expect(googleAccountFor(`doc-${i % 60}`, null)).toBe((i % 60) % 5);
        expect(googleAccountFor("missing-doc", 3)).toBe(3);
        expect(googleAccountFor("missing-doc", null)).toBe(59 % 5);
        keepGoogleAccount("doc-59", 59 % 5);
      }
    });
    expect(hot.parse).toBe(0);
    expect(hot.stringify).toBe(0);
    expect(hot.setItem).toBe(0);

    // Duplicate ids in raw storage preserve first-occurrence semantics (matching Array.find).
    localStorage.setItem(
      STORAGE_KEYS.googleAccounts,
      JSON.stringify({
        last: 2,
        files: [
          ["dup", 1],
          ["dup", 4],
        ],
      }),
    );
    window.dispatchEvent(new Event("storage"));
    expect(googleAccountFor("dup", null)).toBe(1);

    // localStorage.clear() + setItem(otherKey) must never return stale cached data.
    localStorage.clear();
    localStorage.setItem("unrelated.key", "1");
    expect(googleAccountFor("dup", null)).toBe(0);
  });
});

describe("chat ref components React.memo and prop stability", () => {
  test("all 6 components are memoized and skip re-rendering across 20 parent ticks even with fresh object literals", async () => {
    const REACT_MEMO = Symbol.for("react.memo");
    expect((FoldedBody as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO);
    expect((FilePill as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO);
    expect((FileRef as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO);
    expect((IdRef as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO);
    expect((MessageRef as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO);
    expect((LinkPill as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO);

    const state = seedState();
    const me = state.me as Me;
    const org = me.organizations[0] as OrgSummary;
    const api = createFakeApi(state);
    const services = makeServices(api);

    const artifactId = "00000000-0000-4000-8000-00000000f001";
    const taskRefId = "00000000-0000-4000-8000-00000000a001";
    const fileRefId = "00000000-0000-4000-8000-00000000a002";
    const messageId = "00000000-0000-4000-8000-00000000b001";

    services.queryClient.setQueryData(keys.artifact(ORG_ID, artifactId, undefined), {
      id: artifactId,
      title: "Contrato.pdf",
      kind: "file",
      content: { kind: "file", name: "contrato.pdf", contentType: "application/pdf" },
    });
    services.queryClient.setQueryData(keys.idRef(ORG_ID, taskRefId), {
      kind: "task",
      number: 42,
      title: "Revisar proposta",
    });
    services.queryClient.setQueryData(keys.idRef(ORG_ID, fileRefId), {
      kind: "file",
      id: artifactId,
      title: "Anexo.pdf",
      artifactKind: "file",
      fileName: "anexo.pdf",
      contentType: "application/pdf",
    });
    services.queryClient.setQueryData(keys.messageCard(ORG_ID, messageId), {
      id: messageId,
      channelId: "00000000-0000-4000-8000-00000000c001",
      threadId: null,
      kind: "channel",
      name: "eng",
      author: "Ana",
    });

    const baseFile: PillFile = {
      id: artifactId,
      title: "Relatorio.pdf",
      kind: "file",
      fileName: "relatorio.pdf",
      contentType: "application/pdf",
    };

    let bump = () => {};
    let setTitle = (_next: string) => {};
    function Panel() {
      const [tick, setTick] = useState(0);
      const [title, updateTitle] = useState(baseFile.title);
      bump = () => setTick((n) => n + 1);
      setTitle = updateTitle;
      return (
        <main className="message__body" data-tick={tick}>
          <FoldedBody body="Resumo curto da entrega em **Markdown**." />
          <FilePill orgId={ORG_ID} file={{ ...baseFile, title }} />
          <FileRef link={{ orgId: ORG_ID, artifactId, version: null }} />
          <IdRef id={taskRefId} text={taskRefId} />
          <IdRef id={fileRefId} text={fileRefId} />
          <MessageRef link={{ orgId: ORG_ID, messageId, channelId: null, threadId: null }} />
          <LinkPill
            href="https://github.com/org/repo/pull/148"
            pill={{
              service: "GitHub",
              iconUrl: "/connectors/github.svg",
              brandColor: null,
              name: "repo",
              ref: "#148",
              kind: "pull",
            }}
          />
        </main>
      );
    }

    const root = createRootRouteWithContext<RouterContext>()({ component: Outlet });
    const page = createRoute({ getParentRoute: () => root, path: "$", component: Panel });
    const router = createRouter({
      routeTree: root.addChildren([page]),
      history: createMemoryHistory({ initialEntries: ["/page"] }),
      context: { queryClient: services.queryClient, api },
    });

    const { container } = render(
      <AppProviders services={services}>
        <OrgProvider org={org} me={me}>
          <RouterProvider router={router} />
        </OrgProvider>
      </AppProviders>,
    );
    await settle(3);

    // Confirm all 6 components rendered their real content.
    expect(container.textContent).toContain("Resumo curto da entrega");
    expect(container.textContent).toContain("Relatorio.pdf");
    expect(container.textContent).toContain("Contrato.pdf");
    expect(container.textContent).toContain("#42 Revisar proposta");
    expect(container.textContent).toContain("Anexo.pdf");
    expect(container.textContent).toContain("eng");
    expect(container.textContent).toContain("repo #148");

    // Spy on i18n.t and queryClient.defaultQueryOptions: if any memoized ref re-renders, these increment.
    const tSpy = spyOn(services.i18n, "t");
    const querySpy = spyOn(services.queryClient, "defaultQueryOptions");

    for (let i = 0; i < 20; i++) {
      act(() => bump());
    }

    expect(tSpy).toHaveBeenCalledTimes(0);
    expect(querySpy).toHaveBeenCalledTimes(0);

    // Changing a prop value inside the fresh object literal MUST still re-render and update the DOM.
    act(() => setTitle("Relatorio-v2.pdf"));
    expect(container.textContent).toContain("Relatorio-v2.pdf");
    expect(tSpy).toHaveBeenCalled();

    tSpy.mockRestore();
    querySpy.mockRestore();
  });

  test("FoldedBody expands in place when Ver mais is clicked", async () => {
    const state = seedState();
    const me = state.me as Me;
    const org = me.organizations[0] as OrgSummary;
    const services = makeServices(createFakeApi(state));

    // Simulate an overflowing folded block so "Ver mais" renders.
    const origScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => 400 });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 120 });

    try {
      let bump = () => {};
      function Inner() {
        const [tick, setTick] = useState(0);
        bump = () => setTick((n) => n + 1);
        return (
          <div data-tick={tick}>
            <FoldedBody body="Parágrafo longo para testar a dobra." />
          </div>
        );
      }
      const { container, getByRole, queryByRole } = render(
        <AppProviders services={services}>
          <OrgProvider org={org} me={me}>
            <Inner />
          </OrgProvider>
        </AppProviders>,
      );
      await settle(2);
      const more = getByRole("button", { name: "Ver mais" });
      expect(more).toBeTruthy();

      // Parent ticks do not re-render FoldedBody (t("channel.long.more") is not called again).
      const tSpy = spyOn(services.i18n, "t");
      for (let i = 0; i < 20; i++) act(() => bump());
      expect(tSpy).toHaveBeenCalledTimes(0);
      tSpy.mockRestore();

      act(() => {
        fireEvent.click(more);
      });
      expect(queryByRole("button", { name: "Ver mais" })).toBeNull();
      expect(container.querySelector(".folded-body__text")?.hasAttribute("data-folded")).toBe(false);
    } finally {
      if (origScrollHeight) Object.defineProperty(HTMLElement.prototype, "scrollHeight", origScrollHeight);
      if (origClientHeight) Object.defineProperty(HTMLElement.prototype, "clientHeight", origClientHeight);
    }
  });
});
