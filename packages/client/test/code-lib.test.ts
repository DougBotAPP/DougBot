import { describe, expect, test } from "bun:test";
import {
  type CodeToken,
  codeLabel,
  codeLineTokenizer,
  codePreview,
  formatJson,
  highlightCode,
  highlightCodeIncremental,
} from "../src/lib/code";

const kinds = (line: CodeToken[] | undefined, kind: CodeToken["kind"]) =>
  (line ?? []).filter((t) => t.kind === kind).map((t) => t.text.trim());

describe("codeLabel", () => {
  test("known languages by their name, unknown as written, none as empty", () => {
    expect(codeLabel("ts")).toBe("TypeScript");
    expect(codeLabel("SQL")).toBe("SQL");
    expect(codeLabel("bash")).toBe("Bash");
    expect(codeLabel("elixir")).toBe("elixir");
    expect(codeLabel("")).toBe("");
  });
});

describe("highlightCode", () => {
  test("every line comes back, and joining the tokens gives the code back unchanged", () => {
    const code = "const a = 'x'; // note\n\nfoo(1.5, \"y\")";
    const lines = highlightCode(code, "ts");
    expect(lines).toHaveLength(3);
    expect(lines.map((l) => l.map((t) => t.text).join("")).join("\n")).toBe(code);
  });

  test("keywords, strings, numbers, calls and line comments", () => {
    const [line] = highlightCode("const total = sum(items, 42) // all of them", "js");
    expect(kinds(line, "keyword")).toEqual(["const"]);
    expect(kinds(line, "function")).toEqual(["sum"]);
    expect(kinds(line, "number")).toEqual(["42"]);
    expect(kinds(line, "comment")).toEqual(["// all of them"]);
  });

  test("SQL keywords in any case; -- comments; strings with spaces", () => {
    const lines = highlightCode("-- signups\nSELECT count(*) FROM users WHERE at >= now() - interval '7 days'", "sql");
    expect(kinds(lines[0], "comment")).toEqual(["-- signups"]);
    expect(kinds(lines[1], "keyword")).toEqual(["SELECT", "FROM", "WHERE", "interval"]);
    expect(kinds(lines[1], "string")).toEqual(["'7 days'"]);
    expect(kinds(lines[1], "function")).toEqual(["count", "now"]);
  });

  test("a block comment carries across lines", () => {
    const lines = highlightCode("a /* one\ntwo\nthree */ b", "ts");
    expect(kinds(lines[0], "comment")).toEqual(["/* one"]);
    expect(kinds(lines[1], "comment")).toEqual(["two"]);
    expect(kinds(lines[2], "comment")).toEqual(["three */"]);
    expect(kinds(lines[2], "plain").join("")).toBe("b");
  });

  test("shell: # starts a comment only after a space ($# is not one)", () => {
    const [line] = highlightCode('echo "$#" args # count', "bash");
    expect(kinds(line, "comment")).toEqual(["# count"]);
    expect(kinds(line, "keyword")).toEqual(["echo"]);
  });

  test("numbers inside names are not numbers; escaped quotes stay in the string", () => {
    const [line] = highlightCode("v2 = 'it\\'s'", "py");
    expect(kinds(line, "number")).toEqual([]);
    expect(kinds(line, "string")).toEqual(["'it\\'s'"]);
  });

  test("diff lines are added or removed whole", () => {
    const lines = highlightCode("@@ -1 +1 @@\n-old\n+new\n same", "diff");
    expect(lines.map((l) => l[0]?.kind)).toEqual(["comment", "deleted", "inserted", "plain"]);
  });

  test("no language: plain text, nothing colored", () => {
    const lines = highlightCode("if this then that 42", "");
    expect(lines).toEqual([[{ kind: "plain", text: "if this then that 42" }]]);
  });
});

describe("formatJson", () => {
  test("one value a line, two spaces deep, every key, string and number exactly as written", () => {
    const raw = '{"id":12345678901234567890,"note":"a\\"b, c: {d}","tags":["x", 1.50],"empty":{},"none":[ ],"ok":true}';
    expect(formatJson(raw)).toBe(
      [
        "{",
        '  "id": 12345678901234567890,',
        '  "note": "a\\"b, c: {d}",',
        '  "tags": [',
        '    "x",',
        "    1.50",
        "  ],",
        '  "empty": {},',
        '  "none": [],',
        '  "ok": true',
        "}",
      ].join("\n"),
    );
  });

  test("only an object or an array of valid JSON", () => {
    expect(formatJson('  [1,{"a":null}]\n')).toBe('[\n  1,\n  {\n    "a": null\n  }\n]');
    for (const text of ["", "42", '"text"', "{bad}", '{ "a": 1 } trailing', "SELECT 1"])
      expect(formatJson(text)).toBeNull();
  });

  test("a JSON key reads apart from the strings it maps to", () => {
    const [line] = highlightCode('  "key": "value", "n": 2', "json");
    expect(kinds(line, "property")).toEqual(['"key"', '"n"']);
    expect(kinds(line, "string")).toEqual(['"value"']);
    expect(kinds(line, "number")).toEqual(["2"]);
    // Elsewhere a string before a colon is just a string.
    expect(kinds(highlightCode('x = {"a": 1}', "py")[0], "property")).toEqual([]);
  });

  test("O(L) scanner handles hex/underscored numbers, escapes, keywords vs calls, block comments, and huge lines", () => {
    const [numLine] = highlightCode("const mask = 0xCAFE_1 + 1_000.5e-2 + v0x1;", "ts");
    // Ensure round-trip fidelity and exact number/identifier tokenization.
    expect(numLine?.map((t) => t.text).join("")).toBe("const mask = 0xCAFE_1 + 1_000.5e-2 + v0x1;");
    expect(kinds(numLine, "keyword")).toEqual(["const"]);
    expect(kinds(numLine, "number")).toEqual(["0xCAFE", "1_000.5e-2"]);

    const [callLine] = highlightCode("if (ready) { return runTask (a, b); }", "ts");
    expect(kinds(callLine, "keyword")).toEqual(["if", "return"]);
    expect(kinds(callLine, "function")).toEqual(["runTask"]);

    const [escJson] = highlightCode('  "a\\"b" : "c\\"d",', "json");
    expect(kinds(escJson, "property")).toEqual(['"a\\"b"']);
    expect(kinds(escJson, "string")).toEqual(['"c\\"d"']);

    const huge = `const s = "hello"; ${"fnCall(123, 'x'); ".repeat(400)}/* end */`;
    const [hugeTok] = highlightCode(huge, "ts");
    expect(hugeTok?.map((t) => t.text).join("")).toBe(huge);
    expect(kinds(hugeTok, "function")).toHaveLength(400);
    expect(kinds(hugeTok, "comment")).toEqual(["/* end */"]);
  });
});

describe("a code preview", () => {
  test("two lines past the fold fit, three leave the rest for full screen", () => {
    const source = "/* first\nsecond\n*/\nconst answer = 42;\n";
    const all = highlightCode(source, "ts");
    expect(codePreview(source, "ts", 3)).toEqual({ count: 5, shown: all });
    expect(codePreview(source, "ts", 2)).toEqual({ count: 5, shown: all.slice(0, 2) });
    expect(codePreview("", "js", 14)).toEqual({ count: 1, shown: [[]] });
  });
});

describe("highlightCodeIncremental", () => {
  const SAMPLES: Record<string, string> = {
    ts: [
      "/* multi-line block comment",
      " * line 2 with `template` and 'str'",
      " */ const a = 42; // trailing",
      "export async function run(x: number) {",
      `  const tpl = \`hello \${x} \\\`escaped\\\`\`;`,
      "  /* open again",
      "  still comment",
      "  end */ return tpl;",
      "}",
    ].join("\n"),
    js: ["const msg = 'it\\'s fine';", "/* start", "mid */ const n = 0xFF + 1_000;", "callFn(msg, n);"].join("\n"),
    py: ["# heading comment", "def greet(name):", "    msg = 'hello\\'world' # inline", "    return len(msg)"].join(
      "\n",
    ),
    json: ["{", '  "key": "val\\"ue",', '  "count": 123,', '  "ok": true', "}"].join("\n"),
    bash: ["#!/usr/bin/env bash", 'echo "$#" args # count', "for f in *.ts; do", '  echo "$f"', "done"].join("\n"),
    sql: ["-- line comment", "/* block", "   comment */ SELECT count(*) FROM users WHERE id = 1;"].join("\n"),
    diff: ["@@ -1,3 +1,3 @@", "-old line", "+new line", " unchanged"].join("\n"),
    "": ["plain text line 1", "const notHighlighted = 123;"].join("\n"),
  };

  test("bit-exact parity with highlightCode across streaming prefixes for every language family", () => {
    for (const [lang, source] of Object.entries(SAMPLES)) {
      let prev = highlightCodeIncremental("", lang, null);
      expect(prev.tokens).toEqual(highlightCode("", lang));
      for (let i = 1; i <= source.length; i += 3) {
        const prefix = source.slice(0, i);
        const next = highlightCodeIncremental(prefix, lang, prev);
        expect(next.tokens).toEqual(highlightCode(prefix, lang));
        // Every completed line before the previous tail keeps its exact token array reference.
        for (let line = 0; line < prev.lines.length - 1; line++) {
          expect(next.tokens[line]).toBe(prev.tokens[line]);
        }
        prev = next;
      }
      const finalState = highlightCodeIncremental(source, lang, prev);
      expect(finalState.tokens).toEqual(highlightCode(source, lang));
      // Identical input returns the same cache object in O(1).
      expect(highlightCodeIncremental(source, lang, finalState)).toBe(finalState);
    }
  });

  test("mid-block edits propagate block-comment lexer state and resume reusing unchanged tail lines", () => {
    const base = ["const a = 1;", "const b = 2;", "const c = 3;", "const d = 4;", "const e = 5;"].join("\n");
    const s0 = highlightCodeIncremental(base, "ts");
    expect(s0.tokens).toEqual(highlightCode(base, "ts"));

    // Open an unclosed block comment on line 1 -> lines 1..4 all re-tokenize as comment; line 0 is reused.
    const opened = ["const a = 1;", "/* const b = 2;", "const c = 3;", "const d = 4;", "const e = 5;"].join("\n");
    const s1 = highlightCodeIncremental(opened, "ts", s0);
    expect(s1.tokens).toEqual(highlightCode(opened, "ts"));
    expect(s1.tokens[0]).toBe(s0.tokens[0]);
    expect(s1.inStates).toEqual([0, 0, 1, 1, 1]);
    expect(s1.outStates).toEqual([0, 1, 1, 1, 1]);

    // Close the block comment on line 2 -> lines 3..4 revert to normal code; line 0 reused, line 1 reused.
    const closed = ["const a = 1;", "/* const b = 2;", "const c = 3; */", "const d = 4;", "const e = 5;"].join("\n");
    const s2 = highlightCodeIncremental(closed, "ts", s1);
    expect(s2.tokens).toEqual(highlightCode(closed, "ts"));
    expect(s2.tokens[0]).toBe(s1.tokens[0]);
    expect(s2.tokens[1]).toBe(s1.tokens[1]);
    expect(s2.inStates).toEqual([0, 0, 1, 0, 0]);

    // Edit line 3 only -> lines 0, 1, 2 and 4 all keep exact cached token arrays.
    const edited = ["const a = 1;", "/* const b = 2;", "const c = 3; */", "const d = 40;", "const e = 5;"].join("\n");
    const s3 = highlightCodeIncremental(edited, "ts", s2);
    expect(s3.tokens).toEqual(highlightCode(edited, "ts"));
    expect(s3.tokens[0]).toBe(s2.tokens[0]);
    expect(s3.tokens[1]).toBe(s2.tokens[1]);
    expect(s3.tokens[2]).toBe(s2.tokens[2]);
    expect(s3.tokens[4]).toBe(s2.tokens[4]);

    // Language switch invalidates previous tokens cleanly.
    const asPlain = highlightCodeIncremental(edited, "", s3);
    expect(asPlain.tokens).toEqual(highlightCode(edited, ""));
  });

  test("codeLineTokenizer reports stateful flag accurately per language", () => {
    expect(codeLineTokenizer("ts").stateful).toBe(true);
    expect(codeLineTokenizer("sql").stateful).toBe(true);
    expect(codeLineTokenizer("py").stateful).toBe(false);
    expect(codeLineTokenizer("json").stateful).toBe(false);
    expect(codeLineTokenizer("bash").stateful).toBe(false);
    expect(codeLineTokenizer("diff").stateful).toBe(false);
    expect(codeLineTokenizer("").stateful).toBe(false);
  });
});
