import { listedByName } from "../cli-session/tool-catalog";
import { normalOf } from "../search-normalization";
import { namedConnections } from "../tool-loading";
import { untrustedBlock } from "../untrusted";
import { directoryRole, ON_DEMAND_FIND, ON_DEMAND_USE } from "./directory";
import { isSensitive } from "./gateway";
import { type RecordSelection, requestedFields } from "./record-selection";
import { requestedRecord } from "./result-table";
import { toolKind } from "./run-policy";
import { toolWords, translatedTerms } from "./tool-words";
import type { ToolDefinition } from "./types";

const otherSources = new Set(["search_context", "read_artifact", "web_search", "web_fetch"]);

/** Only the advertised menu changes. Both directories search the original
 * definitions, including these sources, and the gateway checks each call. */
export function appReadMenu(tools: ToolDefinition[], selection: RecordSelection | undefined, cli: boolean) {
  if (typeof selection !== "object" || !selection.app || !selection.connectionId) return tools;
  const find = cli ? undefined : tools.find((t) => t.name === ON_DEMAND_FIND && directoryRole(t)?.kind === "find");
  if (!cli && (!find || !tools.some((t) => t.name === ON_DEMAND_USE && directoryRole(t)?.kind === "use"))) return tools;
  return tools.filter((t) => t.connectionId || !otherSources.has(t.name) || isSensitive(t));
}

const lookup =
  /^(?:consulte|confira|verifique|liste|mostre|busque|pesquise|qual|quais|quem|quant[oa]s?|quando|onde|check|list|show|find|search|look up|what|which|who|when|where|how (?:many|much))\s/iu;
const generic = new Set("get list search read show check find look up fetch retrieve query current".split(" "));
// Only an unambiguous final instruction on answer format. Every preceding
// restriction still applies, even when the last clause asks for a bare number.
const totalOnly =
  /\s(?:(?:informe|responda|retorne|mostre|diga) (?:apenas|somente|s[oó]) (?:com )?(?:o total|a soma)|(?:give|show|return|report|answer) (?:only|just) (?:with )?the (?:total|sum))[.!]?$/iu;

export function looksLikeRead(request: string) {
  const text = request.trim().replace(/^@\S+\s+/, "");
  return text.length <= 240 && lookup.test(text) && !/[\n@`"“”‘’]|https?:/iu.test(text);
}

const NEGATION =
  /(?:^|[^\p{L}\p{N}])(?:n[aã]o|sem|somente|apenas|s[oó]|nunca|exclusivamente|only|without|never|not|don't)(?![\p{L}\p{N}])/iu;
const CAMEL_SPLIT = /([a-z0-9])([A-Z])/g;

/**
 * A shortcut past a discovery call for one named app. Only the tool name is
 * evidence of a match. Every specific word of that name must be accounted for.
 * Supply at most two simple input signatures. Keep the tool list and its cache
 * key intact. No data read, authorization or execution happens here.
 */
export function namedReadHint(
  request: string,
  granted: readonly ToolDefinition[],
  shown: readonly ToolDefinition[],
  cli: boolean,
  matches?: ReturnType<typeof namedConnections>,
): { text: string; exact: boolean } | null {
  if (!looksLikeRead(request)) return null;
  const resolvedMatches = matches ?? namedConnections(request, granted);
  const app = resolvedMatches.length === 1 ? resolvedMatches[0] : null;
  if (!app?.connectionId || !app.connectorLabel) return null;
  let shownNames: Set<string> | null = null;
  if (!cli) {
    let hasOnDemandUse = false;
    shownNames = new Set<string>();
    for (const t of shown) {
      shownNames.add(t.name);
      if (!hasOnDemandUse && t.name === ON_DEMAND_USE && directoryRole(t)?.kind === "use") hasOnDemandUse = true;
    }
    if (!hasOnDemandUse) return null;
  }
  const task = request.trim().replace(/^@\S+\s+/, "");
  const key = requestedRecord(task);
  const selection = key ? requestedFields(task, key) : undefined;
  const text = selection ? task.slice(0, task.indexOf("?")) : task.replace(totalOnly, "");
  if (NEGATION.test(text)) return null;
  const label = translatedTerms(toolWords(app.connectorLabel));
  const asked = translatedTerms(toolWords(text));
  const specs = [];
  let canSum = !selection && text !== task;
  let exactRead = false;
  const subjects = new Set<string>();
  for (const t of granted) {
    if (
      t.connectionId !== app.connectionId ||
      t.ownerUserId ||
      t.destructiveHint ||
      t.unasked ||
      t.whyAsks ||
      isSensitive(t) ||
      t.actions ||
      toolKind(t).kind !== "read"
    )
      continue;
    if (cli ? listedByName(t.name) : shownNames?.has(t.name)) continue;
    // getSales and get_sales both require "sales". A search index can also
    // store the joined spelling, but requiring both would reject natural language.
    const words = toolWords(t.name.replace(CAMEL_SPLIT, "$1 $2"));
    const subject = words.filter((word) => !label.has(word) && !generic.has(word));
    if (!subject.length || !subject.every((word) => asked.has(word))) continue;
    const key = subject.sort().join(" ");
    if (specs.length === 2 || subjects.has(key)) return null;
    subjects.add(key);
    // No sample values, free-form descriptions, or partial schemas in a conversation.
    // Complex input stays behind discovery, where its full guidance is available.
    const input = simpleInput(t);
    if (!input) return null;
    if (!t.external) canSum = false;
    exactRead =
      !!selection &&
      t.external === true &&
      t.inputSchema.additionalProperties === false &&
      translatedTerms(subject).has(selection.subject);
    specs.push({ name: t.name, input });
  }
  if (!specs.length) return null;
  // Only for the explicitly requested source and an empty, closed input
  // schema. A schema description can otherwise look like a literal argument.
  const single = specs.length === 1 ? specs[0] : undefined;
  const source = selection?.app;
  if (
    source &&
    source === normalOf(app.connectorLabel) &&
    single &&
    exactRead &&
    !Object.keys(single.input.fields).length
  ) {
    const call = cli ? "tool_call" : "use_tool";
    const params = JSON.stringify(cli ? { name: single.name, arguments: {} } : { tool: single.name, arguments: {} });
    const format =
      selection.columns.length === 1 ? "the requested value" : "the two requested values, separated by a comma";
    return {
      exact: true,
      text: `Use ${call} to read the requested app now. Do not write an answer or JSON before calling the tool. Use the exact parameters below. After the tool result, give just ${format}.\n\n## Matching app tools\nParameters for ${call}:\n${untrustedBlock("tool catalog", params)}`,
    };
  }
  const data = JSON.stringify(specs);
  if (data.length > 1200) return null;
  const call = cli ? "tool_call (name, arguments)" : "use_tool (tool, arguments)";
  const check = canSum
    ? "For sums of entire pages, set pageTotals=true outside arguments. Verify filters, units and pagination."
    : "Verify results.";
  return {
    exact: false,
    text: `## Matching app tools\nIf relevant, use ${call} directly for these reads. ${check} Other tools remain searchable.\n${untrustedBlock("tool catalog", data)}`,
  };
}

const fieldName = /^[a-zA-Z0-9_-]{1,64}$/;
function simpleInput({ name, inputSchema: schema }: ToolDefinition) {
  if (!fieldName.test(name) || schema.type !== "object") return null;
  const { properties, required = [] } = schema;
  if (!properties || typeof properties !== "object" || Array.isArray(properties) || !Array.isArray(required))
    return null;
  if (
    Object.keys(schema).some(
      (k) => !["type", "properties", "required", "additionalProperties", "description", "title"].includes(k),
    )
  )
    return null;
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean") return null;
  if (required.some((k) => typeof k !== "string" || !Object.hasOwn(properties, k))) return null;
  const fields: Record<string, string> = Object.create(null);
  for (const [k, field] of Object.entries(properties)) {
    if (!fieldName.test(k) || !field || !["string", "integer", "number", "boolean"].includes(field.type)) return null;
    if (Object.keys(field).some((key) => key !== "type" && key !== "description" && key !== "title")) return null;
    fields[k] = field.type;
  }
  return { fields, required };
}
