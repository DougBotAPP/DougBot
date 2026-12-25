import {
  type ComposioAccount,
  ComposioActionError,
  type ComposioClient,
  createFakeComposioClient,
} from "@dougbot/adapters";
import { schema } from "@dougbot/db";
import { CONNECTOR_ALL, composioToolkitUrl, grantScopes } from "../src";
import type { RawDocument } from "../src/connectors/native/google/docs-plan";
import type { Fixture } from "./fixtures";
import { applyBatch, fakeDoc } from "./google-docs-fixtures";

export const DOC_ID = "1DocAbcdefghij";
export const LINK = `https://docs.google.com/document/d/${DOC_ID}/edit?tab=t.0`;

export interface Batch {
  requests: Record<string, unknown>[];
  writeControl?: { requiredRevisionId?: string };
}

/** One call of a Composio action, with the connected account it went as. */
export interface Call {
  slug: string;
  account: string;
  args: Record<string, unknown>;
  version?: string;
}

/** How Composio says an action failed because Google refused it (`successful: false`, Google's error inside). */
export const refusedBy = (slug: string, status: number, message: string, reason: string) =>
  new ComposioActionError(
    `Composio ${slug} failed: ${status} Client Error: {"error": {"code": ${status}, "message": "${message}", "status": "${reason}"}}`,
    false,
  );

/**
 * Composio's Docs actions as far as these tools reach them: one document, opened only by the connected accounts in
 * `owners`, that changes only through `GOOGLEDOCS_UPDATE_DOCUMENT_BATCH` at its current revision.
 */
export function composioDocsMock(paragraphs: string[], owners: string[]) {
  const state = {
    doc: fakeDoc(paragraphs, "rev-1", { documentId: DOC_ID }) as RawDocument,
    revision: 1,
    owners: new Set(owners),
    /** Every action run, with the connected account it went as. */
    calls: [] as Call[],
    /** Each batch Google applied. */
    updates: [] as Batch[],
    /** Pictures uploaded to Composio, and the documents it left with one in them. */
    uploads: [] as { filename: string; bytes: number }[],
    helpers: [] as string[],
    /** Whether a batch's answer says what each request made. */
    replies: true,
  };
  const executeTool = async (
    slug: string,
    account: ComposioAccount,
    args: Record<string, unknown>,
    version?: string,
  ): Promise<unknown> => {
    state.calls.push({ slug, account: account.connectedAccountId, args, ...(version ? { version } : {}) });
    if (slug === "GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN") {
      state.helpers.push(String(args.title));
      const uri = `https://temp.example.com/${state.helpers.length}.png?X-Amz-Expires=3600`;
      return { documentId: `helper-${state.helpers.length}`, request_data: [{ insertInlineImage: { uri } }] };
    }
    const id = String(args.id ?? args.document_id ?? "");
    if (id !== DOC_ID || !state.owners.has(account.connectedAccountId)) {
      throw refusedBy(slug, 404, "Requested entity was not found.", "NOT_FOUND");
    }
    if (slug === "GOOGLEDOCS_GET_DOCUMENT_BY_ID") {
      // Composio adds its own links next to the document.
      return { ...state.doc, document_url: `https://docs.google.com/document/d/${DOC_ID}/edit` };
    }
    if (slug !== "GOOGLEDOCS_UPDATE_DOCUMENT_BATCH") throw new Error(`unexpected action ${slug}`);
    const body: Batch = {
      requests: args.requests as Record<string, unknown>[],
      writeControl: args.write_control as Batch["writeControl"],
    };
    if (body.writeControl?.requiredRevisionId !== state.doc.revisionId) {
      throw refusedBy(
        slug,
        400,
        `The required revision ID ${body.writeControl?.requiredRevisionId} does not match the latest revision.`,
        "INVALID_ARGUMENT",
      );
    }
    state.updates.push(body);
    const { paragraphs: left, pictures, replies } = applyBatch(state.doc, body.requests);
    state.revision += 1;
    state.doc = fakeDoc(left, `rev-${state.revision}`, { documentId: DOC_ID }, pictures);
    return {
      documentId: DOC_ID,
      ...(state.replies ? { replies } : {}),
      writeControl: { requiredRevisionId: state.doc.revisionId },
    };
  };
  const uploadFile: ComposioClient["uploadFile"] = async (input, bytes) => {
    state.uploads.push({ filename: input.filename, bytes: bytes.byteLength });
    return `key-${state.uploads.length}`;
  };
  const client: ComposioClient = { ...createFakeComposioClient().client, executeTool, uploadFile };
  return { client, state };
}

/** A Google Docs connection made through Composio (one click), for the team, given to the agent whole. */
export async function connectDocs(fx: Fixture, account: string, email: string, prefix: string) {
  const id = crypto.randomUUID();
  const [row] = await fx.db
    .insert(schema.connectorConnections)
    .values({
      id,
      orgId: fx.org.id,
      connector: `custom:${id}`,
      label: `Google Docs (${email})`,
      serverUrl: composioToolkitUrl("googledocs"),
      authType: "oauth",
      toolPrefix: prefix,
      accountLabel: email,
      composioAccountId: account,
    })
    .returning();
  if (!row) throw new Error("no connection");
  await grantScopes(fx.db, fx.org.id, fx.agent.id, [{ connectionId: row.id, scope: CONNECTOR_ALL }]);
  return row;
}

/** A PNG's signature and header: all its type and size are read from. */
export function png(width: number, height: number, length = 64) {
  const bytes = new Uint8Array(length);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}
