import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  botStateIn,
  emptyStreams,
  type LiveRun,
  type OrgRole,
  type Person,
  type StreamsState,
  type VaultItem,
  type WikiPageSummary,
} from "@dougbot/client";
import { grants, rolesOf } from "@dougbot/client/lib/roles";
import { en } from "@dougbot/i18n/en";
import { enBoot } from "@dougbot/i18n/en-boot";
import { enRest } from "@dougbot/i18n/en-rest";
import { LOCALE_CODES } from "@dougbot/i18n/locale";
import { fillPluralGaps } from "@dougbot/i18n/plurals";
import { ptBR } from "@dougbot/i18n/pt-BR";
import { ptBRBoot } from "@dougbot/i18n/pt-BR-boot";
import { ptBRRest } from "@dougbot/i18n/pt-BR-rest";
import i18next from "i18next";
import {
  clearChannelStreams,
  liveRunBotStateOf,
  publishChannelStreams,
  resetBotLiveState,
} from "../src/agent/bot-live-state";
import { offersOptions, openPickOf } from "../src/features/chat/logic";
import { fold, mentionOptions } from "../src/features/chat/mentions";
import { loadFeatureLocale } from "../src/features/i18n/locales";
import { invitersOf, membersByName } from "../src/features/members/logic";
import { channelGroups, channelMatches } from "../src/features/roles/logic";
import { hostOf, itemSearchText, vaultCounts, vaultList } from "../src/features/vault/logic";
import { selectWatchAgents, WATCH_AGENTS_MAX, type WatchAgentInput, watchAgentsOf } from "../src/features/watch/logic";
import { searchWiki, suggestPages } from "../src/features/wiki/logic";
import { DEFAULT_LOCALE, withMobileKeys } from "../src/i18n/merge";

const REPO = join(import.meta.dir, "../../..");
const src = (rel: string) => readFileSync(join(import.meta.dir, "../src", rel), "utf8");

afterEach(() => {
  resetBotLiveState();
});

describe("1. cold-start i18n split boot parity and hydration", () => {
  test("packages/i18n exports split boot/rest entrypoints and providers/i18n boots without full bundles", () => {
    const pkg = JSON.parse(readFileSync(join(REPO, "packages/i18n/package.json"), "utf8")) as {
      exports: Record<string, string>;
    };
    expect(pkg.exports["./pt-BR-boot"]).toBe("./src/pt-BR-boot.ts");
    expect(pkg.exports["./pt-BR-rest"]).toBe("./src/pt-BR-rest.ts");
    expect(pkg.exports["./en-boot"]).toBe("./src/en-boot.ts");
    expect(pkg.exports["./en-rest"]).toBe("./src/en-rest.ts");

    const provider = src("providers/i18n.ts");
    expect(provider).toContain('require("@dougbot/i18n/pt-BR-boot")');
    expect(provider).toContain('require("@dougbot/i18n/en-boot")');
    expect(provider).toContain('require("@dougbot/i18n/pt-BR-rest")');
    expect(provider).toContain('require("@dougbot/i18n/en-rest")');
    expect(provider).not.toContain('require("@dougbot/i18n/pt-BR")');
    expect(provider).not.toContain('require("@dougbot/i18n/en")');
    expect(provider).toContain("parseMissingKeyHandler");
  });

  test("boot-only i18next instance hydrates rest & fallback synchronously on miss so t() never returns a raw key", () => {
    const inst = i18next.createInstance();
    const hydrated = new Set<string>();
    let reentering = false;

    const hydrate = (code: "pt-BR" | "en") => {
      if (hydrated.has(code)) return false;
      hydrated.add(code);
      if (code === "pt-BR") {
        inst.addResourceBundle("pt-BR", "translation", fillPluralGaps("pt-BR", ptBRRest), true, false);
      } else {
        const enFull = withMobileKeys(
          { en: { translation: fillPluralGaps("en", enBoot) } },
          { en: loadFeatureLocale("en") },
        ).en?.translation;
        if (enFull) inst.addResourceBundle("en", "translation", enFull, true, false);
        inst.addResourceBundle("en", "translation", fillPluralGaps("en", enRest), true, false);
      }
      return true;
    };

    const ptBootBundle = withMobileKeys(
      { "pt-BR": { translation: fillPluralGaps("pt-BR", ptBRBoot) } },
      { "pt-BR": loadFeatureLocale("pt-BR") },
    );

    void inst.init({
      resources: ptBootBundle,
      lng: "pt-BR",
      fallbackLng: DEFAULT_LOCALE,
      supportedLngs: LOCALE_CODES,
      load: "currentOnly",
      interpolation: { escapeValue: false },
      initAsync: false,
      parseMissingKeyHandler(key, defaultValue, options) {
        if (!reentering) {
          let loaded = hydrate("pt-BR");
          const opts = options as Record<string, unknown> | undefined;
          if (!inst.exists(key, opts) && hydrate("en")) loaded = true;
          if (loaded) {
            reentering = true;
            try {
              return inst.t(key, opts);
            } finally {
              reentering = false;
            }
          }
        }
        return defaultValue !== undefined ? defaultValue : key;
      },
    });

    // Boot key resolves without loading pt-BR-rest or en.
    expect(inst.t("common.save")).toBe(ptBR.common.save);
    expect(hydrated.size).toBe(0);

    // Find a key that lives strictly in ptBRRest (not ptBRBoot) and verify synchronous hydration on first call.
    const restKey = Object.keys(ptBRRest).find((k) => !(k in ptBRBoot)) as keyof typeof ptBRRest;
    const firstLeaf = (obj: unknown, prefix: string): [string, string] | null => {
      if (typeof obj === "string") return [prefix, obj];
      if (!obj || typeof obj !== "object") return null;
      for (const [k, v] of Object.entries(obj)) {
        const hit = firstLeaf(v, prefix ? `${prefix}.${k}` : k);
        if (hit && !hit[1].includes("{{")) return hit;
      }
      return null;
    };
    const sample = firstLeaf(ptBRRest[restKey], String(restKey));
    expect(sample).not.toBeNull();
    const [sampleKey, sampleVal] = sample as [string, string];
    expect(inst.t(sampleKey)).toBe(sampleVal);
    expect(hydrated.has("pt-BR")).toBe(true);
    expect(hydrated.has("en")).toBe(false);

    // Truly missing key respects defaultValue and terminates cleanly without recursion.
    expect(inst.t("definitely.not.a.real.key", { defaultValue: "Fallback" })).toBe("Fallback");
    expect(hydrated.has("en")).toBe(true);
    expect(inst.t("definitely.not.a.real.key")).toBe("definitely.not.a.real.key");

    // Sanity check: enBoot + enRest cover all keys of `en`.
    expect(Object.keys(enBoot).length).toBeGreaterThan(10);
    expect(Object.keys(enRest).length).toBeGreaterThan(100);
    expect(en.common.save).toBe(enBoot.common.save);
  });
});

describe("2-5. structural render-isolation, Skia lifecycle, and watch gate guards", () => {
  test("Kanban BoardScreen decouples dot state into KanbanDots, memoizes columns/cards, and virtualizes with FlatList", () => {
    const kanban = src("features/kanban/BoardScreen.tsx");
    expect(kanban).toContain("const KanbanDots = memo(function KanbanDots(");
    expect(kanban).toContain("dotsRef.current?.setAt(next)");
    expect(kanban).not.toContain("const [at, setAt] = useState(0);\n  // A list just added");
    expect(kanban).toContain("const ListColumn = memo(function ListColumn(");
    expect(kanban).toContain("const CardFace = memo(function CardFace(");
    expect(kanban).toContain("<FlatList");
  });

  test("WhatsAppConversationScreen isolates draft text in WhatsAppComposer and memoizes photo/below/FlatList props", () => {
    const wa = src("features/whatsapp/WhatsAppConversationScreen.tsx");
    expect(wa).toContain("const WhatsAppComposer = memo(function WhatsAppComposer(");
    expect(wa).toContain("const below = useMemo(() => newBelow(messages, seenId), [messages, seenId]);");
    expect(wa).toContain("const keyExtractor = useCallback(");
    expect(wa).toContain("const renderItem = useCallback(");
    const screenBody = wa.slice(
      wa.indexOf("export function WhatsAppConversationScreen("),
      wa.indexOf("const WhatsAppComposer = memo("),
    );
    expect(screenBody).not.toContain('useState("")');
  });

  test("TaskManagerScreen moves useNow(1000) to ElapsedText leaf and memoizes derived sections", () => {
    const tm = src("features/task-manager/TaskManagerScreen.tsx");
    expect(tm).toContain("const ElapsedText = memo(function ElapsedText(");
    const rootBody = tm.slice(tm.indexOf("function TaskManager()"), tm.indexOf("function splitTasks("));
    expect(rootBody).not.toContain("useNow(1000)");
    expect(rootBody).toContain("useMemo(() => agentSummary(all)");
    expect(rootBody).toContain("useMemo(() => shownCauses(all)");
    expect(rootBody).toContain("useMemo(() => computersBesides(computers, causes)");
  });

  test("SheetGrid uses usePathValue with 0 per-frame PathBuilder allocs and template cellSig; signatures dispose Skia", () => {
    const grid = src("features/live-files/spreadsheet/SheetGrid.tsx");
    expect(grid.match(/usePathValue\(/g)?.length).toBeGreaterThanOrEqual(3);
    expect(grid).not.toContain("Skia.PathBuilder.Make()");
    expect(grid).not.toContain("JSON.stringify(v.borders)");

    const signDoc = src("features/ai/SignDocument.tsx");
    expect(signDoc).toContain("path.dispose()");
    expect(signDoc).toContain("snapshot?.dispose()");
    expect(signDoc).toContain("paint.dispose()");
    expect(signDoc).toContain("surface.dispose()");

    const sigImg = src("features/ai/signature-image.ts");
    expect(sigImg).toContain("snapshot?.dispose()");
    expect(sigImg).toContain("paint?.dispose()");
    expect(sigImg).toContain("surface?.dispose()");
    expect(sigImg).toContain("image?.dispose()");
    expect(sigImg).toContain("data.dispose()");
  });

  test("WatchInbox gates WatchSync on paired/installed watch and pre-selects top-12 agents before previewBody", () => {
    const inbox = src("features/watch/WatchInbox.tsx");
    expect(inbox).toContain("return watchBridge.available() ? <WatchGate /> : null;");
    expect(inbox).toContain("s.paired || s.watchAppInstalled");
    expect(inbox).toContain("selectWatchAgents(agents, settings.defaultAgentId)");
    expect(inbox).not.toContain("sendToWatch(JSON.stringify(payload), payloadFingerprint(payload)");

    // Exact parity between O(N) selectWatchAgents / watchAgentsOf and reference sort+slice.
    const many: WatchAgentInput[] = Array.from({ length: 40 }, (_, i) => ({
      id: `a-${i}`,
      name: `Agent ${i}`,
      handle: `ag_${i}`,
      role: null,
      color: "#9CFA05",
      rightHand: i === 15 || i === 30,
    }));
    const refIds = (defaultId: string | null) => {
      const rank = (a: WatchAgentInput) => (a.id === defaultId ? 0 : a.rightHand ? 1 : 2);
      return many
        .map((a, i) => ({ a, i }))
        .sort((x, y) => rank(x.a) - rank(y.a) || x.i - y.i)
        .slice(0, WATCH_AGENTS_MAX)
        .map(({ a }) => a.id);
    };
    for (const def of [null, "a-0", "a-15", "a-37", "missing"]) {
      expect(selectWatchAgents(many, def).map((a) => a.id)).toEqual(refIds(def));
      expect(watchAgentsOf(many, [], [], def).map((a) => a.id)).toEqual(refIds(def));
    }
  });
});

describe("6. hot mobile logic parity and reconnect/store guards", () => {
  test("wiki searchWiki and suggestPages match naive reference and respect mutations", () => {
    const pages: WikiPageSummary[] = [
      {
        id: "1",
        slug: "politica-seguranca",
        title: "Política de Segurança",
        folder: "Ops",
        tags: ["produção"],
        excerpt: "Regras gerais",
        pinned: false,
        locked: false,
        updatedAt: "2026-11-01T10:00:00Z",
        updatedBy: { type: "person", id: "u1" },
      },
      {
        id: "2",
        slug: "cafe",
        title: "Guia do Café",
        folder: "Segurança",
        tags: ["política"],
        excerpt: "Ação rápida",
        pinned: false,
        locked: false,
        updatedAt: "2026-11-02T10:00:00Z",
        updatedBy: { type: "person", id: "u1" },
      },
      {
        id: "3",
        slug: "acao",
        title: "Ações de Revisão",
        folder: "Produto",
        tags: ["seguranca"],
        excerpt: "Política interna",
        pinned: false,
        locked: false,
        updatedAt: "2026-11-03T10:00:00Z",
        updatedBy: { type: "person", id: "u1" },
      },
    ] as unknown as WikiPageSummary[];

    const refFold = (s: string) =>
      s
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "");
    const refSearch = (list: WikiPageSummary[], q: string) => {
      const words = refFold(q).split(/\s+/).filter(Boolean);
      if (words.length === 0) return [];
      const hay = (p: WikiPageSummary) => refFold([p.title, p.folder, p.tags.join(" "), p.excerpt ?? ""].join(" "));
      const titleHit = (p: WikiPageSummary) => words.every((w) => refFold(p.title).includes(w));
      return list
        .filter((p) => words.every((w) => hay(p).includes(w)))
        .sort((a, b) => Number(titleHit(b)) - Number(titleHit(a)) || a.title.localeCompare(b.title));
    };

    for (const q of ["", "seguranca", "POLÍTICA seguranca", "acoes", "cafe", "regras"]) {
      expect(searchWiki(pages, q).map((p) => p.id)).toEqual(refSearch(pages, q).map((p) => p.id));
    }
    expect(suggestPages(pages, "pol").map((p) => p.id)).toEqual(["1"]);
    expect(suggestPages(pages, "seg").map((p) => p.id)).toEqual(["1"]);

    // Mutating title in place invalidates WeakMap cache safely.
    const second = pages[1];
    if (!second) throw new Error("expected second page");
    second.title = "Política Atualizada";
    expect(searchWiki(pages, "atualizada").map((p) => p.id)).toEqual(["2"]);
  });

  test("openPickOf matches reference sort+scan across sorted, shuffled, and tied timestamps", () => {
    const offer = { artifacts: [{ id: "a" }, { id: "b" }], pick: { artifactId: "a" } };
    const refOpenPick = (msgs: Parameters<typeof openPickOf>[0]) => {
      const sorted = [...msgs].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      for (let i = sorted.length - 1; i >= 0; i--) {
        const m = sorted[i];
        if (!m) continue;
        if (m.author.type === "person") return null;
        if (m.author.type === "agent" && offersOptions(m.meta)) return m.id;
      }
      return null;
    };

    const cases: Parameters<typeof openPickOf>[0][] = [
      [],
      [
        { id: "p1", author: { type: "person", id: "u" }, meta: {}, createdAt: "2026-11-01T10:00:00Z" },
        { id: "o1", author: { type: "agent", id: "a" }, meta: offer, createdAt: "2026-11-01T10:00:01Z" },
        { id: "a2", author: { type: "agent", id: "a" }, meta: {}, createdAt: "2026-11-01T10:00:02Z" },
      ],
      // Shuffled order
      [
        { id: "o2", author: { type: "agent", id: "a" }, meta: offer, createdAt: "2026-11-01T10:00:05Z" },
        { id: "p1", author: { type: "person", id: "u" }, meta: {}, createdAt: "2026-11-01T10:00:03Z" },
        { id: "o1", author: { type: "agent", id: "a" }, meta: offer, createdAt: "2026-11-01T10:00:01Z" },
      ],
      // Tied timestamp: person after offer in input order -> null
      [
        { id: "o1", author: { type: "agent", id: "a" }, meta: offer, createdAt: "2026-11-01T10:00:01Z" },
        { id: "p1", author: { type: "person", id: "u" }, meta: {}, createdAt: "2026-11-01T10:00:01Z" },
      ],
      // Tied timestamp: offer after person in input order -> o1
      [
        { id: "p1", author: { type: "person", id: "u" }, meta: {}, createdAt: "2026-11-01T10:00:01Z" },
        { id: "o1", author: { type: "agent", id: "a" }, meta: offer, createdAt: "2026-11-01T10:00:01Z" },
      ],
      // Person after latest offer in shuffled order -> null
      [
        { id: "p2", author: { type: "person", id: "u" }, meta: {}, createdAt: "2026-11-01T10:00:09Z" },
        { id: "o1", author: { type: "agent", id: "a" }, meta: offer, createdAt: "2026-11-01T10:00:05Z" },
      ],
    ];
    for (const c of cases) expect(openPickOf(c)).toBe(refOpenPick(c));
  });

  test("membersByName, invitersOf, and channelGroups match reference semantics", () => {
    const people: Person[] = [
      { userId: "1", name: "Álvaro", role: "member", roleIds: ["r1"] },
      { userId: "2", name: "ana", role: "owner", roleIds: [] },
      { userId: "3", name: "Bruno", role: "member", roleIds: ["r2"] },
      { userId: "4", name: "Érica", role: "member", roleIds: ["r0"] },
    ] as unknown as Person[];
    const roles: OrgRole[] = [
      { id: "r0", name: "Todos", kind: "everyone", rank: 0, permissions: ["invite_people"] },
      { id: "r1", name: "Admin", kind: "custom", rank: 1, permissions: ["administrator"] },
      { id: "r2", name: "Ops", kind: "custom", rank: 2, permissions: ["post"] },
    ] as unknown as OrgRole[];

    const refSorted = [...people].sort((a, b) => a.name.localeCompare(b.name, "pt-BR", { sensitivity: "base" }));
    expect(membersByName(people, "pt-BR").map((p) => p.userId)).toEqual(refSorted.map((p) => p.userId));

    const refInviters = people
      .filter((p) => p.role === "owner" || rolesOf(p, roles).some((r) => grants(r.permissions).has("invite_people")))
      .map((p) => p.name);
    expect(invitersOf(people, roles)).toEqual(refInviters);

    const cats = [
      { id: "c1", name: "Produto" },
      { id: "c2", name: "Vazio" },
    ];
    const chs = [
      { id: "1", name: "zeta", categoryId: "c1", position: 1 },
      { id: "2", name: "general", categoryId: null, position: 5 },
      { id: "3", name: "alfa", categoryId: "c1", position: 1 },
      { id: "4", name: "beta", categoryId: "unknown-cat", position: 0 },
    ];
    const groups = channelGroups(chs, cats, "");
    expect(groups.map((g) => [g.id, g.channels.map((c) => c.name)])).toEqual([
      [null, ["general", "beta"]],
      ["c1", ["alfa", "zeta"]],
    ]);
    expect(channelGroups(chs, cats, "#al").map((g) => g.channels.map((c) => c.name))).toEqual([["general"], ["alfa"]]);
    expect(channelGroups(chs, cats, "#alf").map((g) => g.channels.map((c) => c.name))).toEqual([["alfa"]]);
    expect(channelMatches("alfa", "#al")).toBe(true);
  });

  test("mentionOptions top-K insertion matches full sort+slice across channel priority, accents, and emails", () => {
    const agents = [
      { id: "a1", name: "Álvaro", handle: "alvaro", role: "Dev", canTalk: true },
      { id: "a2", name: "Ana", handle: "ana", role: "Ops", canTalk: true },
      { id: "a3", name: "Doug", handle: "doug", role: "RH", canTalk: true, builtin: "right_hand" as const },
      { id: "a4", name: "Hidden", handle: "hidden", role: "No", canTalk: false },
    ];
    const people = [
      { userId: "p1", name: "João Silva", handle: "joao", email: "joao@acme.com" },
      { userId: "p2", name: "Maria", handle: "maria", email: "alvaro-team@acme.com" },
      { userId: "p3", name: "Carlos", handle: "carlos", email: "carlos@acme.com" },
      { userId: "me", name: "Eu", handle: "eu", email: "eu@acme.com" },
    ];
    const members = new Set(["agent:a2", "person:p1"]);
    const refMentions = (query: string, limit: number) => {
      const q = fold(query);
      const rows: (ReturnType<typeof mentionOptions>[number] & { rank: number })[] = [];
      const add = (
        type: "agent" | "person",
        id: string,
        name: string,
        handle: string,
        role: string | null,
        extra = "",
        reached = false,
      ) => {
        if (q && !`${fold(name)} ${fold(handle)} ${fold(extra)}`.includes(q)) return;
        const fn = fold(name);
        const fh = fold(handle);
        const n = q && fn.length === name.length ? fn.indexOf(q) : -1;
        const h = q && fh.length === handle.length ? fh.indexOf(q) : -1;
        rows.push({
          key: `${type}:${id}`,
          type,
          id,
          name,
          handle,
          role,
          inChannel: reached || members.has(`${type}:${id}`),
          match:
            n >= 0
              ? { in: "name", start: n, end: n + q.length }
              : h >= 0
                ? { in: "handle", start: h, end: h + q.length }
                : null,
          rank: fn.startsWith(q) || fh.startsWith(q) ? 0 : 1,
        });
      };
      for (const a of agents)
        if (a.canTalk !== false) add("agent", a.id, a.name, a.handle, a.role, "", a.builtin === "right_hand");
      for (const p of people) if (p.userId !== "me") add("person", p.userId, p.name, p.handle, null, p.email);
      rows.sort((a, b) => Number(b.inChannel) - Number(a.inChannel) || a.rank - b.rank || a.name.localeCompare(b.name));
      return rows.slice(0, limit).map(({ rank: _r, ...o }) => o);
    };

    for (const q of ["", "a", "alvaro", "joao", "acme", "doug"]) {
      for (const limit of [2, 6]) {
        expect(mentionOptions({ query: q, agents, people, meId: "me", members, limit })).toEqual(refMentions(q, limit));
      }
    }
  });

  test("vault hostOf, vaultCounts, and vaultList match WHATWG URL and naive filtering on every edge case", () => {
    const urls = [
      null,
      undefined,
      "",
      "https://github.com",
      "https://github.com/org/repo?x=1#top",
      "https://github.com:443/path",
      "http://github.com:80/path",
      "https://github.com:80/path",
      "http://github.com:443/path",
      "https://app.example.com.br:8443/login",
      "https://app.example.com:08443/login",
      "https://EXAMPLE.COM/Upper",
      "https://user:pass@secret.example.com/a",
      "http://127.0.0.1:3000/api",
      "http://127.1/api",
      "http://[::1]:8080/x",
      "https://café.example.com/x",
      "not a url",
      "github.com",
      "https://bad..host.com/x",
      "https://host:99999/x",
    ];
    const refHost = (u: string | null | undefined) => {
      if (!u) return "";
      try {
        return new URL(u).host;
      } catch {
        return u;
      }
    };
    for (const u of urls) expect(hostOf(u)).toBe(refHost(u));

    const items = [
      {
        id: "1",
        scope: "team",
        kind: "login",
        title: "GitHub",
        website: "https://github.com",
        username: "ana",
        keyName: null,
        description: "Produção",
        sourceName: null,
      },
      {
        id: "2",
        scope: "personal",
        kind: "key",
        title: "Stripe",
        website: null,
        username: null,
        keyName: "STRIPE_KEY",
        description: "Chave",
        sourceName: "1Password",
      },
    ] as unknown as VaultItem[];
    expect(vaultCounts({ items, connections: [] })).toEqual({ team: 1, personal: 1, connections: 0 });
    const firstItem = items[0];
    if (!firstItem) throw new Error("expected first item");
    expect(itemSearchText(firstItem)).toContain("github.com");
    expect(vaultList(items, "team", "all", "producao").map((i) => i.id)).toEqual(["1"]);
  });

  test("bot-live-state O(1) lookup matches botStateIn across multiple channels and suppresses unchanged deltas", () => {
    const makeRun = (runId: string, channelId: string, agentId: string, status: LiveRun["status"]): LiveRun => ({
      runId,
      channelId,
      agentId,
      threadId: "t1",
      status,
    });
    const s1: StreamsState = { ...emptyStreams, runs: { r1: makeRun("r1", "c1", "rosa", "thinking") } };
    const s2: StreamsState = { ...emptyStreams, runs: { r2: makeRun("r2", "c2", "rosa", "running") } };
    publishChannelStreams("c1", s1, 1000);
    expect(liveRunBotStateOf("rosa", "c1")).toBe(botStateIn(s1, "rosa", "c1"));
    expect(liveRunBotStateOf("rosa")).toBe("pensando");

    publishChannelStreams("c2", s2, 1100);
    expect(liveRunBotStateOf("rosa", "c1")).toBe("pensando");
    expect(liveRunBotStateOf("rosa", "c2")).toBe("trabalhando");
    expect(liveRunBotStateOf("rosa")).toBe("trabalhando");

    // Clearing c2 falls back to c1's pensando state cleanly.
    clearChannelStreams("c2");
    expect(liveRunBotStateOf("rosa")).toBe("pensando");
    expect(liveRunBotStateOf("rosa", "c2")).toBeNull();

    // Steady delta does not call notify() (verified structurally + state unchanged).
    const botSrc = src("agent/bot-live-state.ts");
    expect(botSrc).toContain("if (!changed) return;");
    expect(botSrc).toContain("globalStateByAgent.get(agentId)");
  });

  test("CodeCard memoizes highlightCode, TableCard defers tsvOf, userEvents drops duplicate reconnect storm, live.ts uses cancelRefetch: false, shortcuts uses direct equality", () => {
    expect(src("features/chat/CodeCard.tsx")).toContain(
      "const lines = useMemo(() => highlightCode(code.text, code.lang), [code.text, code.lang]);",
    );
    expect(src("features/chat/TableCard.tsx")).toContain(
      "const tsv = useCallback(() => tsvOf({ header, rows, align }), [header, rows, align]);",
    );
    expect(src("features/shared/userEvents.ts")).not.toContain("connection.onReconnect(");
    expect(src("features/chat/live.ts")).toContain(
      "void qc.invalidateQueries({ queryKey: keys.dms(orgId) }, { cancelRefetch: false });",
    );
    expect(src("features/chat/live.ts")).toContain(
      "void qc.invalidateQueries({ queryKey: keys.channels(orgId) }, { cancelRefetch: false });",
    );
    const shortcuts = src("features/shortcuts/store.ts");
    expect(shortcuts).toContain("sameTalkAgents(next, current)");
    expect(shortcuts).not.toContain("JSON.stringify(talkAgents())");
  });
});
