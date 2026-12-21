import { afterEach, beforeEach, expect, test } from "bun:test";
import { countQueries, schema } from "@dougbot/db";
import { checkOutboundUrl, recordRead, recordToolRead } from "../src/outbound";
import { addRunStep } from "../src/runs";
import { type Fixture, setup } from "./fixtures";
import { runContext } from "./mail-fixtures";

let f: Fixture;
beforeEach(async () => {
  f = await setup();
});
afterEach(() => f.close());

const base = "https://docs.example/";
const text = "the annual conference is moving to a larger venue";

test("92ec84463e: clean addresses below the private-text window need no history queries", async () => {
  const ctx = await runContext(f);
  recordRead(ctx.runId, "mail_read", text);
  for (const path of ["", "a".repeat(200), "a/b/c", "path?empty=&q="]) {
    for (const tail of ["", "#top", `#${"İ".repeat(11)}`, `#${encodeURIComponent(text.slice(0, 23))}`]) {
      const { result, queries } = await countQueries(() => checkOutboundUrl(ctx, base + path + tail));
      expect(result).toBeNull();
      expect(queries).toBe(0);
    }
  }
  for (const q of ["open", text.slice(0, 23), "a".repeat(11) + " ".repeat(120) + "b".repeat(11)]) {
    const { result, queries } = await countQueries(() => checkOutboundUrl(ctx, `${base}?q=${encodeURIComponent(q)}`));
    expect(result).toBeNull();
    expect(queries).toBe(0);
  }
});

test("68083c0c55: protection follows new reads and full results across checks that skip history", async () => {
  const ctx = await runContext(f);
  const run = { id: ctx.runId, orgId: ctx.orgId };
  const full = "İ".repeat(12);
  for (const value of [text.slice(0, 24), full]) {
    const urls = ["?q=", "#"].map((key) => base + key + encodeURIComponent(value).replaceAll("%20", "+"));
    for (const url of urls) expect(await checkOutboundUrl(ctx, url)).toBeNull();
    const content = value === full ? "x".repeat(4100) + value : text;
    await addRunStep(f.db, run, "tool_result", { name: "mail_read", content: content.slice(0, 4000) });
    if (value === full) recordRead(ctx.runId, "mail_read", content);
    expect(await checkOutboundUrl(ctx, base)).toBeNull();
    for (const url of urls) expect((await checkOutboundUrl(ctx, url))?.code).toBe("outbound.private_text");
  }
  for (const join of ["&s=", "#"]) {
    const url = `${base}?q=the+annual${join}conference+is`;
    expect((await checkOutboundUrl(ctx, url))?.code).toBe("outbound.private_text");
  }
});

test("d069d71154: credentials and excessive lengths still require an address supplied by the conversation", async () => {
  const ctx = await runContext(f);
  for (const [part, code] of [
    [`ghs_42_${"x".repeat(26)}`, "outbound.credential"],
    [`?key=AKIA${"Z".repeat(16)}`, "outbound.credential"],
    ["p".repeat(201), "outbound.long"],
    [`?q=${" ".repeat(513)}end`, "outbound.long"],
  ] as const) {
    const url = base + encodeURI(part);
    expect((await checkOutboundUrl(ctx, url))?.code).toBe(code);
    await f.db.insert(schema.messages).values({
      orgId: ctx.orgId,
      channelId: ctx.channelId,
      authorType: "person",
      authorUserId: f.owner.id,
      body: url,
    });
    expect(await checkOutboundUrl(ctx, url)).toBeNull();
  }
});

test("68083c0c55 1c782fec4b e6e2ae9031: links in live results respect persisted reads and browser input on resume", async () => {
  for (const name of ["run_code", "browser_read", "web_fetch"]) {
    for (const written of [true, false]) {
      const ctx = await runContext(f);
      const run = { id: ctx.runId, orgId: ctx.orgId };
      const link = `${base}print?title=${encodeURIComponent(text)}`;
      await addRunStep(f.db, run, "tool_result", { name: "mail_read", content: text });
      if (written) await addRunStep(f.db, run, "tool_call", { name: "browser_fill", input: { text: link } });
      expect(await checkOutboundUrl(ctx, base)).toBeNull();
      const output = { content: `Link: ${link}`, data: { url: base } };
      const { queries } = await countQueries(() => recordToolRead(ctx, name, output, {}));
      if (name === "web_fetch") expect(queries).toBe(0);
      const expected = name === "web_fetch" || (name === "browser_read" && !written);
      const problem = await checkOutboundUrl(ctx, link);
      expect(problem?.code ?? null).toBe(expected ? null : "outbound.private_text");
    }
  }
});
