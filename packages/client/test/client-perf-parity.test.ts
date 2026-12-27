import { afterEach, describe, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { trimTrailingDotsAndSpace } from "../src/api/agenda-day";
import type {
  Agent,
  AiAccounts,
  AiLimit,
  Approval,
  AuditRow,
  Connection,
  ConnectorDef,
  CustomServer,
  GitHubRepositories,
  OrgRole,
} from "../src/api/types";
import { groupPlans, ownSignIns } from "../src/lib/ai-accounts";
import { aiGovKeys } from "../src/lib/ai-governance";
import { approvalDetail } from "../src/lib/approval-review";
import { auditCut, auditDlp, auditOperationText, auditPhrase } from "../src/lib/audit";
import { appConnector, connectedItems } from "../src/lib/connected";
import { editorPage } from "../src/lib/design-bridge";
import { approvalCargos, invitableChannels, inviteReach, inviteStart } from "../src/lib/invite-start";
import { arrangeConversations, byFolder, byLatest, bySector } from "../src/lib/lab-list";
import { quotaTargets, stuckAgents } from "../src/lib/no-quota";
import { type PersonRow, sortPeople } from "../src/lib/person-usage";
import { decidersOf } from "../src/lib/proposals";
import { applyPick, covers, mergeChoices } from "../src/lib/repos";
import { connectorBrand, scopeGroups } from "../src/lib/scopes";
import { b64, sealSecret, unb64 } from "../src/lib/secret-box";
import { MAX_OPEN_TABS, resolveSessionTabs } from "../src/lib/session-tabs";
import { askedLine } from "../src/lib/setup-checklist";
import { roundWords, type useDecisionRound } from "../src/lib/use-decision-round";

const t = ((key: string, o?: Record<string, unknown>) =>
  o && typeof o.defaultValue === "string"
    ? o.defaultValue
    : o && Object.keys(o).length
      ? `${key}(${Object.values(o).join(",")})`
      : key) as unknown as TFunction;

describe("linear string parsers: exact parity and ReDoS immunity", () => {
  test("trimTrailingDotsAndSpace matches /[.\\s]+$/ across ASCII, Unicode spaces, and adversarial inputs", () => {
    const ref = (s: string) => s.replace(/[.\s]+$/, "");
    const samples = [
      "",
      ".",
      "...",
      "   \t\r\n  ",
      "hello.",
      "hello...  \u00a0\u2003\u3000\ufeff",
      "a.b.c.. \n .",
      "no trailing",
      "…",
      "hello….",
      "\u2028\u2029.",
    ];
    for (const s of samples) expect(trimTrailingDotsAndSpace(s)).toBe(ref(s));

    const bad = `${".".repeat(40_000)}!`;
    const t0 = performance.now();
    expect(trimTrailingDotsAndSpace(bad)).toBe(bad);
    expect(performance.now() - t0).toBeLessThan(20);
  });

  test("askedLine matches trim + /[\\s.…]+$/ + single-line <= 200 chars and handles adversarial inputs in linear time", () => {
    const ref = (instructions: string) => {
      const text = instructions.trim().replace(/[\s.…]+$/, "");
      return text && !text.includes("\n") && text.length <= 200 ? text : null;
    };
    const samples = [
      "",
      "   ",
      "...…  ",
      "  Hello world...… \u00a0 ",
      "Hello.\n  . ",
      "  \n  Hello",
      "line1\nline2",
      "a".repeat(200),
      `${"a".repeat(200)}...`,
      "a".repeat(201),
      `  ${"a".repeat(200)}  .…\u3000`,
      `  ${"a".repeat(201)}  `,
    ];
    for (const s of samples) expect(askedLine(s)).toBe(ref(s));

    const bad = `${".".repeat(40_000)}!`;
    const t0 = performance.now();
    expect(askedLine(bad)).toBeNull();
    expect(performance.now() - t0).toBeLessThan(20);
  });

  test("connectorBrand matches /\\s*\\(.*\\)$/ across multiline, nested parens, and adversarial inputs", () => {
    const ref = (s: string) => s.replace(/\s*\(.*\)$/, "");
    const samples = [
      "",
      "Supabase",
      "Supabase (read-only)",
      "Supabase   (a) (b)",
      "Supabase (unclosed",
      "Supabase )",
      "Supabase\n  (variant)",
      "Supabase (a\nb) (c)",
      "Supabase (a)\n(b)",
      "Supabase\r\n(x)",
      "(only)",
      "  \u00a0(only)",
      "Foo (a\u2028b)",
    ];
    for (const s of samples) expect(connectorBrand({ label: s })).toBe(ref(s));

    const bad = `${" ".repeat(30_000)}(a`;
    const t0 = performance.now();
    expect(connectorBrand({ label: bad })).toBe(bad);
    expect(performance.now() - t0).toBeLessThan(20);
  });

  test("approvalDetail CODE_NAME check matches /^[\\w-]*[._][\\w.-]*$/ and avoids ReDoS backtracking", () => {
    const refCode = /^[\w-]*[._][\w.-]*$/;
    const prefixes = [
      "",
      ".",
      "_",
      "-",
      "abc",
      "abc-123",
      "panel.goal_upsert",
      "a_b",
      "a.b-c_1",
      ".leading",
      "trailing.",
      "with space.x",
      "bad!_name",
    ];
    for (const first of prefixes) {
      const detail = `${first} · owner=acme`;
      const got = approvalDetail({
        detail,
        tool: "unrelated",
        params: { owner: "acme", repo: "app" },
        connector: null,
        email: null,
      });
      const expected = refCode.test(first) ? "acme/app" : detail;
      expect(got).toBe(expected);
    }

    const bad = `${"_".repeat(30_000)}! · owner=acme`;
    const t0 = performance.now();
    expect(approvalDetail({ detail: bad, tool: "other", params: {}, connector: null, email: null })).toBe(bad);
    expect(performance.now() - t0).toBeLessThan(20);
  });

  test("appConnector strips numbers/parens linearly, preserves first-match precedence, and avoids ReDoS", () => {
    const catalog: Pick<ConnectorDef, "id" | "label">[] = [
      { id: "first-entry", label: "Shared Name" },
      { id: "shared-name", label: "Second Entry" },
      { id: "stripe", label: "Stripe" },
      { id: "supa-ro", label: "Supabase (read-only)" },
    ];
    // First-match precedence: item 0's label slug ("sharedname") wins over item 1's id slug ("sharedname").
    expect(appConnector(catalog, "Shared Name")?.id).toBe("first-entry");
    expect(appConnector(catalog, "shared-name")?.id).toBe("first-entry");
    expect(appConnector(catalog, "Stripe (Acme) 2")?.id).toBe("stripe");
    expect(appConnector(catalog, "Stripe (a (b) 2")?.id).toBe("stripe");
    expect(appConnector(catalog, "Stripe\n(a\nb) 3")?.id).toBe("stripe");
    expect(appConnector(catalog, "Supabase (read-only) 2")?.id).toBe("supa-ro");
    // Appending to the same catalog array refreshes the WeakMap index.
    catalog.push({ id: "linear", label: "Linear" });
    expect(appConnector(catalog, "Linear 2")?.id).toBe("linear");

    const bad = `${" ".repeat(30_000)}a`;
    const t0 = performance.now();
    expect(appConnector(catalog, bad)).toBeNull();
    expect(performance.now() - t0).toBeLessThan(20);
  });

  test("scopeGroups and connectedItems preserve first-match lookup and chronological ordering", () => {
    const defs: ConnectorDef[] = [
      {
        id: "gh",
        label: "GitHub First",
        description: "",
        kind: "catalog",
        category: "dev",
        auth: ["oauth"],
        oauthConfigured: true,
        available: true,
        serverUrl: "",
        iconUrl: null,
        brandColor: null,
        scopes: [{ id: "repo:read", label: "Read", description: "", sensitive: false }],
        tools: [],
      },
      {
        id: "gh",
        label: "GitHub Duplicate",
        description: "",
        kind: "catalog",
        category: "dev",
        auth: ["oauth"],
        oauthConfigured: true,
        available: true,
        serverUrl: "",
        iconUrl: null,
        brandColor: null,
        scopes: [],
        tools: [],
      },
      {
        id: "srv-a",
        label: "Remote First",
        description: "",
        kind: "remote_mcp",
        category: "dev",
        auth: ["oauth"],
        oauthConfigured: true,
        available: true,
        serverUrl: "https://MCP.EXAMPLE.COM/api///",
        iconUrl: null,
        brandColor: null,
        scopes: [],
        tools: [],
      },
    ];
    const conns: Connection[] = [
      {
        id: "c2",
        connector: "gh",
        label: "GH 2",
        serverUrl: "",
        authType: "oauth",
        accountLabel: null,
        tokenExpiresAt: null,
        createdAt: "2026-01-02T00:00:00.000Z",
        revokedAt: null,
      },
      {
        id: "c-revoked",
        connector: "gh",
        label: "Revoked",
        serverUrl: "",
        authType: "oauth",
        accountLabel: null,
        tokenExpiresAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        revokedAt: "2026-01-03T00:00:00.000Z",
      },
    ];
    const servers: CustomServer[] = [
      {
        id: "s1",
        serverUrl: "https://mcp.example.com/api",
        label: "Remote",
        accountLabel: null,
        authType: "oauth",
        tools: [],
        reviewedAt: "2026-01-01T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    const groups = scopeGroups(
      t,
      { builtinScopes: [], connectors: defs },
      conns,
      { name: "Built-in", note: "" },
      servers,
    );
    expect(groups.map((g) => [g.id, g.name])).toEqual([
      ["builtin", "Built-in"],
      ["c2", "GitHub First"],
      ["s1", "Remote"],
    ]);
    const items = connectedItems(conns, servers, defs);
    expect(items.map((i) => [i.id, i.def?.label])).toEqual([
      ["s1", "Remote First"],
      ["c2", "GitHub First"],
    ]);
  });
});

interface FakeRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface FakeStyle {
  [key: string]: string | ((k: string, v: string) => void) | ((k: string) => void) | undefined;
  setProperty?: (k: string, v: string) => void;
  removeProperty?: (k: string) => void;
}

interface FakeEl {
  tagName: string;
  nodeType: number;
  style: FakeStyle;
  children: FakeEl[];
  parentElement: FakeEl | null;
  firstChild: FakeEl | null;
  firstElementChild: FakeEl | null;
  nextElementSibling: FakeEl | null;
  offsetWidth: number;
  offsetHeight: number;
  innerText: string;
  innerHTML: string;
  className: string;
  classList: {
    add: (c: string) => void;
    remove: (c: string) => void;
    toggle: (c: string, on?: boolean) => void;
  };
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  removeAttribute: (k: string) => void;
  contains: (o: FakeEl) => boolean;
  closest: (sel: string) => FakeEl | null;
  appendChild: (c: FakeEl) => FakeEl;
  remove: () => void;
  getBoundingClientRect: () => FakeRect;
  querySelector: () => null;
  querySelectorAll: (sel: string) => { style: { display: string } }[] | FakeEl[];
}

describe("design-bridge live drag eliminates reflows, DOM churn, and root style invalidation", () => {
  test("120-frame move drag performs zero reflows, zero DOM churn, zero --ed-u writes, and caches hover", async () => {
    const html = editorPage(`<div data-slide="1"><div data-layer="a">A</div><div data-layer="b">B</div></div>`);
    const script = html.match(/<script data-ed-ui="1">([\s\S]*?)<\/script>/)?.[1] ?? "";
    expect(script.length).toBeGreaterThan(100);

    let measuring = false;
    let reflows = 0;
    let churn = 0;
    let setProps = 0;
    let qsaCalls = 0;

    const makeEl = (
      tag: string,
      rect: FakeRect = { left: 100, top: 100, right: 300, bottom: 200, width: 200, height: 100 },
    ): FakeEl => {
      const attrs = new Map<string, string>();
      const classes = new Set<string>();
      const children: FakeEl[] = [];
      const styleObj: Record<string, string> = {};
      const el: FakeEl = {
        tagName: tag.toUpperCase(),
        nodeType: 1,
        style: styleObj,
        children,
        parentElement: null,
        firstChild: null,
        firstElementChild: null,
        nextElementSibling: null,
        offsetWidth: 1080,
        offsetHeight: 1350,
        innerText: "Text",
        innerHTML: "",
        className: "",
        classList: {
          add: (c: string) => {
            classes.add(c);
          },
          remove: (c: string) => {
            classes.delete(c);
          },
          toggle: (c: string, on?: boolean) => {
            if (on) classes.add(c);
            else classes.delete(c);
          },
        },
        setAttribute: (k: string, v: string) => {
          attrs.set(k, v);
        },
        getAttribute: (k: string) => attrs.get(k) ?? null,
        removeAttribute: (k: string) => {
          attrs.delete(k);
        },
        contains: (o: FakeEl) => o === el || children.includes(o),
        closest: (sel: string) => (sel === "[data-ed-id]" && attrs.has("data-ed-id") ? el : null),
        appendChild: (c: FakeEl) => {
          if (measuring) churn++;
          c.parentElement = el;
          children.push(c);
          return c;
        },
        remove: () => {
          if (measuring) churn++;
          const idx = el.parentElement?.children.indexOf(el) ?? -1;
          if (idx >= 0) el.parentElement?.children.splice(idx, 1);
        },
        getBoundingClientRect: () => {
          if (measuring) reflows++;
          return { ...rect };
        },
        querySelector: () => null,
        querySelectorAll: (sel: string) => {
          if (measuring) qsaCalls++;
          if (sel === ".ed-h,.ed-stem") return Array.from({ length: 6 }, () => ({ style: { display: "" } }));
          return [];
        },
      };
      return el;
    };

    const slide = makeEl("div", { left: 0, top: 0, right: 1080, bottom: 1350, width: 1080, height: 1350 });
    slide.setAttribute("data-slide", "1");
    const group = makeEl("div");
    group.parentElement = slide;
    const layer1 = makeEl("div", { left: 100, top: 100, right: 300, bottom: 200, width: 200, height: 100 });
    layer1.setAttribute("data-layer", "a");
    layer1.parentElement = group;
    const layer2 = makeEl("div", { left: 100, top: 300, right: 300, bottom: 400, width: 200, height: 100 });
    layer2.setAttribute("data-layer", "b");
    layer2.parentElement = group;
    group.children.push(layer1, layer2);
    slide.children.push(group);
    slide.querySelectorAll = (sel: string) => (sel === "[data-layer]" ? [layer1, layer2] : []);

    const body = makeEl("body");
    body.children.push(slide);
    const head = makeEl("head");
    const docEl = makeEl("html");
    const rootProps = new Map<string, string>();
    docEl.style = {
      setProperty: (k: string, v: string) => {
        if (measuring) setProps++;
        rootProps.set(k, v);
      },
      removeProperty: (k: string) => {
        rootProps.delete(k);
      },
    };

    const listeners = new Map<string, ((e: Record<string, unknown>) => void)[]>();
    let hoveredTarget: FakeEl = layer1;
    const posted: Record<string, unknown>[] = [];
    const fakeDoc = {
      readyState: "complete",
      head,
      body,
      documentElement: docEl,
      images: [],
      fonts: { ready: Promise.resolve() },
      createElement: (tag: string) => {
        if (measuring) churn++;
        return makeEl(tag);
      },
      querySelector: (sel: string) => (sel === "[data-layer]" ? layer1 : null),
      querySelectorAll: (sel: string) => {
        if (sel === "[data-slide]") return [slide];
        if (sel === "[data-layer]") return [layer1, layer2];
        return [];
      },
      elementsFromPoint: () => [hoveredTarget],
      addEventListener: (ev: string, fn: (e: Record<string, unknown>) => void) => {
        const list = listeners.get(ev) ?? [];
        list.push(fn);
        listeners.set(ev, list);
      },
    };
    const fakeWin: {
      parent: { postMessage: (m: Record<string, unknown>) => void };
      focus: () => void;
      addEventListener: () => void;
      getComputedStyle: () => Record<string, string>;
      __ed?: (cmd: Record<string, unknown>) => void;
    } = {
      parent: {
        postMessage: (m: Record<string, unknown>) => {
          posted.push(m);
        },
      },
      focus: () => {},
      addEventListener: () => {},
      getComputedStyle: () => ({
        visibility: "visible",
        display: "block",
        translate: "none",
        scale: "none",
        rotate: "none",
        fontSize: "16px",
        lineHeight: "20px",
        letterSpacing: "0px",
        color: "rgb(0,0,0)",
        backgroundColor: "rgba(0,0,0,0)",
        opacity: "1",
        objectFit: "fill",
        objectPosition: "50% 50%",
      }),
    };

    new Function("window", "document", "getComputedStyle", script)(fakeWin, fakeDoc, fakeWin.getComputedStyle);
    await Promise.resolve();
    await Promise.resolve();
    fakeWin.__ed?.({ ed: "mode", mode: "edit" });
    expect(rootProps.get("--ed-u")).toBe("1");

    const fire = (ev: string, e: Record<string, unknown>) => {
      for (const h of listeners.get(ev) ?? []) h({ preventDefault: () => {}, ...e });
    };

    // Hover caching: 1st mousemove reads rect; subsequent mousemoves on same element skip getBoundingClientRect.
    hoveredTarget = layer2;
    fire("pointermove", { pointerId: 9, pointerType: "mouse", clientX: 150, clientY: 350 });
    measuring = true;
    for (let i = 0; i < 20; i++) {
      fire("pointermove", { pointerId: 9, pointerType: "mouse", clientX: 150 + i, clientY: 350 });
    }
    expect(reflows).toBe(0);
    measuring = false;

    // Select & start drag on layer1 (also verifies groupOf() reports parent=true for shared group).
    hoveredTarget = layer1;
    fire("pointerdown", { pointerId: 1, clientX: 150, clientY: 150, target: layer1, shiftKey: false });
    const selEvent = posted.filter((m) => m.ed === "selected").at(-1) as { info?: { parent?: boolean } } | undefined;
    expect(selEvent?.info?.parent).toBe(true);

    // Prime guide pool on first snap frame, then run 120 drag frames.
    fire("pointermove", { pointerId: 1, clientX: 150, clientY: 154, altKey: false });
    reflows = 0;
    churn = 0;
    setProps = 0;
    qsaCalls = 0;
    measuring = true;
    for (let i = 0; i < 120; i++) {
      const y = i % 2 === 0 ? 150 : 165;
      fire("pointermove", { pointerId: 1, clientX: 150, clientY: y, altKey: false });
    }
    measuring = false;
    expect(reflows).toBe(0);
    expect(churn).toBe(0);
    expect(setProps).toBe(0);
    expect(qsaCalls).toBe(0);

    // Ending drag hides pooled guides rather than removing them.
    fire("pointerup", { pointerId: 1 });
    const guides = body.children.filter((c) => c.className === "ed-g");
    expect(guides.length).toBeGreaterThan(0);
    expect(guides.every((g) => g.style.display === "none")).toBe(true);

    // Scale command updates --ed-u once when k changes.
    fakeWin.__ed?.({ ed: "scale", k: 0.5 });
    expect(rootProps.get("--ed-u")).toBe("2");
  });
});

describe("repos, audit, and secret-box parity", () => {
  const realBuffer = Object.getOwnPropertyDescriptor(globalThis, "Buffer");
  afterEach(() => {
    if (realBuffer) Object.defineProperty(globalThis, "Buffer", realBuffer);
  });

  test("mergeChoices, covers, and applyPick preserve case-insensitive matching, wildcards, and order", () => {
    const listing = {
      connected: true,
      accounts: [
        { login: "Acme", repositories: [{ fullName: "Acme/App" }, { fullName: "Acme/Api" }] },
        { login: "Beta", repositories: [{ fullName: "Beta/Web" }, { fullName: "Beta/Docs" }] },
      ],
    } as unknown as GitHubRepositories;
    expect(mergeChoices(listing, [])).toEqual(["Acme/App", "Acme/Api", "Beta/Web", "Beta/Docs"]);
    expect(mergeChoices(listing, ["acme/*", "BETA/docs"])).toEqual(["Acme/App", "Acme/Api", "Beta/Docs"]);
    expect(covers(["ACME/*"], "acme/app")).toBe(true);
    expect(covers(["acme/api"], "acme/app")).toBe(false);

    const picked = applyPick(
      ["acme/old-missing", "acme/app", "beta/web", "beta/gone"],
      { mode: "some", list: ["ACME/*", "beta/docs", "beta/web"] },
      (e) => e === "acme/app" || e === "beta/web",
    );
    expect(picked).toEqual({ mode: "some", list: ["beta/web", "beta/gone", "ACME/*", "beta/docs"] });
  });

  test("auditCut matches Unicode code-point truncation across ASCII, emoji, lone surrogates, and long strings", () => {
    const refCut = (text: string, max = 80) => {
      const chars = [...text];
      return chars.length > max
        ? `${chars
            .slice(0, max - 1)
            .join("")
            .trimEnd()}…`
        : text;
    };
    const cases: [string, number][] = [
      ["", 80],
      ["short", 80],
      ["a".repeat(80), 80],
      ["a".repeat(81), 80],
      [`${"a".repeat(75)}     zzzz`, 80],
      ["🚀".repeat(80), 80],
      ["🚀".repeat(81), 80],
      ["🚀", 1],
      ["ab", 1],
      ["\ud83d\ud83d\ud83d", 2],
      ["x".repeat(5000), 80],
    ];
    for (const [text, max] of cases) expect(auditCut(text, max)).toBe(refCut(text, max));

    const makeRow = (action: string, details: Record<string, unknown> = {}, operation: AuditRow["operation"] = null) =>
      ({
        id: "1",
        at: "2026-01-01T00:00:00Z",
        actor: { type: "person", id: "u1", name: "User" },
        action,
        target: { type: "x", id: "x" },
        details,
        runId: null,
        channelId: null,
        channel: null,
        onBehalfOf: null,
        outcome: null,
        approval: null,
        secret: null,
        seq: null,
        hash: null,
        operationId: null,
        operation,
        cause: null,
        annotations: [],
      }) as AuditRow;
    expect(auditPhrase(t, makeRow("guardrails.dlp_detected"))).toBe("audit.change.guardrails.dlp_detected");
    expect(auditPhrase(t, makeRow("vault.item_used"))).toBe("audit.change.vault.item_used");
    expect(auditPhrase(t, makeRow("dev.pull_merged"))).toBe("devArea.audit.pull_merged");
    expect(auditPhrase(t, makeRow("run.task_cancelled"))).toBe(
      "audit.change.pattern(audit.change.verb.canceled,audit.change.area.run)",
    );
    expect(auditOperationText(t, makeRow("x", {}, { kind: "sync", summary: "Sync", count: 5 }))).toBe(
      "audit.operation.kind.sync(5)",
    );
    expect(
      auditDlp(
        t,
        makeRow("x", {
          dlp: { action: "redact", findings: [{ detector: "cpf", count: 2, samplesMasked: ["***-12"] }] },
        }),
      ),
    ).toEqual({
      action: "audit.dlpAction.redact",
      findings: [{ detector: "cpf", label: "governance.dlp.detector.cpf", count: 2, samples: ["***-12"] }],
    });
  });

  test("secret-box b64/unb64 round-trips identically with Buffer and with browser chunked fallback (> 32 KB)", async () => {
    const sizes = [0, 1, 12, 65, 16 * 1024, 70_000];
    const samples = sizes.map((n) => {
      const u = new Uint8Array(n);
      for (let i = 0; i < n; i++) u[i] = (i * 31 + 7) & 0xff;
      return u;
    });
    const backing = new Uint8Array(100);
    for (let i = 0; i < 100; i++) backing[i] = i;
    samples.push(backing.subarray(13, 77));

    const withBuffer = samples.map((u) => b64(u));
    for (let i = 0; i < samples.length; i++) {
      const encoded = withBuffer[i] ?? "";
      const sample = samples[i] ?? new Uint8Array(0);
      expect(Array.from(unb64(encoded))).toEqual(Array.from(sample));
    }

    Object.defineProperty(globalThis, "Buffer", { configurable: true, value: undefined });
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i] ?? new Uint8Array(0);
      const encoded = b64(sample);
      expect(encoded).toBe(withBuffer[i] ?? "");
      expect(Array.from(unb64(encoded))).toEqual(Array.from(sample));
    }

    const kp = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const pub = b64(await crypto.subtle.exportKey("raw", kp.publicKey));
    const secret = "s".repeat(16 * 1024);
    const box = await sealSecret(pub, secret, "aad-1");
    expect(box.v).toBe(1);
    expect(unb64(box.epk).byteLength).toBe(65);
    expect(unb64(box.iv).byteLength).toBe(12);
    expect(unb64(box.ct).byteLength).toBe(16 * 1024 + 16);
  });
});

describe("client O(N²) transforms and ai-governance exact invalidation", () => {
  test("no-quota, session-tabs eviction tie-breaking, invite-start, ai-accounts, proposals, roundWords, lab-list, person-usage", () => {
    const agents = [
      { id: "a1", ownerUserId: "u1", canManage: true, builtin: null, brain: { kind: "claude_code", computer: "C1" } },
    ] as unknown as Agent[];
    const limits = [
      {
        id: "l-expired",
        kind: "claude_code",
        provider: null,
        label: "Old",
        plan: null,
        until: "2020-01-01T00:00:00Z",
        agents: [{ id: "a1", name: "a1" }],
      },
      {
        id: "l-first",
        kind: "claude_code",
        provider: null,
        label: "First",
        plan: null,
        until: "2099-01-01T00:00:00Z",
        agents: [{ id: "a1", name: "a1" }],
      },
      {
        id: "l-second",
        kind: "claude_code",
        provider: null,
        label: "Second",
        plan: null,
        until: "2099-01-01T00:00:00Z",
        agents: [{ id: "a1", name: "a1" }],
      },
    ] as unknown as AiLimit[];
    const stuck = stuckAgents(agents, [], limits, "u1", Date.parse("2026-01-01T00:00:00Z"));
    expect(stuck[0]?.account?.title).toBe("First");
    const targets = quotaTargets(
      {
        accounts: [
          {
            id: "t1",
            kind: "claude_code",
            label: "A",
            plan: null,
            status: "active",
            mine: true,
            usage: null,
            provider: null,
            machineId: "m2",
            computer: "C2",
          },
          {
            id: "t2",
            kind: "claude_code",
            label: "B",
            plan: null,
            status: "active",
            mine: true,
            usage: null,
            provider: null,
            machineId: "m1",
            computer: "C1",
          },
        ] as unknown as AiAccounts["accounts"],
        computers: [],
      },
      false,
      (k) => k,
      stuck,
      Date.parse("2026-01-01T00:00:00Z"),
    );
    expect(targets.map((x) => x.key)).toEqual(["t2", "t1"]);

    const sameTime = "2026-12-01T10:00:00.000Z";
    const sessions = Array.from({ length: MAX_OPEN_TABS + 2 }, (_, i) => ({
      id: `tab-${i}`,
      startedAt: sameTime,
      endedAt: null,
      current: i === 0,
      title: `T${i}`,
      messages: 1,
      spans: [],
      heldRunIds: [],
      continuesId: null,
    }));
    const tabs = resolveSessionTabs({ sessions, storedKeys: sessions.map((s) => s.id) });
    expect(tabs.openKeys).toHaveLength(MAX_OPEN_TABS);
    expect(tabs.openKeys).toContain("tab-0");
    expect(tabs.openKeys).not.toContain("tab-1");
    expect(tabs.openKeys).not.toContain("tab-2");
    expect(tabs.openKeys).toContain("tab-3");

    const roles = [
      {
        id: "r0",
        name: "Everyone",
        kind: "everyone",
        position: 9,
        givable: false,
        permissions: ["post"],
        channelIds: ["c0"],
        agentIds: ["a0"],
      },
      {
        id: "r1",
        name: "Ops",
        kind: "custom",
        position: 1,
        givable: true,
        permissions: ["talk_to_agents"],
        channelIds: ["c1", "c2"],
        agentIds: ["a1"],
      },
      {
        id: "r2",
        name: "Admin",
        kind: "custom",
        position: 0,
        givable: false,
        permissions: ["administrator"],
        channelIds: ["c2", "c3"],
        agentIds: ["a2"],
      },
    ] as unknown as OrgRole[];
    expect(
      inviteStart(roles, ["r1", "r2"], { channelIds: ["c4"], agentIds: [] }, { channelIds: ["c2"], agentIds: [] }),
    ).toEqual({
      channelIds: ["c1", "c3", "c4"],
      agentIds: ["a1", "a2"],
    });
    expect(inviteReach(roles, ["r2"])).toEqual({ talks: true, admin: true });
    expect(
      invitableChannels(
        [{ id: "ch1", name: "ops", visibility: "private", isMember: false, audienceRoleIds: ["r1"] }],
        ["r1"],
      ).map((c) => c.id),
    ).toEqual(["ch1"]);
    expect(approvalCargos(roles, ["r2", "r1", "r0"])).toEqual({ given: ["r1"], leftOut: ["Admin"] });

    const plans = groupPlans([
      {
        id: "1",
        kind: "claude_code",
        label: "C",
        email: "a@x.com",
        plan: null,
        status: "active",
        ownerId: "u1",
        ownerName: "U",
        mine: true,
        usedBy: ["ag1"],
        usage: { windows: [], source: "probe", at: "2026-01-01T00:00:00Z" },
        provider: null,
        keyHint: null,
        machineId: "m1",
        providerOrgId: "orgA",
      },
      {
        id: "2",
        kind: "claude_code",
        label: "C",
        email: "A@X.COM",
        plan: null,
        status: "signed_out",
        ownerId: "u1",
        ownerName: "U",
        mine: true,
        usedBy: ["ag2"],
        usage: { windows: [], source: "probe", at: "2026-01-02T00:00:00Z" },
        provider: null,
        keyHint: null,
        machineId: "m1",
        providerOrgId: null,
      },
      {
        id: "3",
        kind: "claude_code",
        label: "C",
        email: "a@x.com",
        plan: null,
        status: "signed_out",
        statusKnown: false,
        ownerId: "u1",
        ownerName: "U",
        mine: true,
        usedBy: [],
        usage: null,
        provider: null,
        keyHint: null,
        machineId: "m1",
        providerOrgId: "orgB",
      },
    ]);
    expect(
      plans.map((p) => [p.key, p.logins.map((l) => l.id), p.usage?.at ?? null, p.signedOut.length, p.unknown.length]),
    ).toEqual([
      ["1", ["1", "2"], "2026-01-02T00:00:00Z", 1, 0],
      ["3", ["3"], null, 0, 1],
    ]);
    expect(
      ownSignIns({
        computers: [
          { machineId: "m1", name: "M1", own: { claude_code: { plan: "max", account: "1" } } },
        ] as unknown as AiAccounts["computers"],
        accounts: [{ id: "1", machineId: "m1" }] as unknown as AiAccounts["accounts"],
      }),
    ).toEqual([]);

    const deciders = decidersOf(
      { decider: { type: "admins" }, settings: [{ field: "skill", from: false, to: true }] },
      [
        { userId: "u1", name: "U1", role: "member", roleIds: [] },
        { userId: "u2", name: "U2", role: "member", roleIds: ["r-ed"] },
        { userId: "u3", name: "U3", role: "member", roleIds: ["r-other"] },
      ],
      [],
      { id: "ag", ownerUserId: null, editors: { userIds: ["u1"], roleIds: ["r-ed"] } } as unknown as Agent,
    );
    expect(deciders).toEqual(["U1", "U2"]);

    const words = roundWords(
      t,
      "en",
      {
        session: {
          keys: ["question:q2", "approval:ap1", "question:q1"],
          waiting: 3,
          agents: 2,
          seconds: 60,
          later: [],
          answered: [
            { key: "question:q1", agentId: "ag1", title: "Q1", answer: "A1" },
            { key: "question:q2", agentId: "ag2", title: "Q2", answer: "A2" },
          ],
          stopped: false,
        },
        position: 3,
        current: undefined,
        confirmed: [
          {
            id: "ap1",
            agentId: "ag1",
            status: "approved",
            tool: "t",
            title: "T",
            params: {},
            connector: null,
            scope: "read",
            email: null,
          } as unknown as Approval,
        ],
        error: null,
        meeting: null,
        answered: 3,
        left: 0,
        start: () => {},
      } as unknown as ReturnType<typeof useDecisionRound>,
      () => "Agent",
    );
    expect(words.receipts.map((r) => r.key)).toEqual(["question:q2", "approval:ap1", "question:q1"]);

    const labRows = [
      { key: "a:1" as const, name: "B", at: null },
      { key: "a:2" as const, name: "A", at: null },
      { key: "a:3" as const, name: "C", at: "2026-01-01T00:00:00Z" },
    ];
    expect(byLatest(labRows).map((r) => r.key)).toEqual(["a:3", "a:2", "a:1"]);
    const arranged = arrangeConversations(labRows, new Set(["a:1"]), [{ id: "f1", name: "F1", items: ["a:2", "a:1"] }]);
    expect(arranged.pinned.map((r) => r.key)).toEqual(["a:1"]);
    expect(arranged.folders[0]?.rows.map((r) => r.key)).toEqual(["a:2"]);
    expect(arranged.rest.map((r) => r.key)).toEqual(["a:3"]);
    expect(bySector(labRows, [{ id: "s1", name: "S1", agentIds: ["2"] }]).sectors[0]?.rows.map((r) => r.key)).toEqual([
      "a:2",
    ]);
    expect(byFolder(labRows, [{ id: "f1", name: "F1", items: ["a:3"] }]).folders[0]?.rows.map((r) => r.key)).toEqual([
      "a:3",
    ]);

    const people = [
      {
        userId: "1",
        name: "Beto",
        runs: 5,
        costUsd: 10,
        created: 2,
        lastActiveAt: "2026-01-02T00:00:00Z",
        state: "ok",
        roleIds: [],
        agents: [],
      },
      {
        userId: "2",
        name: "Alfa",
        runs: 5,
        costUsd: 20,
        created: 1,
        lastActiveAt: null,
        state: "ok",
        roleIds: [],
        agents: [],
      },
      {
        userId: "3",
        name: "Ciro",
        runs: 10,
        costUsd: 5,
        created: 3,
        lastActiveAt: "2026-01-03T00:00:00Z",
        state: "ok",
        roleIds: [],
        agents: [],
      },
    ] as unknown as PersonRow[];
    expect(sortPeople(people, "name", false, "pt-BR").map((p) => p.name)).toEqual(["Alfa", "Beto", "Ciro"]);
    expect(sortPeople(people, "runs", true, "pt-BR").map((p) => p.name)).toEqual(["Ciro", "Alfa", "Beto"]);
    expect(sortPeople(people, "last", true, "pt-BR").map((p) => p.name)).toEqual(["Ciro", "Beto", "Alfa"]);
    expect(sortPeople(people, "usage", true, "pt-BR").map((p) => p.name)).toEqual(["Alfa", "Beto", "Ciro"]);
    expect(sortPeople(people, "created", false, "pt-BR").map((p) => p.name)).toEqual(["Alfa", "Beto", "Ciro"]);
  });

  test("aiGovKeys.reviews(orgId) exact invalidation keeps cached review detail fresh (2x fewer refetches)", async () => {
    const qc = new QueryClient();
    const orgId = "org-1";
    const reviewId = "rev-1";
    qc.setQueryData(aiGovKeys.reviews(orgId), { reviews: [] });
    qc.setQueryData(aiGovKeys.review(orgId, reviewId), { review: { id: reviewId, decided: 1, cut: 0 }, items: [] });

    await qc.invalidateQueries({ queryKey: aiGovKeys.reviews(orgId), exact: true });
    expect(qc.getQueryState(aiGovKeys.reviews(orgId))?.isInvalidated).toBe(true);
    expect(qc.getQueryState(aiGovKeys.review(orgId, reviewId))?.isInvalidated).toBe(false);
    qc.clear();
  });
});
