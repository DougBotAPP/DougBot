/**
 * What Claude Code's own ToolSearch can't find (issue #685, docs/adr/doug-0068-agent-as-cli-session.md, addendum
 * 2026-12-15). It only searches the tools our bridge listed. A CLI session's other tools, every connected app's
 * included, are behind our own `tool_search` / `tool_describe` / `tool_call`, so a search for Slack answered "No
 * matching deferred tools found" (or an unrelated tool) with Slack connected and allowed, and the agent told the
 * person it had no Slack. A hook of ours on ToolSearch, answered here over the CLI's control protocol (no shell, and
 * kept under `disableAllHooks`), adds where those tools are and the exact next call.
 */

/** Our hook's id in `initialize` and in the CLI's `hook_callback`. */
export const TOOL_SEARCH_HOOK = "dougbot_tool_search";
/** Seconds the CLI waits for our answer before it goes on without it. */
const HOOK_SECONDS = 10;

/** The hooks every Claude Code of ours registers with its `initialize`. */
export const controlHooks = () => ({
  PostToolUse: [{ matcher: "ToolSearch", hookCallbackIds: [TOOL_SEARCH_HOOK], timeout: HOOK_SECONDS }],
});

const OURS = "mcp__agentes__";
const QUERY_MAX = 200;
const NAMES_MAX = 10;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const bare = (name: string) => (name.startsWith(OURS) ? name.slice(OURS.length) : name);

/** The names a `select:` query asked for and didn't get; another server's are its own business. */
function missingOf(query: string, matches: readonly string[]): string[] {
  const got = new Set(matches.map((m) => bare(m).toLowerCase()));
  const asked = query
    .slice("select:".length)
    .split(",")
    .map((n) => n.trim())
    .filter((n) => n !== "" && (n.startsWith(OURS) || !n.startsWith("mcp__")))
    .map(bare);
  return [...new Set(asked)].filter((n) => !got.has(n.toLowerCase())).slice(0, NAMES_MAX);
}

/**
 * What to tell the model after a ToolSearch, or null when nothing was missed. `tools`: what the CLI said it has (its
 * `init`), which says whose search finds the rest: a CLI session's `tool_search`, or `find_tools` in any other run.
 */
export function toolSearchHint(tools: readonly string[], input: unknown): string | null {
  if (!isObj(input) || !isObj(input.tool_input)) return null;
  const query = typeof input.tool_input.query === "string" ? input.tool_input.query.trim().slice(0, QUERY_MAX) : "";
  if (!query) return null;
  const found = isObj(input.tool_response) ? input.tool_response.matches : null;
  // An answer in a shape we don't know: say nothing rather than call a hit a miss.
  if (!Array.isArray(found)) return null;
  const matches = found.filter((m): m is string => typeof m === "string");
  const has = (name: string) => tools.includes(`${OURS}${name}`);
  const catalog = has("tool_search");
  const named = /^select:/i.test(query);
  const missing = named ? missingOf(query, matches) : [];
  if (named ? missing.length === 0 : matches.length > 0 && !catalog) return null;
  const words = named ? missing.join(" ") : query.replace(/^\+/, "");
  const search = JSON.stringify({ query: words });
  const why = matches.length > 0 ? "It doesn't search all of your tools" : "That doesn't mean you lack the tool";
  const head = `${why}: ToolSearch only finds the few DougBot tools Claude Code lists by itself.`;
  const last = "Say a tool is missing only if that search doesn't have it either.";
  if (catalog) {
    const next = named ? `${OURS}tool_describe ${JSON.stringify({ names: missing })}` : `${OURS}tool_search ${search}`;
    return `${head} The others, connected apps (Slack, Google Drive…) included, are in DougBot's own catalog: call ${next}, then run the one you need with ${OURS}tool_call {"name": …, "arguments": {…}}. ${last}`;
  }
  if (has("find_tools")) {
    return `${head} Search the others, connected apps (Slack, Google Drive…) included, with ${OURS}find_tools ${search}, then run the one you need with ${OURS}use_tool. ${last}`;
  }
  return `${head} If ${OURS}tool_search or ${OURS}find_tools is in your tool list, search there with ${search} before you say a tool is missing.`;
}

/** The CLI's `hook_callback` for our hook, answered; null for any other control request. */
export function answerToolSearchHook(ev: Record<string, unknown>, tools: readonly string[]): string | null {
  if (ev.type !== "control_request" || !isObj(ev.request) || typeof ev.request_id !== "string") return null;
  if (ev.request.subtype !== "hook_callback" || ev.request.callback_id !== TOOL_SEARCH_HOOK) return null;
  const hint = toolSearchHint(tools, ev.request.input);
  const response = hint ? { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: hint } } : {};
  return `${JSON.stringify({
    type: "control_response",
    response: { subtype: "success", request_id: ev.request_id, response },
  })}\n`;
}
