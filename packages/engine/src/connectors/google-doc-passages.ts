import { ConflictError, ForbiddenError } from "../errors";
import { grantedScopeKeys } from "../tools/scopes";
import { mayUseDocTool, personDocsConnections } from "./composio-docs";
import {
  conversationAgents,
  type DocAskDeps,
  type DocPlace,
  type DocWho,
  lastDocEditor,
  postDocRequest,
} from "./google-doc-requests";
import { asApi, readByLink, type ViewDeps } from "./google-doc-shared";
import { type DocModel, readDocument } from "./native/google/docs-plan";

/** The browser matches only contiguous text. A gap in Google's indexes (e.g. table cells) or an
 * inline object ends a block. Never send a placeholder or the immutable final newline for replacement. */
function blocksOf(model: DocModel) {
  const blocks: { start: number; text: string }[] = [];
  const { text, at } = model;
  let i = 0;
  while (i < text.length) {
    const start = at[i];
    if (start === undefined || start >= model.bodyEnd - 1 || text[i] === "\ufffc") {
      i++;
      continue;
    }
    let end = i + 1;
    while (
      end < text.length &&
      at[end] === start + end - i &&
      start + end - i < model.bodyEnd - 1 &&
      text[end] !== "\ufffc"
    )
      end++;
    blocks.push({ start, text: text.slice(i, end) });
    i = end;
  }
  return blocks;
}

interface Chosen {
  connectionId: string;
  tabId: string | null;
  revisionId: string;
  start: number;
  end: number;
  agentId: string;
  note: string;
}

/** No clipboard input on either route. Re-authorize, re-read and derive the excerpt from Google on submit. */
async function passages(deps: ViewDeps, who: DocWho, place: DocPlace, chosen?: Chosen) {
  const { agents } = await conversationAgents(deps, who, place);
  const accounts = await personDocsConnections(deps.db, who.actorId, who.orgId, deps);
  const grants = await Promise.all(
    agents.map(async ({ id, name }) => ({ id, name, keys: await grantedScopeKeys(deps.db, who.orgId, id) })),
  );
  const eligible = accounts
    .map((account) => ({
      account,
      editors: grants.filter((a) => mayUseDocTool(a.keys, account, "docs_edit")).map(({ id, name }) => ({ id, name })),
    }))
    .filter(
      ({ account, editors }) =>
        editors.length &&
        (!chosen || (account.id === chosen.connectionId && editors.some((a) => a.id === chosen.agentId))),
    );
  if (!eligible.length) throw new ForbiddenError("No editor in this conversation", "google_doc.no_editor");
  const { via, raw } = await readByLink(
    deps,
    who.orgId,
    place.documentId,
    eligible.map((e) => e.account),
  );
  const editors = eligible.find((e) => e.account.id === via.connectionId)?.editors ?? [];
  if (!chosen && editors.length > 1) {
    const recent = await lastDocEditor(deps, who, place);
    editors.sort((a, b) => Number(b.id === recent) - Number(a.id === recent) || a.name.localeCompare(b.name));
  }
  const first = readDocument(raw, chosen?.tabId);
  if (!first.revisionId) throw new ForbiddenError("No write access", "google_doc.no_editor");
  const tabs = chosen || !first.tabs.length ? [{ id: first.tabId, title: "" }] : first.tabs;
  return {
    connectionId: via.connectionId,
    revisionId: first.revisionId,
    agents: editors,
    tabs: tabs.map(({ id, title }) => ({
      id,
      title,
      blocks: blocksOf(id === first.tabId ? first : readDocument(raw, id)),
    })),
  };
}

export function googleDocPassages(deps: ViewDeps, who: DocWho, place: DocPlace) {
  return asApi(() => passages(deps, who, place));
}

export function askGoogleDocPassage(deps: DocAskDeps, who: DocWho, place: DocPlace, chosen: Chosen) {
  return asApi(async () => {
    const live = await passages(deps, who, place, chosen);
    const { start, end } = chosen;
    const block = live.tabs
      .find((t) => t.id === chosen.tabId)
      ?.blocks.find((b) => start >= b.start && end <= b.start + b.text.length);
    if (
      !block ||
      end <= start ||
      end - start > 10000 ||
      live.revisionId !== chosen.revisionId ||
      live.connectionId !== chosen.connectionId
    )
      throw new ConflictError("Selection expired", "connector.excerpt_changed");
    const excerpt = block.text.slice(start - block.start, end - block.start);
    if (!excerpt.trim() || /[\ud800-\udfff]/u.test(excerpt))
      throw new ConflictError("Invalid range", "connector.excerpt_changed");
    return postDocRequest(deps, who, place, { ...chosen, documentId: place.documentId, excerpt });
  });
}
