import { expect, test } from "bun:test";
import type { ToolContext } from "../src";
import { accountsIn, jsonRpcMembers } from "../src/connectors/mcp";
import { takesFileUrl, withFileLinks, withOffsets } from "../src/connectors/mcp-files";
import { repairInput } from "../src/tools/repair-input";

const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const text = { type: "string" };

test("a call in slightly the wrong shape is put right", () => {
  expect(repairInput(object({ fileId: text }, ["fileId"]), { file_id: "a" })).toEqual({ fileId: "a" });
  expect(repairInput(object({ item_id: text }, ["item_id"]), { id: "a" })).toEqual({ item_id: "a" });
  expect(repairInput(object({ workspace_gid: text }, ["workspace_gid"]), { workspace: "1" })).toEqual({
    workspace_gid: "1",
  });
  expect(repairInput(object({ brandId: text }, ["brandId"]), { brandId: 7390882 })).toEqual({ brandId: "7390882" });
  expect(repairInput(object({ n: { type: "integer" } }), { n: "3" })).toEqual({ n: 3 });
  // One text where a list goes is a list of one, commas and all: nothing is guessed.
  expect(repairInput(object({ f: { type: "array", items: text } }), { f: "a, b" })).toEqual({ f: ["a, b"] });
  expect(repairInput(object({ to: { type: "array", items: text } }), { to: "Rua A, 123" })).toEqual({
    to: ["Rua A, 123"],
  });
  // Split only when the items say what each looks like and every part fits.
  const emails = object({ to: { type: "array", items: { type: "string", format: "email" } } });
  expect(repairInput(emails, { to: "ana@x.com, bia@y.com" })).toEqual({ to: ["ana@x.com", "bia@y.com"] });
  expect(repairInput(emails, { to: "ana@x.com" })).toEqual({ to: ["ana@x.com"] });
  expect(repairInput(emails, { to: "Ana, ana@x.com" })).toEqual({ to: ["Ana, ana@x.com"] });
  const codes = object({ ids: { type: "array", items: { type: "string", pattern: "^[0-9]+$" } } });
  expect(repairInput(codes, { ids: "12, 34" })).toEqual({ ids: ["12", "34"] });
  expect(repairInput(object({ steps: { type: "array" } }, ["steps"]), { arguments: { steps: [] } })).toEqual({
    steps: [],
  });
});

test("nothing is guessed, dropped or overwritten", () => {
  expect(repairInput(object({ fileId: text }, ["fileId"]), {})).toBeNull();
  expect(repairInput(object({ a: text }), { a: "x", extra: 1 })).toBeNull();
  expect(repairInput(object({ user_id: text, team_id: text }, ["user_id", "team_id"]), { id: "x" })).toBeNull();
  expect(repairInput(object({ fileId: text }, ["fileId"]), { fileId: "a", file_id: "b" })).toBeNull();
});

test("a Drive file goes to a server as a link, inside JSON text too, and is refused without a way out", async () => {
  const id = "01a1cfdd-e1a9-7072-b028-7ade8349f53c";
  const ctx = { orgId: "o" } as ToolContext;
  expect(await withFileLinks({}, ctx, { url: "https://a.b/c", n: 1 })).toEqual({
    input: { url: "https://a.b/c", n: 1 },
  });
  expect(await withFileLinks({}, ctx, { info: `{"media":["drive:${id}"]}` })).toEqual({
    refused: "Files can't be sent by link from this server.",
  });
  expect(takesFileUrl(object({ info: { type: "string", description: "media: public URLs to image files" } }))).toBe(
    true,
  );
  expect(takesFileUrl(object({ query: text }))).toBe(false);
});

test("a time gets the offset its field asks for, from the call's own timezone", () => {
  const schema = object({
    fromDate: { type: "string", description: "ISO 8601 (YYYY-MM-DDTHH:MM:SS±HH:MM)" },
    toDate: { type: "string", description: "±HH:MM" },
    timezone: text,
  });
  expect(withOffsets(schema, { fromDate: "2026-11-23", toDate: "2026-11-24", timezone: "America/Sao_Paulo" })).toEqual({
    fromDate: "2026-11-23T00:00:00-03:00",
    toDate: "2026-11-24T23:59:59-03:00",
    timezone: "America/Sao_Paulo",
  });
  expect(withOffsets(schema, { fromDate: "2026-11-23" })).toEqual({ fromDate: "2026-11-23" });
});

test("Cloudflare's accounts are read from its refusal, and an answer whose text isn't text passes", () => {
  const a = "f".repeat(32);
  const b = "a".repeat(32);
  const said = JSON.stringify({
    error: "x",
    available_accounts: [
      { id: a, name: "One" },
      { id: b, name: "Two" },
    ],
  });
  expect(accountsIn(said)).toBe(`One (${a}), Two (${b})`);
  expect(accountsIn("no")).toBeNull();
  expect(jsonRpcMembers({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: { a: 1 } }] } })).toEqual({
    jsonrpc: "2.0",
    id: 1,
    result: { content: [{ type: "text", text: '{"a":1}' }] },
  });
});
