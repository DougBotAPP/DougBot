import { expect, test } from "bun:test";
import { T3_CODE_ALLOWED_TOOLS } from "@dougbot/adapters/machine-protocol";
import {
  answerToolHook,
  controlHooks,
  mayBeOurHook,
  TOOL_BATCH_HOOK,
  TOOL_SEARCH_HOOK,
  toolSearchHint,
  unlistedToolHint,
} from "../../runner/tool-search";

/** A search in Claude Code's own ToolSearch that misses a tool of ours says where it is (issue #685). */

const CLI = ["ToolSearch", "mcp__agentes__tool_search", "mcp__agentes__tool_describe", "mcp__agentes__tool_call"];
const RUN = ["ToolSearch", "mcp__agentes__find_tools", "mcp__agentes__use_tool"];
/** What the CLI hands a PostToolUse hook (2.1.346). */
const searched = (query: string, matches: string[] = []) => ({
  hook_event_name: "PostToolUse",
  tool_name: "ToolSearch",
  tool_input: { query, max_results: 5 },
  tool_response: { matches, query, total_deferred_tools: 2 },
});

test("a connected app's tool asked for by name: the exact call that reads it in our catalog", () => {
  const hint = toolSearchHint(
    CLI,
    searched("select:mcp__agentes__slack_send_message, mcp__agentes__google_drive_find_file"),
  );
  expect(hint).toContain("doesn't mean you lack the tool");
  expect(hint).toContain(
    'mcp__agentes__tool_describe {"names":["slack_send_message","google_drive_find_file"]}, then run',
  );
  expect(hint).toContain("mcp__agentes__tool_call");
  // Only what was missed, when the search found the rest.
  const part = toolSearchHint(
    CLI,
    searched("select:mcp__agentes__vault_list,slack_send_message", ["mcp__agentes__vault_list"]),
  );
  expect(part).toContain('{"names":["slack_send_message"]}');
});

test("words: our own search takes the same ones, an unrelated match included", () => {
  expect(toolSearchHint(CLI, searched("+slack send"))).toContain('mcp__agentes__tool_search {"query":"slack send"}');
  // "slack list messages" matched `vault_list` in the real CLI: a wrong hit reads as "no Slack" too.
  expect(toolSearchHint(CLI, searched("slack list messages", ["mcp__agentes__vault_list"]))).toContain(
    'mcp__agentes__tool_search {"query":"slack list messages"}',
  );
});

test("a run that isn't a CLI session has find_tools; with neither listed yet, both are named", () => {
  expect(toolSearchHint(RUN, searched("select:mcp__agentes__slack_send_message"))).toContain(
    'mcp__agentes__find_tools {"query":"slack_send_message"}, then run the one you need with mcp__agentes__use_tool',
  );
  expect(toolSearchHint(RUN, searched("slack", ["mcp__agentes__slack_send_message"]))).toBeNull();
  expect(toolSearchHint([], searched("slack"))).toContain("If mcp__agentes__tool_search or mcp__agentes__find_tools");
});

test("nothing missed, another server's tool or an unknown shape: not a word", () => {
  expect(toolSearchHint(CLI, searched("select:mcp__agentes__vault_list", ["mcp__agentes__vault_list"]))).toBeNull();
  expect(toolSearchHint(CLI, searched("select:mcp__figma__get_file"))).toBeNull();
  expect(toolSearchHint(CLI, searched(""))).toBeNull();
  for (const odd of [null, "x", {}, { tool_input: { query: "slack" } }]) expect(toolSearchHint(CLI, odd)).toBeNull();
});

test("only our own hook is answered, always as a success", () => {
  expect(controlHooks().PostToolUse[0]).toMatchObject({ matcher: "ToolSearch", hookCallbackIds: [TOOL_SEARCH_HOOK] });
  const ask = (callback_id: string, input: unknown) =>
    answerToolHook(
      { type: "control_request", request_id: "h1", request: { subtype: "hook_callback", callback_id, input } },
      CLI,
    );
  expect(ask("another", searched("slack"))).toBeNull();
  expect(answerToolHook({ type: "assistant", text: TOOL_SEARCH_HOOK }, CLI)).toBeNull();
  expect(JSON.parse(ask(TOOL_SEARCH_HOOK, searched("slack")) ?? "")).toMatchObject({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: "h1",
      response: { hookSpecificOutput: { hookEventName: "PostToolUse" } },
    },
  });
  expect(JSON.parse(ask(TOOL_SEARCH_HOOK, null) ?? "")).toMatchObject({
    response: { subtype: "success", response: {} },
  });
});

/** What the CLI hands a PostToolBatch hook (2.1.175 and 2.1.351), a call it refused by itself included. */
const refused = (name: string) => ({
  tool_name: name,
  tool_input: {},
  tool_use_id: "toolu_1",
  tool_response: `<tool_use_error>Error: No such tool available: ${name}</tool_use_error>`,
});
const round = (...tool_calls: unknown[]) => ({ hook_event_name: "PostToolBatch", tool_calls });

test("a connected app's tool called by its own name: the exact call that runs it (issue #817)", () => {
  const hint = unlistedToolHint(CLI, round(refused("mcp__agentes__supabase_list_projects")));
  expect(hint).toContain("doesn't mean you lack supabase_list_projects");
  expect(hint).toContain('mcp__agentes__tool_call {"name": "supabase_list_projects", "arguments": {…}}');
  expect(hint).toContain('mcp__agentes__tool_describe {"names":["supabase_list_projects"]}');
  // Without the prefix too; each name once.
  const two = unlistedToolHint(CLI, round(refused("mail_send"), refused("mail_send"), refused("supabase_execute_sql")));
  expect(two).toContain('{"names":["mail_send","supabase_execute_sql"]}');
  // A run that isn't a CLI session has `use_tool`; with no list known yet, both are named.
  expect(unlistedToolHint(RUN, round(refused("mcp__agentes__supabase_list_projects")))).toContain(
    'mcp__agentes__use_tool {"tool": "supabase_list_projects", "arguments": {…}}',
  );
  expect(unlistedToolHint([], round(refused("mail_send")))).toContain("If mcp__agentes__tool_call or");
});

test("a round that went well, another server's or Claude Code's own tool, an odd shape: not a word", () => {
  const ran = {
    tool_name: "mcp__agentes__tool_call",
    tool_input: {},
    tool_response: "No such tool available? It ran.",
  };
  expect(unlistedToolHint(CLI, round(ran))).toBeNull();
  for (const name of ["mcp__figma__get_file", "Bash", "WebFetch"])
    expect(unlistedToolHint(CLI, round(refused(name)))).toBeNull();
  // Listed, and gone since: our server went away, and no other way in would work.
  expect(unlistedToolHint(CLI, round(refused("mcp__agentes__tool_search")))).toBeNull();
  for (const odd of [null, {}, round(null), round({ tool_name: "mail_send", tool_response: [] })])
    expect(unlistedToolHint(CLI, odd)).toBeNull();
});

test("the round's hook is always answered, so the CLI never waits for it", () => {
  expect(controlHooks().PostToolBatch[0]).toMatchObject({ hookCallbackIds: [TOOL_BATCH_HOOK] });
  const ask = (input: unknown) => {
    const ev = {
      type: "control_request",
      request_id: "b1",
      request: { subtype: "hook_callback", callback_id: TOOL_BATCH_HOOK, input },
    };
    expect(mayBeOurHook(JSON.stringify(ev))).toBe(true);
    return JSON.parse(answerToolHook(ev, CLI) ?? "");
  };
  expect(ask(round(refused("mcp__agentes__supabase_list_projects")))).toMatchObject({
    response: {
      subtype: "success",
      request_id: "b1",
      response: { hookSpecificOutput: { hookEventName: "PostToolBatch" } },
    },
  });
  expect(ask(round()).response).toEqual({ subtype: "success", request_id: "b1", response: {} });
});

test("4ed2c214ea: select preserves complete missing names across the text query limit", () => {
  const prefix = "mcp__agentes__";
  for (const [i] of T3_CODE_ALLOWED_TOOLS.entries()) {
    const names = [...T3_CODE_ALLOWED_TOOLS.slice(i), ...T3_CODE_ALLOWED_TOOLS.slice(0, i)];
    const query = `select:${names.flatMap((name) => [prefix + name, name]).join(",")}`;
    for (let found = 0; found <= names.length; found++) {
      const expected = names.slice(found, found + 10);
      const input = searched(
        query,
        names.slice(0, found).map((name, j) => (j % 2 ? prefix : "") + name),
      );
      const hint = toolSearchHint(CLI, input);
      if (!expected.length) {
        expect(hint).toBeNull();
        expect(toolSearchHint(RUN, input)).toBeNull();
        continue;
      }
      expect(hint).toContain(JSON.stringify({ names: expected }));
      const calls = [...(toolSearchHint(RUN, input) ?? "").matchAll(/mcp__agentes__find_tools (\{[^}]+\})/g)];
      const searches = calls.map((m) => {
        const { query, queries } = JSON.parse(m[1] ?? "");
        const batch = queries ?? [query];
        expect(batch.length).toBeLessThanOrEqual(5);
        return batch;
      });
      expect(searches.flat()).toEqual(expected);
    }
  }
});

test("e7b66dc419: a missed batch gives the same complete search calls as a missed selection", () => {
  for (let count = 1; count <= T3_CODE_ALLOWED_TOOLS.length; count++) {
    const names = T3_CODE_ALLOWED_TOOLS.slice(0, count);
    const input = names.flatMap((name) => [refused(name), refused(`mcp__agentes__${name}`)]);
    const calls = (hint: string | null) => hint?.match(/mcp__agentes__find_tools \{[^}]+\}/g);
    const expected = calls(toolSearchHint(RUN, searched(`select:${names.join(",")}`)));
    expect(expected?.length).toBe(Math.ceil(Math.min(count, 10) / 5));
    expect(calls(unlistedToolHint(RUN, round(...input)))).toEqual(expected);
  }
  for (const name of ["", "a".repeat(201)]) {
    expect(unlistedToolHint(RUN, round(refused(`mcp__agentes__${name}`)))).toBeNull();
    expect(toolSearchHint(CLI, searched(`select:mcp__agentes__${name}`))).toBeNull();
  }
});
