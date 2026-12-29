import { expect, test } from "bun:test";
import { array, bool, forAll, int, pick, tuple } from "../../ui/testing/property";
import { FUNCTIONS } from "../src/spreadsheet/formula/functions";
import {
  type ArrValue,
  BudgetExceeded,
  type Env,
  ERR,
  MAX_STEPS,
  makeArr,
  type RefValue,
} from "../src/spreadsheet/formula/runtime";
import type { CellValue } from "../src/spreadsheet/values";
import { book, cellsOf, err, put, putAll, val } from "./formula-helpers";

test("UNIQUE preserves cell boundaries and encounter order along either axis", () => {
  const b = book();
  const word = pick(["", "a", "👀", "0", "s", "ß", "\0", "a\0sb", "á", "x\ny"]);
  try {
    forAll(tuple(word, word, word, bool), ([a, x, y, byCol]) => {
      const p = `${a}\0s${x}`,
        q = `${x}\0s${y}`;
      putAll(b, { A1: a, B1: q, A2: p, B2: y, A3: a, B3: q });
      const input = byCol ? "TRANSPOSE(A1:B3)" : "A1:B3";
      const unique = `UNIQUE(${input},${byCol ? "TRUE" : "FALSE"}`;
      putAll(b, {
        G1: `=${byCol ? "COLUMNS" : "ROWS"}(${unique}))`,
        G2: `=INDEX(${unique}),${byCol ? "1,2" : "2,1"})`,
        G3: `=INDEX(${unique},TRUE),1,1)`,
      });
      expect(val(b, "G1")).toBe(2);
      expect(val(b, "G2")).toBe(p);
      expect(val(b, "G3")).toBe(p);
    });
  } finally {
    b.engine.destroy();
    b.doc.destroy();
  }
});

test("quantiles and medians stay finite when an intermediate sum or difference overflows", () => {
  const b = book();
  try {
    putAll(b, {
      B1: "=MEDIAN(A1:A2)",
      B2: "=PERCENTILE(A1:A2,0)",
      B3: "=PERCENTILE.INC(A1:A2,0.5)",
      B4: "=QUARTILE.EXC(A1:A2,2)",
      B5: "=QUARTILE(A1:A2,4)",
      B6: "=PERCENTRANK(A1:A2,0)",
      B7: "=PERCENTRANK({1,3},2,A3)",
    });
    forAll(tuple(int(91, 179), pick([-1, 1])), ([n, sign]) => {
      const v = n * 1e306;
      putAll(b, { A1: sign * v, A2: sign * v });
      expect(val(b, "B1")).toBe(sign * v);
      putAll(b, { A1: v, A2: -v, A3: 218 + n });
      expect(val(b, "B2")).toBe(-v);
      expect(val(b, "B3")).toBe(0);
      expect(val(b, "B4")).toBe(0);
      expect(val(b, "B5")).toBe(v);
      expect(val(b, "B6")).toBe(0.5);
      expect(val(b, "B7")).toBe(0.5);
    });
  } finally {
    b.engine.destroy();
    b.doc.destroy();
  }
});

test("subtotal counting codes treat errors like COUNT and COUNTA and exclude inner totals", () => {
  const b = book();
  try {
    putAll(b, { A9: "=SUBTOTAL(9,A1:A8)", B1: "=COUNT(A1:A8)", B2: "=COUNTA(A1:A8)" });
    for (const code of [2, 3, 102, 103]) put(b, `C${code > 100 ? code - 99 : code - 1}`, `=SUBTOTAL(${code},A1:A9)`);
    forAll(array(pick([null, 1, "text", true, "=NA()", "=1/0"]), { min: 8, max: 8 }), (values) => {
      b.doc.transact(() =>
        values.forEach((value, i) => {
          put(b, `A${i + 1}`, value);
        }),
      );
      for (const row of [1, 2, 3, 4]) expect(val(b, `C${row}`)).toEqual(val(b, row % 2 ? "B1" : "B2"));
    });
  } finally {
    b.engine.destroy();
    b.doc.destroy();
  }
});

test("rank ties use rounded numbers, while a percent rank counts strictly smaller raw values", () => {
  const b = book(["Data"], { rows: 100 });
  try {
    putAll(b, {
      C1: "=RANK(B1,A1:A100)",
      C2: "=RANK.EQ(B1,A1:A100,1)",
      C3: "=RANK.AVG(B1,A1:A100)",
      C4: "=RANK.AVG(B1,A1:A100,1)",
      C5: "=PERCENTRANK(A1:A100,B1,4)",
    });
    forAll(
      tuple(array(pick([1, 1 + Number.EPSILON, 2, 0, -1, 0.3, 0.1 + 0.2]), { min: 100, max: 100 }), int(0, 99)),
      ([xs, i]) => {
        const x = xs[i] as number;
        b.doc.transact(() => {
          xs.forEach((v, j) => {
            cellsOf(b).set(`r${j}:c0`, { v });
          });
          put(b, "B1", x);
        });
        const target = Number(x.toPrecision(15)),
          rounded = xs.map((v) => Number(v.toPrecision(15)));
        const below = rounded.filter((v) => v < target).length,
          above = rounded.filter((v) => v > target).length;
        const offset = (101 - below - above) / 2;
        expect(val(b, "C1")).toBe(above + 1);
        expect(val(b, "C2")).toBe(below + 1);
        expect(val(b, "C3")).toBe(above + offset);
        expect(val(b, "C4")).toBe(below + offset);
        expect(val(b, "C5")).toBe(Math.floor((xs.filter((v) => v < x).length * 10000) / 99) / 10000);
      },
    );
  } finally {
    b.engine.destroy();
    b.doc.destroy();
  }
});

test("a range edit, a change within a transaction and a new sheet cannot reuse old results", () => {
  for (const size of [63, 64, 65, 257, 512]) {
    const b = book(["Data"], { rows: size });
    try {
      const compute = () => {
        for (let i = 1; i <= 5; i++) {
          expect(val(b, `C${i}`)).toEqual(val(b, "F1"));
          expect(val(b, `D${i}`)).toEqual(val(b, "F2"));
          expect(val(b, `E${i}`)).toEqual(val(b, "F3"));
        }
      };
      b.doc.transact(() => {
        for (let i = 0; i < size; i++) {
          cellsOf(b).set(`r${i}:c0`, { v: i });
          cellsOf(b).set(`r${i}:c1`, { v: `row-${i}` });
        }
        for (let i = 1; i <= 5; i++)
          putAll(b, {
            [`C${i}`]: `=MATCH("ROW-${size - 1}",B1:B${size},0)`,
            [`D${i}`]: `=LARGE(A1:A${size},1)`,
            [`E${i}`]: `=SUM(A1:A${size})`,
          });
        putAll(b, { F1: size, F2: size - 1, F3: (size * (size - 1)) / 2 });
      });
      compute();
      const update = (v: number) => {
        put(b, "B1", `row-${size - 1}`);
        put(b, "A1", v);
        putAll(b, { F1: 1, F2: v, F3: (size * (size - 1)) / 2 + v });
      };
      b.doc.transact(() => {
        update(size + 1);
        compute();
        update(size + 2);
        compute();
      });
      compute();
      b.doc.transact(() => {
        for (let i = 0; i < size; i++) cellsOf(b).set(`r${i}:c0`, { v: 2 });
        putAll(b, { B1: "changed", F1: size, F2: 2, F3: size * 2 });
      });
      compute();
    } finally {
      b.engine.destroy();
      b.doc.destroy();
    }
  }
});

test("exact, reverse and escaped wildcard searches keep their own positions without repeated scans", () => {
  const values: CellValue[] = Array.from({ length: 300 }, (_, i) => `sku-${i}`);
  values[22] = values[250] = "Tea*";
  values[24] = "TEA";
  values[25] = null;
  values[40] = ERR["#N/A"];
  let reads = 0;
  const data = new Proxy(values, {
    get(target, key) {
      if (typeof key === "string" && /^\d+$/.test(key)) reads++;
      return Reflect.get(target, key);
    },
  });
  const grid = makeArr(300, 1, data);
  const env = { steps: 0 } as Env;
  const match = (q: string, mode: number, dir: number) => FUNCTIONS.XMATCH?.fn?.([q, grid, mode, dir], env);
  for (const dir of [1, -1]) {
    for (const key of ["missing", "other", "sku-160"]) match(key, 0, dir);
    const before = reads;
    for (let i = 0; i < 100; i++) {
      expect(match("tea*", 0, dir)).toBe(dir === 1 ? 23 : 251);
      expect(match("sku-99", 0, dir)).toBe(100);
      expect(match("missing", 0, dir)).toEqual(err("#N/A"));
    }
    expect(before).toBeGreaterThan(0);
    expect(reads).toBe(before);
    expect(match("tea~*", 2, dir)).toBe(dir === 1 ? 23 : 251);
    expect(match("sku-2??", 2, dir)).toBe(dir === 1 ? 201 : 300);
    expect(match("tea*", 2, dir)).toBe(dir === 1 ? 23 : 251);
    expect(match("tea~*", 0, dir)).toEqual(err("#N/A"));
    const afterPatterns = reads;
    for (let i = 0; i < 10; i++) {
      expect(match("tea~*", 2, dir)).toBe(dir === 1 ? 23 : 251);
      expect(match("sku-2??", 2, dir)).toBe(dir === 1 ? 201 : 300);
    }
    expect(reads).toBe(afterPatterns);
    for (let i = 0; i < 20; i++) expect(match(`absent-${i}*`, 2, dir)).toEqual(err("#N/A"));
    expect(match("tea~*", 2, dir)).toBe(dir === 1 ? 23 : 251);
  }
});

test("cached reads still register a dependency and spend the formula's full range budget", () => {
  const ref: RefValue = { k: "ref", sheet: "s", r1: 0, c1: 0, r2: 99, c2: 0 };
  const grid: ArrValue = makeArr(
    100,
    1,
    Array.from({ length: 100 }, (_, i) => i),
  );
  for (const [name, args] of [
    ["SUM", [ref]],
    ["MATCH", [22, ref]],
    ["LARGE", [ref, 2]],
    ["RANK", [3, ref]],
  ] as const) {
    let visits = 0;
    const env = {
      steps: 0,
      host: {
        range: () => {
          visits++;
          return grid;
        },
      },
    } as unknown as Env;
    const invoke = () => FUNCTIONS[name]?.fn?.([...args], env);
    const first = invoke();
    expect(invoke()).toEqual(first);
    expect(visits).toBe(2);
    expect(env.steps).toBe(200);
    env.steps = MAX_STEPS - 99;
    expect(invoke).toThrow(BudgetExceeded);
  }
});

test("conditional aggregates agree with filtering, including errors inside and outside the selection", () => {
  const b = book(["Data"], { rows: 24 });
  try {
    putAll(b, {
      C1: "=SUMIF(A1:A24,1,B1:B24)",
      C2: "=SUMIFS(B1:B24,A1:A24,1)",
      C3: "=AVERAGEIF(A1:A24,1,B1)",
      C4: "=AVERAGEIFS(B1:B24,A1:A24,1)",
      C5: "=MINIFS(B1:B24,A1:A24,1)",
      C6: "=MAXIFS(B1:B24,A1:A24,1)",
      C7: "=COUNTIF(A1:A24,1)",
      C8: '=COUNTIFS(A1:A24,1,A1:A24,"<>0")',
      C9: "=INDEX(SUMIF(A1:A24,{0,1},B1:B24),1,2)",
      C10: "=SUMIFS(B1:B24,A1:A24,1,A1:A23,1)",
    });
    forAll(
      array(tuple(bool, pick([1, 0, -6, 9, 10, true, null, "none", "=NA()", "=1/0"])), { min: 24, max: 24 }),
      (rows) => {
        b.doc.transact(() => {
          for (const [i, [keep, v]] of rows.entries()) {
            put(b, `A${i + 1}`, Number(keep));
            put(b, `B${i + 1}`, v);
          }
        });
        const chosen = rows.filter(([keep]) => keep).map(([, v]) => v);
        const numbers = chosen.filter((v): v is number => typeof v === "number");
        const problem = chosen.find((v) => v === "=NA()" || v === "=1/0");
        const failure = problem === "=NA()" ? err("#N/A") : problem ? err("#DIV/0!") : null;
        const sum = numbers.reduce((a, v) => a + v, 0);
        const avg = numbers.length ? sum / numbers.length : err("#DIV/0!");
        const want = [
          sum,
          sum,
          avg,
          avg,
          numbers.length ? Math.min(...numbers) : 0,
          numbers.length ? Math.max(...numbers) : 0,
        ];
        for (const [i, v] of want.entries()) expect(val(b, `C${i + 1}`)).toEqual(failure ?? v);
        expect(val(b, "C7")).toBe(chosen.length);
        expect(val(b, "C8")).toBe(chosen.length);
        expect(val(b, "C9")).toEqual(failure ?? sum);
        expect(val(b, "C10")).toEqual(err("#VALUE!"));
      },
    );
  } finally {
    b.engine.destroy();
    b.doc.destroy();
  }
});

test("875e9b65e3: tiny decimal dividends survive MOD across lifting and a single-range sum never regroups another argument", () => {
  const b = book();
  try {
    putAll(b, { B1: 1e16, B2: -1e16, B3: 1, C1: "=SUM(B1,B2:B3)", C2: "=SUM(B2:B3)", G1: "=INDEX(MOD(A1:A2,A3),2)" });
    forAll(tuple(int(1, 99), int(2, 120), pick([1, -1])), ([n, places, sign]) => {
      const tiny = sign * n * 10 ** -places;
      putAll(b, { A1: sign, A2: tiny, A3: sign * 1e18 });
      expect(val(b, "G1")).toBe(tiny);
    });
    expect(val(b, "C2")).toBe(-1e16);
    expect(val(b, "C1")).toBe(1);
  } finally {
    b.engine.destroy();
    b.doc.destroy();
  }
});
