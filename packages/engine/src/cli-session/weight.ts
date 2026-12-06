import { MCP_ALWAYS_LOAD, MCP_TOOLS_MAX, type McpToolInfo } from "@dougbot/adapters";
import type { Executor } from "@dougbot/db";
import type { BrainTool } from "../brains/types";
import { cutText } from "../format";
import { addRunStep } from "../runs";
import { toBrainSchema } from "../tools/schema-compat";

/**
 * The weight of what a CLI session sends the model (docs/adr/doug-0068-agent-as-cli-session.md, addendum
 * 2026-12-05): each `# ` section of the system text and the bridge's `tools/list`, in characters, kept on the run's
 * `context` steps so production shows where the weight is. Sizes only, never text.
 */

/** Most characters of one tool's description on the bridge. */
export const MCP_DESCRIPTION_MAX = 4000;

/** The bridge's `tools/list` as the runner gets it: schemas the coding CLIs accept, descriptions cut. */
export function mcpListing(tools: readonly BrainTool[]): McpToolInfo[] {
  return tools.slice(0, MCP_TOOLS_MAX).map((t) => ({
    name: t.name,
    description: cutText(t.description, MCP_DESCRIPTION_MAX),
    inputSchema: toBrainSchema(t.inputSchema),
    ...(t.upFront ? { _meta: { [MCP_ALWAYS_LOAD]: true } } : {}),
  }));
}

const sizeOf = (v: unknown) => JSON.stringify(v ?? null).length;

/** How heavy a listing is: count, characters of the whole, of its descriptions, and its heaviest tools. */
export function toolsListWeight(listed: readonly McpToolInfo[], top = 8) {
  const each = listed.map((t) => ({ name: t.name, chars: sizeOf(t), description: t.description.length }));
  return {
    count: listed.length,
    chars: sizeOf(listed),
    descriptionChars: each.reduce((n, t) => n + t.description, 0),
    heaviest: [...each]
      .sort((a, b) => b.chars - a.chars)
      .slice(0, top)
      .map((t) => [t.name, t.chars] as const),
  };
}

/** Runs whose listing was already recorded, with its size: a run's turns list again, and the same list once is enough. */
const recorded = new Map<string, number>();
const RECORDED_MAX = 2000;

/** Keeps the listing's weight on the run (once per run and size); never fails the listing. */
export function recordToolsList(db: Executor, id: { orgId: string; runId: string }, listed: readonly McpToolInfo[]) {
  const weight = toolsListWeight(listed);
  if (recorded.get(id.runId) === weight.chars) return;
  if (recorded.size >= RECORDED_MAX) recorded.clear();
  recorded.set(id.runId, weight.chars);
  void addRunStep(db, { id: id.runId, orgId: id.orgId }, "context", { toolsList: weight }).catch(() => {});
}
