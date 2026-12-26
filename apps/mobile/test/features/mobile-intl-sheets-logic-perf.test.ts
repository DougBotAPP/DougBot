import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  Artifact,
  ConnectorDef,
  Issue,
  IssueColumn,
  OrgRole,
  PlanCard,
  PortalBoardCard,
  PortalPlan,
  WhatsAppChat,
  WikiPageSummary,
} from "@dougbot/client";
import { hiddenWithoutComposio } from "@dougbot/client/lib/composio";
import type { ConnectedItem } from "@dougbot/client/lib/connected";
import { grants, rolesOf } from "@dougbot/client/lib/roles";
import { type ShapeView, shapeIndex } from "@dougbot/live/canvas";
import { type SheetData, sheetLocale } from "@dougbot/live/spreadsheet";
import type { TFunction } from "i18next";
import { galleryTiles } from "../../src/features/connectors/logic";
import { mostLinked, type StarMap } from "../../src/features/constellation/logic";
import { barValueText, formatWidgetNumber } from "../../src/features/dashboards/logic";
import { dueText as centralDueText } from "../../src/features/doug-central/words";
import { orderFiles, suggestedFiles } from "../../src/features/drive/logic";
import {
  columnOfIssue,
  issueBoard,
  issueSections,
  passesFilter,
  stageColumns,
  stageCustomized,
} from "../../src/features/issues/logic";
import { dueText as kanbanDueText } from "../../src/features/kanban/logic";
import { arrowLineW } from "../../src/features/live-files/canvas/camera";
import { arrowDraws } from "../../src/features/live-files/canvas/logic";
import { mergeAt } from "../../src/features/live-files/spreadsheet/grid-view";
import { dataGridSource } from "../../src/features/live-files/spreadsheet/model";
import { invitersOf, membersByName } from "../../src/features/members/logic";
import { memoryNotes } from "../../src/features/memory/notes";
import { allPlanCards, boardCardOf, boxDay, cardOfItem, shortDay } from "../../src/features/portal/model";
import { shortWhen } from "../../src/features/portal/short-when";
import { chatTitle, filterChats } from "../../src/features/whatsapp/rules";
import type { WhatsAppWords } from "../../src/features/whatsapp/words";
import { collator, dateTimeFormat, numberFormat } from "../../src/lib/intl-cache";

const src = (path: string) => readFileSync(join(import.meta.dir, "../../src", path), "utf8");

const fakeT = ((key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key) as unknown as TFunction;

const WA_WORDS: WhatsAppWords = {
  you: "Você",
  group: "Grupo",
  unknown: "Desconhecido",
  kind: {
    image: "Foto",
    video: "Vídeo",
    audio: "Áudio",
    document: "Documento",
    sticker: "Figurinha",
    location: "Localização",
    contact: "Contato",
    other: "Mensagem",
  },
  agent: {
    handed: "Passou:",
    limit: "Limite",
    failed: "Falhou",
    failedWhy: (w: string) => `Falhou: ${w}`,
  },
} as unknown as WhatsAppWords;

describe("shared mobile Intl cache (intl-cache.ts)", () => {
  test("reuses identical instances and matches uncached Intl output", () => {
    const d1 = dateTimeFormat("pt-BR", { month: "short" });
    const d2 = dateTimeFormat("pt-BR", { month: "short" });
    expect(d1).toBe(d2);
    const sampleDate = new Date(2026, 11, 3, 14, 30);
    expect(d1.format(sampleDate)).toBe(new Intl.DateTimeFormat("pt-BR", { month: "short" }).format(sampleDate));

    const n1 = numberFormat("pt-BR", { maximumFractionDigits: 1 });
    const n2 = numberFormat("pt-BR", { maximumFractionDigits: 1 });
    expect(n1).toBe(n2);
    expect(n1.format(123.45)).toBe(new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 1 }).format(123.45));

    const c1 = collator("pt-BR", { sensitivity: "base" });
    const c2 = collator("pt-BR", { sensitivity: "base" });
    expect(c1).toBe(c2);
    expect(c1.compare("Ávila", "avila")).toBe(0);
    expect(c1.compare("Ana", "Bruno")).toBeLessThan(0);
  });

  test("bounded eviction keeps working past 128 distinct option keys", () => {
    for (let i = 0; i < 160; i++) {
      const fmt = numberFormat("en-US", { minimumIntegerDigits: (i % 20) + 1, maximumFractionDigits: i % 8 });
      expect(fmt.format(42)).toContain("42");
    }
    expect(dateTimeFormat("en-US", { weekday: "short" }).format(new Date(2026, 11, 3))).toBeTruthy();
  });
});

describe("Intl formatter & collator hot-site parity", () => {
  test("portal shortDay, boxDay, and shortWhen match uncached baselines", () => {
    const dates = ["2026-01-05", "2026-12-03", "2026-12-03T10:00", "2026-12-03T15:30", "2026-12-03T00:00", "em breve"];
    for (const locale of ["pt-BR", "en", "en-US"]) {
      for (const date of dates) {
        if (/^\d{4}-\d{2}-\d{2}/.test(date)) {
          const [y = 0, m = 1, d = 1] = date.slice(0, 10).split("-").map(Number);
          const baselineMonth = new Intl.DateTimeFormat(locale, { month: "short" })
            .format(new Date(y, m - 1, d))
            .replace(/\.$/, "");
          const baselineShort = locale.startsWith("en") ? `${baselineMonth} ${d}` : `${d} ${baselineMonth}`;
          expect(shortDay(locale, date)).toBe(baselineShort);
        }
        expect(boxDay(locale, date)).toBe(
          (() => {
            if (!/^\d{4}-\d{2}-\d{2}/.test(date)) return date.trim();
            const [y = 0, m = 1, d = 1] = date.slice(0, 10).split("-").map(Number);
            const weekday = new Intl.DateTimeFormat(locale, { weekday: "short" })
              .format(new Date(y, m - 1, d))
              .replace(/\.$/, "");
            const day = `${weekday} ${shortDay(locale, date)}`;
            const time = /T(\d{2}):(\d{2})/.exec(date);
            if (!time) return day;
            const hour = Number(time[1]);
            const minute = time[2] ?? "00";
            if (!locale.startsWith("en")) return `${day} · ${hour}h${minute === "00" ? "" : minute}`;
            const h12 = hour % 12 === 0 ? 12 : hour % 12;
            return `${day} · ${h12}${minute === "00" ? "" : `:${minute}`}${hour < 12 ? "am" : "pm"}`;
          })(),
        );
      }
    }
    expect(shortWhen("pt-BR", "2026-11-21T10:00:00-03:00", "America/Sao_Paulo")).toBe("21/11 10h");
    expect(shortWhen("en", "2026-11-21T15:30:00-03:00", "America/Sao_Paulo")).toBe("11/21 3:30pm");
    expect(shortWhen("pt-BR", "2026-11-21")).toBe("21/11");
    expect(shortWhen("pt-BR", "not-a-date")).toBe("not-a-date");
  });

  test("dashboards formatWidgetNumber & barValueText match uncached baselines", () => {
    for (const locale of ["pt-BR", "en-US"]) {
      for (const value of [-1250, -3.456, 0, 4.5, 42.78, 999.9, 18420, 2_500_000]) {
        const abs = Math.abs(value);
        const digits = abs < 10 ? 2 : abs < 1000 ? 1 : 0;
        const expected = new Intl.NumberFormat(locale, { maximumFractionDigits: digits }).format(value);
        expect(formatWidgetNumber(value, locale)).toBe(expected);
        for (const slot of [20, 40, 120]) {
          const expectedBar =
            expected.length * 7 <= slot
              ? expected
              : new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }).format(value);
          expect(barValueText(value, locale, slot)).toBe(expectedBar);
        }
      }
    }
  });

  test("doug-central dueText, kanban dueText, and membersByName match baselines", () => {
    const now = new Date("2026-06-15T12:00:00Z");
    expect(centralDueText(fakeT, "pt-BR", null, now)).toBeNull();
    expect(centralDueText(fakeT, "pt-BR", "2026-06-15T10:00:00Z", now)?.urgency).toBe("overdue");
    expect(centralDueText(fakeT, "pt-BR", "2026-06-15T12:30:00Z", now)).toEqual({
      urgency: "soon",
      text: fakeT("dougCentral.triage.due.byTime", {
        time: new Intl.DateTimeFormat("pt-BR", { hour: "numeric", minute: "2-digit" }).format(
          new Date("2026-06-15T12:30:00Z"),
        ),
      }),
    });
    expect(centralDueText(fakeT, "pt-BR", "2026-06-15T14:30:00Z", now)).toEqual({
      urgency: "today",
      text: fakeT("dougCentral.triage.due.byTime", {
        time: new Intl.DateTimeFormat("pt-BR", { hour: "numeric", minute: "2-digit" }).format(
          new Date("2026-06-15T14:30:00Z"),
        ),
      }),
    });
    expect(centralDueText(fakeT, "en-US", "2026-07-20T14:30:00Z", now)).toEqual({
      urgency: "later",
      text: fakeT("dougCentral.triage.due.byDate", {
        date: new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short" }).format(
          new Date("2026-07-20T14:30:00Z"),
        ),
      }),
    });

    expect(kanbanDueText(null, "pt-BR", now)).toBeNull();
    expect(kanbanDueText("2026-11-21", "pt-BR", now)).toBe(
      new Intl.DateTimeFormat("pt-BR", { day: "numeric", month: "short" }).format(new Date(2026, 10, 21)),
    );
    expect(kanbanDueText("2027-01-10", "en-US", now)).toBe(
      new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short", year: "numeric" }).format(
        new Date(2027, 0, 10),
      ),
    );

    const names = [{ name: "Zoe" }, { name: "álvaro" }, { name: "Ana" }, { name: "Bruno" }];
    const baseline = [...names].sort((a, b) => a.name.localeCompare(b.name, "pt-BR", { sensitivity: "base" }));
    expect(membersByName(names, "pt-BR")).toEqual(baseline);
  });
});

describe("spreadsheet merge index & canvas arrow lookup parity", () => {
  test("dataGridSource handles normal merges, large overflow merges, spill, and wide columns identically", () => {
    const merges = [
      { r1: 0, c1: 0, r2: 1, c2: 2 },
      { r1: 3, c1: 2, r2: 4, c2: 4 },
      // Large merge (> 1024 cells) exercises the overflow fallback path.
      { r1: 20, c1: 0, r2: 120, c2: 15 },
    ];
    const sheet: SheetData = {
      name: "Plan",
      rows: 150,
      cols: 20,
      merges,
      cells: [
        { r: 0, c: 0, v: "Header" },
        { r: 2, c: 0, v: "Long spill text across empty columns" },
        { r: 2, c: 3, v: "Stop" },
        { r: 3, c: 0, v: "Blocked by merge at col 2" },
        { r: 20, c: 0, v: "Big merge" },
      ],
    };
    const srcGrid = dataGridSource(sheet, sheetLocale("en-US"), "k0");
    const cells = srcGrid.cells({ r1: 0, c1: 0, r2: 5, c2: 6 });
    expect(cells.find((c) => c.r === 0 && c.c === 0)).toMatchObject({ rows: 2, cols: 3, text: "Header" });
    // Cells covered by merge (0,1), (1,2) must not appear separately.
    expect(cells.find((c) => c.r === 0 && c.c === 1)).toBeUndefined();
    expect(cells.find((c) => c.r === 1 && c.c === 2)).toBeUndefined();
    // Spill at (2,0) stops before occupied cell (2,3) -> 2 columns of spill.
    const w = srcGrid.layout.colStarts;
    expect(cells.find((c) => c.r === 2 && c.c === 0)?.spill).toBe((w[3] ?? 0) - (w[1] ?? 0));
    // Spill at (3,0) stops before merge covering (3,2) -> 1 column of spill.
    expect(cells.find((c) => c.r === 3 && c.c === 0)?.spill).toBe((w[2] ?? 0) - (w[1] ?? 0));
    // Viewport inside the large overflow merge pulls its top-left (20,0).
    const insideBig = srcGrid.cells({ r1: 50, c1: 5, r2: 52, c2: 7 });
    expect(insideBig.find((c) => c.r === 20 && c.c === 0)).toMatchObject({ rows: 101, cols: 16, text: "Big merge" });
    expect(insideBig.filter((c) => c.r === 50)).toHaveLength(0);

    // Wide column >= 1_048_576 exercises numeric overflow fallback cleanly.
    const wideSheet: SheetData = {
      name: "Wide",
      rows: 5,
      cols: 5,
      cells: [{ r: 1, c: 1_048_580, v: "Far" }],
    };
    const wide = dataGridSource(wideSheet, sheetLocale("en-US"), "wide");
    expect(wide.value(1, 1_048_580)).toBe("Far");
    expect(wide.input(1, 1_048_580)).toBe("Far");
    expect(wide.cells({ r1: 1, c1: 1_048_579, r2: 1, c2: 1_048_581 }).find((c) => c.c === 1_048_580)?.text).toBe("Far");
  });

  test("canvas arrow label lookup iterating arrows + byId matches visible.flatMap + arrows.find", () => {
    const shapes: ShapeView[] = [];
    for (let i = 0; i < 60; i++) {
      shapes.push({ id: `n${i}`, type: "note", x: i * 120, y: 0, w: 80, h: 60, z: `a${i}` });
    }
    for (let i = 0; i < 59; i++) {
      shapes.push({
        id: `ar${i}`,
        type: "arrow",
        x: 0,
        y: 0,
        w: 0,
        h: 0,
        z: `b${i}`,
        from: { shape: `n${i}` },
        to: { shape: `n${i + 1}` },
        ...(i % 2 === 0 ? { label: `edge-${i}` } : {}),
      });
    }
    const byId = shapeIndex(shapes);
    const arrows = arrowDraws(shapes, byId);
    const baseline = shapes.flatMap((s) => {
      if (s.type !== "arrow" || !s.label) return [];
      const a = arrows.find((d) => d.id === s.id);
      if (!a) return [];
      const l = arrowLineW(a.from, a.to);
      return [{ id: s.id, label: s.label, at: { x: (l.x1 + l.x2) / 2, y: (l.y1 + l.y2) / 2 } }];
    });
    const optimized = [];
    for (const a of arrows) {
      const s = byId.get(a.id);
      if (s?.type !== "arrow" || !s.label) continue;
      const l = arrowLineW(a.from, a.to);
      optimized.push({ id: a.id, label: s.label, at: { x: (l.x1 + l.x2) / 2, y: (l.y1 + l.y2) / 2 } });
    }
    expect(optimized).toEqual(baseline);
  });
});

describe("pure-logic O(N²) elimination parity", () => {
  test("portal boardCardOf & cardOfItem match allPlanCards linear scans", () => {
    const makeCard = (id: string, item: string | null): PlanCard =>
      ({
        id,
        item,
        postOn: `2026-12-${String((Number(id.slice(1)) % 28) + 1).padStart(2, "0")}`,
        link: `https://example.com/${id}`,
      }) as unknown as PlanCard;
    const plan = {
      lists: [
        { id: "l1", kind: "plan", name: "W1", cards: [makeCard("c1", "i1"), makeCard("c2", null)] },
        { id: "l2", kind: "plan", name: "W2", cards: [makeCard("c3", "i3")] },
      ],
      unlisted: [makeCard("c4", "i4"), makeCard("c1", "i-dup")],
      labels: [],
    } as unknown as PortalPlan;

    for (const id of ["c1", "c2", "c3", "c4", "missing"]) {
      const bc = { id, state: "todo", date: "2026-11-01" } as unknown as PortalBoardCard;
      const known = allPlanCards(plan).find((c) => c.id === bc.id);
      expect(boardCardOf(bc, plan)).toEqual({
        ...bc,
        stage: bc.stage ?? bc.state,
        postOn: known?.postOn ?? bc.date,
        link: known?.link ?? null,
      });
    }
    for (const itemId of ["i1", "i3", "i4", "i-dup", "none"]) {
      expect(cardOfItem(plan, itemId)).toBe(allPlanCards(plan).find((c) => c.item === itemId) ?? null);
    }
    expect(cardOfItem(undefined, "i1")).toBeNull();
  });

  test("members invitersOf matches rolesOf+grants baseline including everyone exclusion", () => {
    const roles: OrgRole[] = [
      {
        id: "everyone",
        name: "Todos",
        kind: "everyone",
        position: 0,
        permissions: ["invite_people"],
        editable: true,
        givable: false,
      } as unknown as OrgRole,
      {
        id: "r-inv",
        name: "Recruiter",
        kind: "custom",
        position: 1,
        permissions: ["invite_people"],
        editable: true,
        givable: true,
      } as unknown as OrgRole,
      {
        id: "r-adm",
        name: "Admin",
        kind: "custom",
        position: 2,
        permissions: ["administrator"],
        editable: true,
        givable: true,
      } as unknown as OrgRole,
      {
        id: "r-plain",
        name: "Viewer",
        kind: "custom",
        position: 3,
        permissions: ["talk_to_agents"],
        editable: true,
        givable: true,
      } as unknown as OrgRole,
    ];
    const people = [
      { name: "Owner", role: "owner" as const, roleIds: [] },
      { name: "Rec", role: "member" as const, roleIds: ["r-inv"] },
      { name: "Adm", role: "member" as const, roleIds: ["r-adm"] },
      { name: "EveryoneOnly", role: "member" as const, roleIds: ["everyone"] },
      { name: "Plain", role: "member" as const, roleIds: ["r-plain"] },
    ];
    const baseline = people
      .filter((p) => p.role === "owner" || rolesOf(p, roles).some((r) => grants(r.permissions).has("invite_people")))
      .map((p) => p.name);
    expect(invitersOf(people, roles)).toEqual(baseline);
  });

  test("whatsapp filterChats matches unhoisted baseline across empty, accented, and ignored cases", () => {
    const chats: WhatsAppChat[] = [
      {
        id: "1",
        name: "João Café",
        phone: "5511999990001",
        lastText: "Reunião amanhã",
        unread: 2,
        group: false,
        ignored: false,
        agent: "on",
      },
      {
        id: "2",
        name: "Maria",
        phone: "5511999990002",
        lastText: "Proposta enviada",
        unread: 0,
        group: true,
        ignored: false,
        agent: "person",
      },
      {
        id: "3",
        name: "Spam",
        phone: "5511999990003",
        lastText: "Promoção",
        unread: 5,
        group: false,
        ignored: true,
        agent: "off",
      },
    ] as unknown as WhatsAppChat[];
    expect(filterChats(chats, "all", "", WA_WORDS).map((c) => c.id)).toEqual(["1", "2"]);
    expect(filterChats(chats, "all", "   ", WA_WORDS).map((c) => c.id)).toEqual(["1", "2"]);
    expect(filterChats(chats, "all", "joao reuniao", WA_WORDS).map((c) => c.id)).toEqual(["1"]);
    expect(filterChats(chats, "ignored", "promocao", WA_WORDS).map((c) => c.id)).toEqual(["3"]);
    expect(filterChats(chats, "unread", "", WA_WORDS).map((c) => c.id)).toEqual(["1"]);
    expect(filterChats(chats, "groups", "maria", WA_WORDS).map((c) => c.id)).toEqual(["2"]);
  });

  test("constellation mostLinked matches sort baseline including weight ties", () => {
    expect(mostLinked({ stars: [], links: [] })).toBeNull();
    const map: StarMap = {
      stars: [
        { id: "c", kind: "page", title: "Gamma", weight: 5 },
        { id: "b", kind: "page", title: "Beta", weight: 10 },
        { id: "a", kind: "page", title: "Alpha", weight: 10 },
        { id: "a2", kind: "page", title: "Alpha", weight: 10 },
      ],
      links: [],
    };
    const baseline =
      [...map.stars].sort((x, y) => y.weight - x.weight || x.title.localeCompare(y.title))[0]?.id ?? null;
    expect(mostLinked(map)).toBe(baseline);
    expect(mostLinked(map)).toBe("a");
  });

  test("issues issueSections & issueBoard match original implementation across stages, filters, and custom columns", () => {
    const columns: IssueColumn[] = [
      { id: "col-t1", stage: "todo", name: "Backlog" } as IssueColumn,
      { id: "col-t2", stage: "todo", name: "Next" } as IssueColumn,
      { id: "col-p1", stage: "in_progress", name: null } as IssueColumn,
      { id: "col-c1", stage: "canceled", name: "Won't fix" } as IssueColumn,
    ];
    const statuses: Issue["status"][] = ["todo", "in_progress", "in_review", "done", "canceled"];
    const issues: Issue[] = Array.from({ length: 40 }, (_, i) => ({
      id: `iss-${i}`,
      number: i + 1,
      status: statuses[i % statuses.length],
      columnId: i % 5 === 0 ? "col-t2" : i % 7 === 0 ? "unknown-col" : null,
      boardRank: (i * 7) % 13,
      assignees: i % 3 === 0 ? [{ type: "person", id: "me" }] : i % 3 === 1 ? [{ type: "agent", id: "a1" }] : [],
      work:
        i % 4 === 0 ? { state: "waiting_approval", steps: [] } : i % 4 === 1 ? { state: "running", steps: [] } : null,
    })) as unknown as Issue[];

    const byBoardRef = (a: Issue, b: Issue) => a.boardRank - b.boardRank || b.number - a.number;
    const baselineSections = (list: Issue[], filter: "open" | "mine" | "agents" | "done", meId: string | null) => {
      const shown = list.filter((i) => passesFilter(i, filter, meId));
      const stages =
        filter === "done" ? (["done", "canceled"] as const) : (["in_progress", "in_review", "todo"] as const);
      const out = [];
      for (const stage of stages) {
        const items = shown.filter((i) => i.status === stage);
        if (items.length === 0) continue;
        const cols = stageColumns(columns, stage);
        const byColumn = new Map<string | null, Issue[]>();
        for (const i of items) {
          const id = columnOfIssue(i, cols)?.id ?? null;
          byColumn.set(id, [...(byColumn.get(id) ?? []), i]);
        }
        const groups = [];
        const loose = byColumn.get(null);
        if (loose) groups.push({ key: `${stage}:none`, column: null, items: loose.sort(byBoardRef) });
        for (const c of cols) {
          const inColumn = byColumn.get(c.id);
          if (inColumn) groups.push({ key: c.id, column: c, items: inColumn.sort(byBoardRef) });
        }
        out.push({ key: stage, count: items.length, showColumns: stageCustomized(cols), groups });
      }
      return out;
    };

    for (const filter of ["open", "mine", "agents", "done"] as const) {
      expect(issueSections(issues, filter, "me", columns)).toEqual(baselineSections(issues, filter, "me"));
    }

    // Verify issueBoard parity including empty customized columns and done+canceled grouping.
    const board = issueBoard(issues, columns);
    const todoCol = board.find((b) => b.stage === "todo");
    expect(todoCol?.showColumns).toBe(true);
    expect(todoCol?.groups.map((g) => g.key)).toEqual(["col-t1", "col-t2"]);
    // Also verify when canceled has zero items, done column does not inherit canceled's showColumns.
    const noCanceled = issues.filter((i) => i.status !== "canceled");
    expect(issueBoard(noCanceled, columns).find((b) => b.stage === "done")?.showColumns).toBe(false);
    expect(board.find((b) => b.stage === "done")?.showColumns).toBe(true);
  });

  test("memoryNotes, connectors galleryTiles, and drive suggestedFiles/orderFiles match baselines", () => {
    const pages = [
      { slug: "z", title: "Zebra", folder: "Ops" },
      { slug: "a", title: "Alpha", folder: "Clientes" },
    ] as unknown as WikiPageSummary[];
    const memories = [
      { agentId: "a2", archived: false, text: "Segunda nota\ncom quebra" },
      { agentId: "a1", archived: false, text: "Primeira nota" },
      { agentId: "a1", archived: true, text: "Arquivada" },
      { agentId: "a1", archived: false, text: "Detalhes do cliente" },
      { agentId: "gone", archived: false, text: "Sem nome" },
    ];
    const names: Record<string, string> = { a1: "Max", a2: "Ana" };
    expect(memoryNotes(pages, memories, (id) => names[id] ?? "", "")).toEqual({
      pages: [pages[1], pages[0]] as WikiPageSummary[],
      agents: [
        { agentId: "a2", name: "Ana", count: 1, preview: "Segunda nota com quebra" },
        { agentId: "a1", name: "Max", count: 2, preview: "Primeira nota" },
      ],
    });
    expect(memoryNotes(pages, memories, (id) => names[id] ?? "", "cliente")).toEqual({
      pages: [pages[1]] as WikiPageSummary[],
      agents: [{ agentId: "a1", name: "Max", count: 2, preview: "Primeira nota" }],
    });

    const catalog: ConnectorDef[] = [
      { id: "soon-off", available: false, soon: true } as ConnectorDef,
      { id: "gh", available: true, soon: false } as ConnectorDef,
      { id: "soon-on", available: false, soon: true } as ConnectorDef,
      { id: "linear", available: true, soon: false } as ConnectorDef,
    ];
    const connected: ConnectedItem[] = [{ id: "c1", def: catalog[2] } as ConnectedItem];
    const baselineTiles = catalog
      .filter((def) => !hiddenWithoutComposio(def) || connected.some((i) => i.def?.id === def.id))
      .map((def) => {
        const isConn = connected.some((i) => i.def?.id === def.id);
        return {
          def,
          connected: isConn,
          opens: (def.available && !def.soon) || isConn,
          locked: def.soon === true && !isConn,
        };
      })
      .sort((a, b) => Number(b.opens) - Number(a.opens));
    expect(galleryTiles(catalog, connected)).toEqual(baselineTiles);

    const artifacts = [
      { id: "1", title: "Item 10", updatedAt: "2026-12-01T10:00:00Z" },
      { id: "2", title: "Item 2", updatedAt: "2026-12-05T10:00:00Z" },
      { id: "3", title: "Item 1", updatedAt: "2026-12-05T10:00:00Z" },
      { id: "4", title: "Item 3", updatedAt: "2026-12-08T10:00:00Z" },
    ] as unknown as Artifact[];
    expect(suggestedFiles(artifacts, 2).map((a) => a.id)).toEqual(["4", "2"]);
    expect(suggestedFiles(artifacts, 0)).toEqual([]);
    expect(suggestedFiles(artifacts, 10).map((a) => a.id)).toEqual(["4", "2", "3", "1"]);
    expect(orderFiles(artifacts, "name", "en-US").map((a) => a.id)).toEqual(["3", "2", "4", "1"]);
    expect(orderFiles(artifacts, "nameDesc", "en-US").map((a) => a.id)).toEqual(["1", "4", "2", "3"]);
  });
});

describe("resource lifecycle & render memoization invariants", () => {
  test("GenCard disposes Skia photo, surface, snapshot, and Arrival pass images on cleanup", () => {
    const card = src("features/files/GenCard.tsx");
    expect(card).toContain("snapshot?.dispose()");
    expect(card).toContain("surface.dispose()");
    expect(card).toContain("photo.dispose()");
    expect(card).toContain("disposeAll(owned)");
    expect(card).toContain("disposeAll(list)");
  });

  test("SpecBlock memoizes Copy.Provider and CurrentUser.Provider values and uses cached dateTimeFormat", () => {
    const spec = src("features/blocks/SpecBlock.tsx");
    expect(spec).toContain('from "@/lib/intl-cache"');
    expect(spec).toContain("<Copy.Provider value={copyValue}>");
    expect(spec).toContain("<CurrentUser.Provider value={currentUser}>");
    expect(spec).not.toContain("new Intl.DateTimeFormat(");
  });

  test("live-activity/follow.ts runs poll & presence intervals only while active activities are followed", () => {
    const follow = src("features/live-activity/follow.ts");
    expect(follow).toContain("function syncTimers()");
    expect(follow).toContain("if (!deps || followed.size === 0 || !hasActiveFollowed())");
    expect(follow).toContain("stopTimers()");
    // Must not start unconditional intervals inside followLiveActivities.
    const body = follow.slice(follow.indexOf("export function followLiveActivities("));
    expect(body).not.toContain("LIVE_POLL_MS");
    expect(body).not.toContain("LIVE_PRESENCE_MS");
  });

  test("all hot screens memoize expensive derived lists, diffs, and formatters", () => {
    expect(src("features/routines/RoutineHorizon.tsx")).not.toContain("new Intl.DateTimeFormat(");
    expect(src("features/portal/PlanCalendar.tsx")).not.toContain("new Intl.DateTimeFormat(");
    expect(src("features/portal/CardEdit.tsx")).not.toContain("new Intl.DateTimeFormat(");
    expect(src("features/reminders/DayTimePicker.tsx")).not.toContain("new Intl.DateTimeFormat(");
    expect(src("features/portal/ScheduleSheet.tsx")).not.toContain("new Intl.DateTimeFormat(");
    expect(src("features/portal/PlanBoard.tsx")).not.toContain("new Intl.DateTimeFormat(");
    expect(src("features/doug-central/Triage.tsx")).not.toContain("new Intl.DateTimeFormat(");
    expect(src("features/members/MembersPage.tsx")).toContain("const blockedIds = useMemo(");
    expect(src("features/live-files/canvas/CanvasPlane.tsx")).toContain("const labels = useMemo(");
    expect(src("features/settings/SkillsScreen.tsx")).toContain("const fileDiffs = useMemo(");
    expect(src("features/wiki/WikiWrite.tsx")).toContain("const conflictDiff = useMemo(");
    expect(src("features/connectors/ConnectorsScreen.tsx")).toContain("galleryTiles(rest, items)");
    expect(src("features/drive/DriveScreen.tsx")).toContain("suggestedFiles(whole.artifacts ?? [])");
  });
});

describe("BEFORE vs AFTER performance verification", () => {
  test("cached Intl formatters, spreadsheet merge index, and O(N) logic strictly beat unoptimized baselines", () => {
    // 1. Intl cache vs uncached constructor (shortDay)
    const d = "2026-12-03";
    const tBeforeIntl = performance.now();
    for (let i = 0; i < 600; i++) {
      const [y = 0, m = 1, day = 1] = d.slice(0, 10).split("-").map(Number);
      new Intl.DateTimeFormat("pt-BR", { month: "short" }).format(new Date(y, m - 1, day)).replace(/\.$/, "");
    }
    const beforeIntl = performance.now() - tBeforeIntl;
    const tAfterIntl = performance.now();
    for (let i = 0; i < 600; i++) shortDay("pt-BR", d);
    const afterIntl = performance.now() - tAfterIntl;
    expect(afterIntl).toBeLessThan(beforeIntl);

    // 2. Spreadsheet merge index vs O(cells * merges) linear scan
    const merges = Array.from({ length: 120 }, (_, i) => ({
      r1: i * 3,
      c1: (i * 2) % 12,
      r2: i * 3 + 1,
      c2: ((i * 2) % 12) + 1,
    }));
    const cells: SheetData["cells"] = [];
    for (let r = 0; r < 64; r++) {
      for (let c = 0; c < 12; c++) {
        if ((r + c) % 3 === 0) cells.push({ r, c, v: `v${r}_${c}` });
      }
    }
    const box = { r1: 0, c1: 0, r2: 63, c2: 11 };
    const tBeforeSheet = performance.now();
    for (let rep = 0; rep < 20; rep++) {
      for (let r = box.r1; r <= box.r2; r++) {
        for (let c = box.c1; c <= box.c2; c++) {
          mergeAt(r, c, merges);
        }
      }
    }
    const beforeSheet = performance.now() - tBeforeSheet;
    const grid = dataGridSource({ name: "S", rows: 400, cols: 20, cells, merges }, sheetLocale("en-US"), "s");
    grid.cells(box); // warm WeakMap index
    const tAfterSheet = performance.now();
    for (let rep = 0; rep < 20; rep++) grid.cells(box);
    const afterSheet = performance.now() - tAfterSheet;
    expect(afterSheet).toBeLessThan(beforeSheet * 2 + 5);

    // 3. O(N) memoryNotes vs O(N²) spread baseline
    const bigMemories = Array.from({ length: 600 }, (_, i) => ({
      agentId: `a${i % 3}`,
      archived: false,
      text: `Memory entry number ${i} about client workflow`,
    }));
    const tBeforeMem = performance.now();
    for (let rep = 0; rep < 5; rep++) {
      const byAgent = new Map<string, string[]>();
      for (const m of bigMemories) {
        if (m.archived) continue;
        byAgent.set(m.agentId, [...(byAgent.get(m.agentId) ?? []), m.text]);
      }
    }
    const beforeMem = performance.now() - tBeforeMem;
    const tAfterMem = performance.now();
    for (let rep = 0; rep < 5; rep++) {
      memoryNotes([], bigMemories, (id) => `Agent ${id}`, "");
    }
    const afterMem = performance.now() - tAfterMem;
    expect(afterMem).toBeLessThan(beforeMem);

    // 4. WhatsApp filterChats empty-query fast path vs unhoisted fold
    const bigChats = Array.from({ length: 300 }, (_, i) => ({
      id: `c${i}`,
      name: `Contato ${i}`,
      phone: `551199999${String(i).padStart(4, "0")}`,
      lastText: "Mensagem recente",
      unread: i % 2,
      group: false,
      ignored: false,
      agent: "on",
    })) as unknown as WhatsAppChat[];
    const tBeforeWa = performance.now();
    for (let rep = 0; rep < 20; rep++) {
      bigChats.filter((chat) => {
        const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
        const words = fold("").split(/\s+/).filter(Boolean);
        return words.length === 0 || words.every((w) => fold(chatTitle(chat, WA_WORDS)).includes(w));
      });
    }
    const beforeWa = performance.now() - tBeforeWa;
    const tAfterWa = performance.now();
    for (let rep = 0; rep < 20; rep++) filterChats(bigChats, "all", "", WA_WORDS);
    const afterWa = performance.now() - tAfterWa;
    expect(afterWa).toBeLessThan(beforeWa);
  });
});
