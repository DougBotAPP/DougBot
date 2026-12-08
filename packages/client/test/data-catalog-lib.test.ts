import { describe, expect, test } from "bun:test";
import { DATA_CLASSIFICATIONS, dictionaryOf, formatDictionary, retentionOf } from "../src/lib/governance";

/* The data catalog's fields (docs/adr/doug-0152-data-foundation.md): what the screens send the server. */

describe("the dictionary field", () => {
  test("one term per line, the first separator splits, each term once", () => {
    expect(
      dictionaryOf(
        "valor contratado: total do contrato, aditivos: inclusos\n\nSGF = sistema financeiro\nsgf: outro\nfornecedor",
      ),
    ).toEqual([
      { term: "valor contratado", meaning: "total do contrato, aditivos: inclusos" },
      { term: "SGF", meaning: "sistema financeiro" },
      { term: "fornecedor", meaning: "" },
    ]);
  });

  test("written back as it reads, and cut to the server's caps", () => {
    const terms = [
      { term: "a", meaning: "um" },
      { term: "b", meaning: "" },
    ];
    expect(dictionaryOf(formatDictionary(terms))).toEqual(terms);
    expect(dictionaryOf(Array.from({ length: 80 }, (_, i) => `t${i}: x`).join("\n"))).toHaveLength(60);
    expect(dictionaryOf(`${"x".repeat(100)}: y`)[0]?.term).toHaveLength(80);
  });
});

describe("the retention field", () => {
  test("whole days from 1 to 3650, anything else is none", () => {
    expect(["365", " 30 ", "0", "-1", "3651", "1.5", "", "abc"].map(retentionOf)).toEqual([
      365,
      30,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
  });
});

test("classifications from open to closed", () => {
  expect(DATA_CLASSIFICATIONS).toEqual(["publica", "interna", "confidencial", "sensivel"]);
});
