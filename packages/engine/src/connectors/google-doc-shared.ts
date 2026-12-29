import type { Database } from "@dougbot/db";
import { ConflictError } from "../errors";
import type { ComposioConnectors } from "./composio";
import { docsReachOver, isComposioDocs, personDocsReach } from "./composio-docs";
import { activeConnections, type ConnectorConnection, type ConnectorDeps, connectionSecret } from "./connections";
import { openShared } from "./native/google/doc-readings";
import { type DocsReach, nativeDocsReach } from "./native/google/docs";
import { documentRef } from "./native/google/docs-plan";
import { NativeError } from "./native/types";

/**
 * What the two sides of a Google Doc beside the conversation share (docs/adr/doug-0233-google-docs-edits.md): the
 * document itself (`google-doc-view.ts`) and the requests made on it (`google-doc-requests.ts`).
 */

export const EDIT_ID = /Edit id: ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

export interface ViewDeps {
  db: Database;
  native?: ConnectorDeps;
  composio: ComposioConnectors | null | undefined;
}

export type Verb = "edit" | "undo";
export const verbOf = (tool: string): Verb | null =>
  tool.endsWith("docs_edit") ? "edit" : tool.endsWith("docs_undo") ? "undo" : null;

export function documentIdOf(params: Record<string, unknown>): string | null {
  const given = typeof params.document === "string" ? params.document : "";
  if (!given) return null;
  try {
    return documentRef(given).documentId;
  } catch {
    return null;
  }
}

async function nativeReachForConnection(native: ConnectorDeps, connection: ConnectorConnection): Promise<DocsReach> {
  const secret = await connectionSecret(native, connection);
  if (!secret) throw new NativeError("connector.needs_reconnect", "Reconnect Google Workspace.");
  return nativeDocsReach({ connection, secret, http: native.http ?? fetch });
}

export async function reachFor(deps: ViewDeps, orgId: string, connectionId: string | null): Promise<DocsReach> {
  if (deps.native && connectionId) {
    const connection = (await activeConnections(deps.db, orgId)).find(
      (c) => c.id === connectionId && c.connector === "google-workspace",
    );
    if (connection) return nativeReachForConnection(deps.native, connection);
  }
  const client = deps.composio?.client;
  const reach = client ? await personDocsReach(client, deps.db, orgId, connectionId) : null;
  if (!reach) {
    throw new NativeError(
      "connector.refused",
      "This document's Google Docs connection isn't here any more, or isn't one the panel can open.",
    );
  }
  return reach;
}

/** A link uses only the person's allowed accounts. Interactive selections bypass the shared polling read. */
export async function readByLink(
  deps: ViewDeps,
  orgId: string,
  documentId: string,
  connections: ConnectorConnection[],
  shared = false,
) {
  const read = (key: string, reach: DocsReach) =>
    shared ? openShared(`${orgId}:${key}`, documentId, reach) : reach.open(documentId);
  const composio = connections.filter(isComposioDocs);
  let failure: unknown;
  if (deps.composio && composio.length) {
    try {
      return await read(
        composio.map((c) => c.id).join("+"),
        docsReachOver(deps.composio.client, deps.db, orgId, composio),
      );
    } catch (error) {
      failure = error;
    }
  }
  for (const c of connections) {
    if (c.connector !== "google-workspace") continue;
    try {
      const reach = deps.native ? await nativeReachForConnection(deps.native, c) : await reachFor(deps, orgId, c.id);
      return await read(c.id, reach);
    } catch (error) {
      failure = error;
    }
  }
  throw failure ?? new ConflictError("No account available", "google_doc.no_account");
}

/** Google's refusal or an account that can't reach it, as the API's 409 with the connector's code. */
export async function asApi<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof NativeError) throw new ConflictError(error.message, error.code);
    throw error;
  }
}

/** Why an approved edit wrote nothing, when that is someone's writing in the document (`NativeError` codes). */
export const NOT_WRITTEN = new Set(["connector.excerpt_changed", "connector.document_moving"]);
