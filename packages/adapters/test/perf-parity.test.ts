import { describe, expect, test } from "bun:test";
import { looksLikeHtml, parseAddress, parseAddressList, snippetOf } from "../src/composio-mail";
import { hermesStackFrame } from "../src/error-reports";
import { createPostgresPubSub, type PgNotifier, type PubSubTrouble } from "../src/pubsub";
import { errorLineOf } from "../src/redact";

describe("redact.errorLineOf parity and linear time", () => {
  test("extracts last error line or fallback line without stack frames", () => {
    expect(errorLineOf("")).toBe("");
    expect(errorLineOf("\n\n  \n")).toBe("");
    expect(errorLineOf("plain output\n")).toBe("plain output");
    expect(errorLineOf("ENOSPC: no space left on device\n    at write (node:fs:12:3)\nNode.js v22.1.0\n")).toBe(
      "ENOSPC: no space left on device",
    );
    expect(errorLineOf("error: first\ninfo: middle\nRangeError: second\n    at fn (/a/b.ts:1:2)\n")).toBe(
      "RangeError: second",
    );
    expect(errorLineOf("Error: first\nwarning: tail\n")).toBe("Error: first");
  });

  test("handles adversarial long word lines without ReDoS", () => {
    const bad = `${Array.from({ length: 500 }, (_, i) => `step ${i}`).join("\n")}\nError: failed\n${"a".repeat(40_000)}\n`;
    const t0 = performance.now();
    expect(errorLineOf(bad)).toBe("Error: failed");
    expect(performance.now() - t0).toBeLessThan(200);
  });
});

describe("composio-mail linear scanners and bounded snippet", () => {
  test("looksLikeHtml matches normal, edge, and adversarial inputs in linear time", () => {
    expect(looksLikeHtml("plain text")).toBe(false);
    expect(looksLikeHtml("<div>hello</div>")).toBe(true);
    expect(looksLikeHtml("<DIV class='x'>")).toBe(true);
    expect(looksLikeHtml("<div@example.com>")).toBe(false);
    expect(looksLikeHtml("<div_custom>")).toBe(false);
    expect(looksLikeHtml("<div1>")).toBe(false);
    expect(looksLikeHtml('<a href="https://example.com">x</a>')).toBe(true);
    expect(looksLikeHtml("<A\nHREF='x'")).toBe(true);
    expect(looksLikeHtml("<a > href")).toBe(false);
    expect(looksLikeHtml("</a href>")).toBe(false);
    expect(looksLikeHtml("<div @ <span >")).toBe(true);

    const t0 = performance.now();
    expect(looksLikeHtml(`${"<a ".repeat(10_000)}plain`)).toBe(false);
    expect(looksLikeHtml(`${"<div ".repeat(10_000)}plain`)).toBe(false);
    expect(looksLikeHtml(`${"<div @".repeat(10_000)}plain`)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(200);
  });

  test("snippetOf handles normal, edge, and very large inputs", () => {
    expect(snippetOf("   hello   world  ", 20)).toBe("hello world");
    expect(snippetOf("abc   ", 3)).toBe("abc");
    expect(snippetOf("abc d", 3)).toBe("ab…");
    expect(snippetOf("ab c", 3)).toBe("ab…");
    expect(snippetOf("a  b", 3)).toBe("a b");
    expect(snippetOf("   \t\n  ", 10)).toBe("");
    expect(snippetOf("abcdef", 0)).toBe("abcde…");

    const huge = `  Lead summary  ${"word ".repeat(100_000)}`;
    const t0 = performance.now();
    const out = snippetOf(huge, 40);
    expect(out.length).toBeLessThanOrEqual(40);
    expect(out.endsWith("…")).toBe(true);
    expect(performance.now() - t0).toBeLessThan(50);
  });

  test("parseAddress handles normal, edge, and adversarial inputs", () => {
    expect(parseAddress('"Ana Paula" <ANA@Example.com>')).toEqual({ name: "Ana Paula", address: "ana@example.com" });
    expect(parseAddress("ana@example.com <ana@example.com>")).toEqual({ address: "ana@example.com" });
    expect(parseAddress("bare a@b.co text")).toEqual({ address: "a@b.co" });
    expect(parseAddress("Line1\nName <a@b.com>")).toEqual({ address: "a@b.com" });
    expect(parseAddress("Name <@b@c>")).toEqual({ name: "Name", address: "@b@c" });
    expect(parseAddress("@b@c")).toEqual({ address: "@b@c" });
    expect(parseAddress("@@@")).toEqual({ address: "@@@" });
    expect(parseAddress("@@")).toBeNull();
    expect(parseAddress("no-at-sign")).toBeNull();
    expect(parseAddressList('"A, B" <a@b.com>, c@d.com')).toEqual([
      { name: "A, B", address: "a@b.com" },
      { address: "c@d.com" },
    ]);

    const t0 = performance.now();
    expect(parseAddress("x".repeat(50_000))).toBeNull();
    expect(performance.now() - t0).toBeLessThan(100);
  });
});

describe("pubsub head-pointer deque under burst", () => {
  test("preserves FIFO order and keeps latest 10,000 events on overflow burst", async () => {
    const sent: string[] = [];
    const troubles: { kind: PubSubTrouble; detail: Record<string, unknown> }[] = [];
    const notifier: PgNotifier = {
      async listen() {
        return async () => {};
      },
      async notify(_ch, payload) {
        sent.push(payload);
      },
      async notifyMany(_ch, payloads) {
        for (const p of payloads) sent.push(p);
      },
    };
    const ps = await createPostgresPubSub(notifier, {
      heartbeatMs: 60_000,
      onTrouble: (kind, detail) => troubles.push({ kind, detail }),
    });
    // Queue 12,000 events synchronously in one tick before setTimeout(flush, 0) runs.
    const t0 = performance.now();
    const pending: Promise<void>[] = [];
    for (let i = 0; i < 12_000; i++) pending.push(ps.publish("t", { type: "e", i }));
    await Promise.all(pending);
    expect(performance.now() - t0).toBeLessThan(1000);
    await ps.close?.();
    // 10,000 latest events + 1 missed mark payload
    const ids = sent
      .map((raw) => JSON.parse(raw) as { t: string; e: { i?: number } })
      .filter((x) => x.t === "t")
      .map((x) => x.e.i);
    expect(ids.length).toBe(10_000);
    expect(ids[0]).toBe(2000);
    expect(ids[ids.length - 1]).toBe(11_999);
    expect(troubles.some((t) => t.kind === "queue_full")).toBe(true);
  });
});

describe("error-reports.hermesStackFrame parity and ReDoS immunity", () => {
  test("parses Hermes, V8, and SpiderMonkey stack lines and rejects non-frames", () => {
    expect(hermesStackFrame("    at doWork (address at index.ios.bundle:1:23456)")).toEqual({
      filename: "index.ios.bundle",
      function: "doWork",
      lineno: 1,
      colno: 23456,
    });
    expect(hermesStackFrame("    at (address at index.ios.bundle?platform=ios#top:12:34)")).toEqual({
      filename: "index.ios.bundle",
      lineno: 12,
      colno: 34,
    });
    expect(hermesStackFrame("    at /app/index.ts:10:5")).toEqual({
      filename: "/app/index.ts",
      lineno: 10,
      colno: 5,
    });
    expect(hermesStackFrame("    at (address at :1:2)")).toBeUndefined();
    expect(hermesStackFrame("    at fn@ (:1:2")).toEqual({
      filename: " (",
      function: "fn",
      lineno: 1,
      colno: 2,
    });
    expect(hermesStackFrame("  @file.js:7:8")).toEqual({
      filename: "file.js",
      lineno: 7,
      colno: 8,
    });
    expect(hermesStackFrame("at a.js:1:2\r")).toBeUndefined();
    expect(hermesStackFrame("fn@a\nb.js:1:2")).toBeUndefined();
    expect(hermesStackFrame("fn@a.js:9999999999999999:12345678901234567")).toEqual({
      filename: "a.js",
      function: "fn",
      lineno: Number("9999999999999999"),
      colno: Number("12345678901234567"),
    });
  });

  test("handles adversarial malformed stack lines in linear time", () => {
    const t0 = performance.now();
    expect(hermesStackFrame(`${"a@".repeat(12_000)}no_line_col`)).toBeUndefined();
    expect(hermesStackFrame(`    at ${"a ".repeat(15_000)}not_a_frame:1:2`)).toEqual({
      filename: `${"a ".repeat(15_000)}not_a_frame`,
      lineno: 1,
      colno: 2,
    });
    expect(performance.now() - t0).toBeLessThan(150);
  });
});

describe("lazy mailparser and nodemailer boot", () => {
  test("importing @dougbot/adapters does not eagerly load mailparser or nodemailer", () => {
    const proc = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
        await import("./packages/adapters/src/index.ts");
        const loaded = Object.keys(require.cache);
        const bad = loaded.filter((p) => p.includes("mailparser") || p.includes("nodemailer"));
        console.log(JSON.stringify(bad));
        `,
      ],
      { cwd: `${import.meta.dir}/../../..` },
    );
    expect(proc.exitCode).toBe(0);
    expect(JSON.parse(proc.stdout.toString().trim())).toEqual([]);
  });
});
