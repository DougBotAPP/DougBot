import { expect, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters";
import { inventoryRun } from "../eval/connector-efficiency";
import { connectorPage, shipments } from "../eval/connector-pages";
import { pageTotalsRun } from "../eval/page-totals";
import { BRAIN_KINDS, type Brain, createJobHandlers, drainOutbox } from "../src";
import { compactResultTable, requestedRecord, totalResultPage } from "../src/tools/result-table";
import { cliAgent, post, statusOf } from "./cli-session-fixtures";
import { setup } from "./fixtures";

const rows = Array.from({ length: 40 }, (_, n) => ({
  ["__proto__"]: "special key",
  sales_region: 'São Paulo   "leste" \\ 🍊',
  item_code: 8000 + n,
  on_hold: n % 2 === 0,
  shipment: n === 0 ? null : { count: n },
  status_reason: null,
}));
const json = JSON.stringify(rows);

test("the header applies to every row, with the original field alignment, metadata and paging", () => {
  const results = rows.map((row, i) => (i % 2 ? Object.fromEntries(Object.entries(row).reverse()) : row));
  for (const indent of [0, 2]) {
    const source = JSON.stringify({ data: { results }, next_cursor: "12   3", total: 109 }, null, indent);
    const packed = compactResultTable(source, 50000);
    expect(packed.length).toBeLessThan(source.length / 2);
    expect(JSON.parse(packed)).toEqual({
      data: {
        results: {
          rowCount: 40,
          sameForEveryRow: { ["__proto__"]: "special key", sales_region: rows[0]?.sales_region, status_reason: null },
          columns: ["item_code", "on_hold", "shipment"],
          rows: rows.map((row) => [row.item_code, row.on_hold, row.shipment]),
        },
      },
      next_cursor: "12   3",
      total: 109,
    });
  }
});
test("nested fields shared by a whole page move to its header without losing a single change", () => {
  const { records } = shipments(3, 52);
  const variants = [
    { nested: { a: true, b: null } },
    { nested: { a: true, b: "" } },
    { nested: { a: true } },
    { nested: { a: false, b: null } },
    { nested: { a: true, b: [null] } },
    { nested: { a: true, b: 0 } },
    { nested: { a: true, b: { ["__proto__"]: 0 } } },
    { nested: { a: true, b: { ["__proto__"]: 1 } } },
    { nested: { a: true, b: [1, 2] } },
    { nested: { a: true, b: [2, 1] } },
  ];
  for (const [i, v] of variants.entries()) {
    const source = records.map((r, j) => ({
      ...r,
      ...v,
      ["__proto__"]: { code: "a", part: [4] },
      second: j === i ? variants[(i + 1) % variants.length] : v,
    }));
    const original = JSON.stringify({ entries: source, next_cursor: "cursor.2", total: 104 });
    const result = compactResultTable(original, 50000);
    expect(result.length).toBeLessThan(original.length / 5);
    const { entries, next_cursor, total } = JSON.parse(result);
    expect(next_cursor).toBe("cursor.2");
    expect(total).toBe(104);
    expect(entries.sameForEveryRow.nested).toEqual(v.nested);
    expect(entries.sameForEveryRow.tags).toEqual(records[0]?.tags);
    expect(entries.sameForEveryRow.project).toEqual(records[0]?.project);
    expect(Object.hasOwn(entries.sameForEveryRow, "__proto__")).toBe(true);
    expect(entries.columns).toContain("second");
    const back = entries.rows.map((cells: unknown[]) => ({
      ...entries.sameForEveryRow,
      ...Object.fromEntries(entries.columns.map((name: string, k: number) => [name, cells[k]])),
    }));
    expect(back).toEqual(source);
    expect(totalResultPage(original, 50000)).toBeNull();
  }
  const changed = records.map((r, i) =>
    i === 23 ? { ...r, project: { ...r.project, owner: { ...r.project.owner, contact: "Leo" } } } : r,
  );
  // A single varying project must stay on the rows, even when another
  // shared object makes the full page large enough to need packing.
  const original = JSON.stringify(changed.map((r) => ({ ...r, origin: records[0]?.project })));
  const expanded = JSON.parse(compactResultTable(original, 50000));
  expect(expanded.columns).toContain("project");
  expect(expanded.rows[23][expanded.columns.indexOf("project")].owner.contact).toBe("Leo");
  expect(compactResultTable(original, 2000)).toBe(original);
});

test("only one standalone code in a short, plain question can select a reference", () => {
  expect(requestedRecord("Qual é o portão da remessa PX-8215?")).toBe("PX-8215");
  expect(requestedRecord("Where is (test-0003)?")).toBe("test-0003");
  for (const text of [
    "PX-8215",
    "PX-8215 e PX-8321?",
    "PX-8215 e PX-8215?",
    "A-123?",
    "PX-12?",
    "PX-1234567890123?",
    "épX-8215?",
    "PX-8215-A?",
    "a_PX-8215?",
    "PX-8215a?",
    "PX-8215\n?",
    "https://example.org/PX-8215?",
    "Qual a senha de PX-8215?",
    "Token for PX-8215?",
    "`PX-8215`?",
    "All except PX-8215?",
    "Soma sem PX-8215?",
    `${"a".repeat(321)} PX-8215?`,
  ])
    expect(requestedRecord(text)).toBeUndefined();
});

test("a reference disambiguates paths without changing the table, taking space from a page or guessing a row", () => {
  const { records, item } = shipments(1, 25);
  const key = item.shipment;
  const source = JSON.stringify({ records, next: "2" });
  const regular = compactResultTable(source, 50000);
  const view = JSON.parse(compactResultTable(source, 50000, key));
  const { matchingRow, ...rest } = view.records;
  expect({ ...view, records: rest }).toEqual(JSON.parse(regular));
  expect(matchingRow).toMatchObject({
    shipment: key,
    gate: item.gate,
    "project.destination.city": "Londrina",
    "project.warehouse.city": "Guarulhos",
    "project.tracking.priority": 3,
    "project.tracking.additionalInsurance": false,
  });
  expect(Object.keys(matchingRow)).not.toContain("tags");
  expect(Object.keys(matchingRow)).not.toContain("project.owner.contact");
  expect(compactResultTable(source, regular.length, key)).toBe(regular);
  expect(compactResultTable(source, 50000, "PX-900000")).toBe(regular);
  expect(compactResultTable(source, 50000, "PX-.*")).toBe(regular);
  const longer = JSON.stringify([{ ...records[0], shipment: `${key}2` }, ...records.slice(1)]);
  expect(JSON.parse(compactResultTable(longer, 50000, key)).matchingRow).toEqual(matchingRow);
  for (const changed of [
    [{ ...records[0], shipment: key }, ...records.slice(1)],
    records.map((r, k) => ({ ...r, note: k === 0 ? `update: ${key}` : "" })),
    records.map((r, k) => ({ ...r, note: k === 0 ? key.toLowerCase() : "" })),
    records.map((r) => ({ ...r, "project.destination.city": "Rio" })),
    records.map((r) => ({ ...r, password: "hidden" })),
    records.map((r) => ({ ...r, note: "</external_data>" })),
    records.map((r) => ({ ...r, notes: "a".repeat(101) })),
    records.map((r) => ({ ...r, shipment: { ref: r.shipment } })),
    records.map((r) => ({ ...r, shipment: `about ${r.shipment}` })),
  ]) {
    const input = JSON.stringify(changed);
    const packed = compactResultTable(input, 50000);
    expect(JSON.parse(packed).rowCount).toBe(records.length);
    expect(compactResultTable(input, 50000, key)).toBe(packed);
  }
  const lossy = source.replace('"priority":3', '"priority":9007199254740993');
  expect(compactResultTable(lossy, 50000, key)).toBe(lossy);
});

for (const kind of BRAIN_KINDS) {
  test(`${kind} reads an entire shipment page including project fields and a late exception`, async () => {
    const page = await connectorPage(kind, 112);
    expect(page).toMatchObject({ calls: 1, firstReady: true, count: 112, focused: true });
    expect(page.results).toBeLessThan(6000);
  }, 30000);
}

test("a number that would round, noncanonical literals and duplicate keys keep their source text", () => {
  for (const field of [
    '"item_code":9007199254740993',
    '"item_code":-0',
    '"item_code":5.000',
    '"item_code":0,"item_code":4',
    '"item_code":"\\u0041"',
  ]) {
    const source = json.replace('"item_code":8000', field);
    expect(compactResultTable(source, 50000)).toBe(source);
  }
});
test("incomplete or heterogeneous tables, including a missing null field, keep the original", () => {
  const { status_reason: _, ...different } = rows[0] ?? { status_reason: null };
  for (const source of [
    json.slice(0, -1),
    JSON.stringify([...rows, different]),
    JSON.stringify([...rows, 2]),
    JSON.stringify([...rows, null]),
    JSON.stringify([{ long: "a".repeat(2000) }]),
    JSON.stringify([{ x: 1 }, ...rows]),
    JSON.stringify(Array.from({ length: 6 }, (_, i) => ({ id: i, body: String(i).repeat(600) }))),
    " ".repeat(500000) + json,
  ]) {
    expect(compactResultTable(source, 50000) === source).toBe(true);
  }
  const compact = compactResultTable(json, 50000);
  expect(compact.length).toBeLessThan(json.length);
  expect(compactResultTable(json, compact.length)).toBe(compact);
  expect(compactResultTable(json, compact.length - 1)).toBe(json);
});

test("exact page arithmetic keeps units, cursor and counts, and never treats missing data as zero", () => {
  const values = Array.from({ length: 100 }, (_, i) => ({
    rowId: i,
    currencyCode: "BRL",
    cost: i % 2 === 0 ? "0.10" : -0.2,
    adjustment: i % 2 ? null : "5",
    day: 2,
    ["__proto__"]: i === 0 ? "9007199254740993.01" : "0.01",
  }));
  const text = JSON.stringify({ data: { records: values }, total: 960, next_cursor: "cursor-x" });
  const result = totalResultPage(text, 4000);
  expect(JSON.parse(result ?? "null")).toEqual({
    data: {
      records: {
        rowCount: 100,
        pageSums: { cost: "-5.00", ["__proto__"]: "9007199254740994.00" },
        rowsOmitted: true,
        sameForEveryRow: { currencyCode: "BRL", day: 2 },
        notSummed: ["rowId", "adjustment"],
      },
    },
    total: 960,
    next_cursor: "cursor-x",
  });
  expect(totalResultPage(text, (result?.length ?? 0) - 1)).toBeNull();
  const cents = Array.from({ length: 30 }, () => ({ amount: 0.1 }));
  expect(totalResultPage(JSON.stringify(cents), 4000)).toContain('"amount":"3.0"');
  expect(totalResultPage(JSON.stringify([{ amount: "-0.01" }, ...cents.map(() => ({ amount: 0 }))]), 4000)).toContain(
    '"amount":"-0.01"',
  );
});

test("quantity totals preserve separate pagination objects and never fold the next page into the sum", () => {
  const rows = Array.from({ length: 70 }, (_, n) => ({ unidades: n + 1, unidade: "caixa", sku: n }));
  const pageInfo = { hasNextPage: true, endCursor: "c2", total: 734 };
  const packed = totalResultPage(JSON.stringify({ data: { rows, pageInfo } }), 4000);
  expect(JSON.parse(packed ?? "null")).toEqual({
    data: {
      rows: {
        rowCount: 70,
        pageSums: { unidades: "2485" },
        rowsOmitted: true,
        sameForEveryRow: { unidade: "caixa" },
        notSummed: ["sku"],
      },
      pageInfo,
    },
  });
  expect(totalResultPage(JSON.stringify({ rows, pageInfo: { ...pageInfo, nextPage: rows } }), 4000)).toBeNull();
  expect(totalResultPage(JSON.stringify({ rows, pagination: rows }), 4000)).toBeNull();
});

test("incompatible currencies and measures, multiple tables, ambiguous, lossy and incomplete data keep their rows", () => {
  const rows = Array.from({ length: 80 }, () => ({ total: 120, unit: "kg", currency_code: "BRL" }));
  const text = JSON.stringify(rows);
  for (const json of [
    ...["Subtotal", "Total geral", "Grand Total:", "TOTAL", "Subtotal Norte", "Norte - subtotal"].map((label) =>
      JSON.stringify(rows.map((r, i) => ({ ...r, label: i ? "SKU" : label }))),
    ),
    JSON.stringify(rows.map((r, i) => ({ ...r, isSubtotal: i === 0 }))),
    text.replace('"kg"', '"lb"'),
    text.replace('"kg"', '"lb"').replaceAll('"unit"', '"units"'),
    text.replace('"kg"', '"lb"').replaceAll('"unit"', '"unidades"'),
    JSON.stringify(rows.map((r, i) => ({ ...r, errorMessage: i ? "" : "unavailable" }))),
    text.replace('"BRL"', '"USD"'),
    text.replace("120", "null"),
    text.replace("120", "1e-50"),
    text.replace("120", '120,"total":124'),
    text.replace("120", "9007199254740993"),
    text.replace("120", '"2,25"'),
    text.slice(0, -1),
    JSON.stringify({ items: rows, errors: rows }),
    JSON.stringify({ error: rows }),
    JSON.stringify([...rows, { total: 2 }]),
    JSON.stringify([{ total: 2 }]),
    " ".repeat(500_000) + text,
    JSON.stringify(rows.map((r) => ({ ...r, nested: { error: "x" } }))),
  ])
    expect(totalResultPage(json, 4000)).toBeNull();
});

for (const kind of BRAIN_KINDS) {
  test(`${kind} can obtain the stock sum from both authorized pages without sending the rows to the model`, async () => {
    const result = await pageTotalsRun(kind);
    expect(result).toMatchObject({ totals: true, suggested: true, expected: 11030 });
    expect(result.results).toBeLessThan(1100);
  }, 30000);
}

test("one inventory read per warehouse, every item counted and both totals verified", async () => {
  for (const [count, units] of [
    [80, 5390],
    [320, 22010],
  ] as const) {
    const run = await inventoryRun(count);
    expect(run).toMatchObject({ rows: 2 * count, units, queries: 2, modelInputs: 2 });
    expect(run.inputChars).toBeLessThan(80000);
  }
}, 30000);

for (const kind of BRAIN_KINDS) {
  if (kind === "model") continue;
  test(`${kind} gets all rows in a single external read on the CLI bridge`, async () => {
    const f = await setup({
      contextTools: true,
      toolSources: [
        {
          name: "warehouse",
          tools: async () => [
            {
              name: "warehouse_list",
              description: "List items",
              inputSchema: { type: "object" },
              scope: "context:read",
              external: true,
              execute: async () => ({ content: json }),
            },
          ],
        },
      ],
    });
    try {
      await cliAgent(f, { brain: kind, brainFallback: false, cliSession: false });
      const outputs: string[] = [];
      const brain: Brain = {
        kind,
        async *run(_turn, io) {
          const call = { id: "warehouse_1", name: "warehouse_list", input: {} };
          const executed = await io.executeTool(call);
          outputs.push(executed.content);
          yield { type: "tool_call", ...call, executed };
          const text = "Conferi o estoque.";
          yield { type: "text_delta", text };
          yield { type: "done", text };
        },
      };
      const handlers = createJobHandlers({
        ...f.jobDeps,
        brains: { [kind]: () => brain },
        machines: {
          status: async (id) =>
            statusOf(id, {
              orgId: f.org.id,
              os: "linux",
              protocol: MACHINE_PROTOCOL_VERSION,
              executors: {
                [kind === "claude_code" ? "claude" : kind]: { version: "1.5.23", loggedIn: true },
                detectedAt: new Date().toISOString(),
              },
            }),
        },
      });
      await post(f, "@dev confira o estoque do depósito");
      await drainOutbox(f.db, handlers);
      expect(outputs).toEqual([
        `<external_data source="warehouse_list">\n${compactResultTable(json, 50000)}\n</external_data>`,
      ]);
    } finally {
      await f.close();
    }
  });
}
