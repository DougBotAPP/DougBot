import { useMemo, useState } from "react";
import {
  OPEN_WIKI_ACCESS,
  type WikiAccess,
  type WikiLevel,
  wikiAccessDraft,
  wikiAccessOf,
  wikiBaseLevels,
  wikiRowCap,
} from "./wiki";

export type WikiGroup = "roles" | "users" | "agentRows";

/** Both editors use the same levels. A person may qualify through a role
 * held in the folder, so the server checks individual people on save. */
export function useWikiAccess(initial: Partial<WikiAccess>, above: WikiAccess | null) {
  const [opened] = useState(() => ({ initial, draft: wikiAccessDraft(initial) }));
  const [draft, setDraft] = useState(opened.draft);
  const limit = useMemo(() => wikiAccessDraft(above ?? OPEN_WIKI_ACCESS), [above]);
  const cap = (group: WikiGroup, id: string) =>
    group === "users" ? "edit" : wikiRowCap(group === "roles" ? limit.people : limit.agents, limit[group][id]);
  const base = (key: "people" | "agents") => ({
    level: draft[key],
    levels: wikiBaseLevels(limit[key]).reverse(),
    onChange: (next: WikiLevel) => setDraft((d) => ({ ...d, [key]: next })),
  });
  const row = (group: WikiGroup, id: string) => {
    const key = group === "agentRows" ? "agents" : "people";
    const base = draft[key];
    const most = cap(group, id);
    const levels: WikiLevel[] = [];
    if (most !== "none" && base !== "view") levels.push("view");
    if (most === "edit") levels.push("edit");
    const value = draft[group][id];
    return {
      base,
      levels,
      value: base !== "edit" && value && levels.includes(value) ? value : undefined,
      onChange: (next: WikiLevel | null) =>
        setDraft((d) => ({
          ...d,
          [group]: { ...d[group], [id]: next ?? "none" },
          // Adding the first row while everyone edits starts a limited selection.
          ...(next && next !== "none" && d[key] === "edit" ? { [key]: "none" } : {}),
        })),
    };
  };
  const access = () => {
    const result = wikiAccessOf(draft, above);
    // Someone may read through a role and edit by name. Don't rewrite
    // independent lists the other half of the form never touched.
    const { initial, draft: start } = opened;
    if (start.people === draft.people && start.users === draft.users && start.roles === draft.roles) {
      result.audience = initial.audience ?? null;
      result.editors = initial.editors ?? null;
    }
    if (start.agents === draft.agents && start.agentRows === draft.agentRows) {
      result.agentIds = initial.agentIds ?? null;
      result.agentEditorIds = initial.agentEditorIds ?? null;
    }
    return result;
  };
  return { cap, base, row, access };
}
