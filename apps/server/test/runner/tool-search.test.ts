import { expect, test } from "bun:test";
import { answerToolSearchHook, controlHooks, TOOL_SEARCH_HOOK, toolSearchHint } from "../../runner/tool-search";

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
    answerToolSearchHook(
      { type: "control_request", request_id: "h1", request: { subtype: "hook_callback", callback_id, input } },
      CLI,
    );
  expect(ask("another", searched("slack"))).toBeNull();
  expect(answerToolSearchHook({ type: "assistant", text: TOOL_SEARCH_HOOK }, CLI)).toBeNull();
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
