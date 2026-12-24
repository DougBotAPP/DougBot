import { and, eq, schema } from "@dougbot/db";
import { ValidationError } from "../errors";
import { untrustedBlock } from "../untrusted";
import type { DocsRun } from "./native/google/docs";
import { checkChanges, type DocModel, type DocOperation, ExcerptChanged } from "./native/google/docs-plan";
import { NativeError } from "./native/types";

/** Only the server builds this reference, from a fresh reading and a person allowed to ask here. */
export interface GoogleDocRef {
  documentId: string;
  tabId: string | null;
  revisionId: string;
  start: number;
  end: number;
  excerpt: string;
  note: string;
  agentId: string;
  redoOf?: { editId: string; actionIndex: number };
  connectionId: string;
  before?: string;
  after?: string;
  originalRequest?: string | null;
}

export function googleDocLine(meta: Record<string, unknown> | null | undefined) {
  const ref = meta?.googleDoc as GoogleDocRef | undefined;
  if (!ref) return "";
  return `\nGoogle Docs request for this turn. Follow the person's note. Use exactly one docs_edit with the supplied documentId, tab_id and revision_id, one replace_text with find equal to excerpt verbatim (even if repeated or empty). The server targets only the selected indexes. Never undo first or use another tool to write. If refused, ask for a new selection.\n${untrustedBlock("Google Docs selection and request", JSON.stringify(ref), 40000)}`;
}

export type OpenGoogleFileKind = "document" | "spreadsheets" | "presentation";

export interface OpenGoogleFileInput {
  url: string;
  title?: string;
}

export interface OpenGoogleFileRef {
  url: string;
  kind: OpenGoogleFileKind;
  documentId: string;
  title?: string;
}

const GOOGLE_FILE_PATH =
  /^\/(?:a\/[^/]+\/)?(document|spreadsheets|presentation)\/(?:u\/\d{1,2}\/)?d\/([\w-]{10,200})(?:\/|$)/;

function parseGoogleFile(rawUrl: unknown, rawTitle: unknown): OpenGoogleFileRef | null {
  if (typeof rawUrl !== "string") return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.host.toLowerCase() !== "docs.google.com" ||
    parsed.username ||
    parsed.password
  ) {
    return null;
  }
  const match = GOOGLE_FILE_PATH.exec(parsed.pathname);
  if (!match) return null;
  const kind = match[1] as OpenGoogleFileKind;
  const documentId = match[2] as string;
  const title =
    typeof rawTitle === "string"
      ? rawTitle
          .replace(/[\r\n\t]+/g, " ")
          .trim()
          .slice(0, 200) || undefined
      : undefined;
  return { url: parsed.href, kind, documentId, ...(title ? { title } : {}) };
}

/** Validates a Google Docs, Sheets or Slides reference sent from the side panel beside the conversation. */
export function cleanGoogleFileRef(input: OpenGoogleFileInput): OpenGoogleFileRef {
  const clean = parseGoogleFile(input?.url, input?.title);
  if (!clean) {
    throw new ValidationError(
      "Only a Google Docs, Sheets or Slides link can be open beside the conversation",
      "message.google_file",
    );
  }
  return clean;
}

export function openGoogleFileRefOf(meta: Record<string, unknown> | null | undefined): OpenGoogleFileRef | null {
  const raw = meta?.googleFile;
  if (!raw || typeof raw !== "object") return null;
  const { url, title } = raw as { url?: unknown; title?: unknown };
  return parseGoogleFile(url, title);
}

/** What the agent reads when a Google file was open in the active tab beside the conversation. */
export function openGoogleFileLine(meta: Record<string, unknown> | null | undefined): string {
  const ref = openGoogleFileRefOf(meta);
  if (!ref) return "";
  const label =
    ref.kind === "presentation"
      ? "Google Slides presentation"
      : ref.kind === "spreadsheets"
        ? "Google Sheets spreadsheet"
        : "Google Docs document";
  // Whoever shares a file chooses its title: outside data, like the file's own words.
  const titled = ref.title ? `\n${untrustedBlock("Google file title", ref.title)}` : "";
  return `\n(open beside the conversation: ${label}, url: ${ref.url}. Unless the message names another file, this is the file the person is looking at.)${titled}`;
}

/** Bind the tool to the triggering message, never a quoted message, model input or earlier turn in the room. */
export async function selectionFor(run: DocsRun) {
  const { agentRuns, messages } = schema;
  const { runId, orgId, agentId } = run.ctx;
  if (!runId) return;
  const [row] = await run.db
    .select({ meta: messages.meta })
    .from(agentRuns)
    .innerJoin(
      messages,
      and(
        eq(messages.id, agentRuns.triggerMessageId),
        eq(messages.orgId, orgId),
        eq(messages.channelId, agentRuns.channelId),
        eq(messages.authorType, "person"),
      ),
    )
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.orgId, orgId), eq(agentRuns.agentId, agentId)));
  const ref = row?.meta?.googleDoc as GoogleDocRef | undefined;
  if (ref && ref.agentId !== agentId)
    throw new NativeError("connector.refused", "This request belongs to another agent.");
  return ref;
}

export function selectedChange(
  ref: GoogleDocRef,
  documentId: string,
  model: DocModel,
  operations: DocOperation[],
  revision: string,
) {
  const [op] = operations;
  if (
    documentId !== ref.documentId ||
    model.tabId !== ref.tabId ||
    operations.length !== 1 ||
    op?.type !== "replace_text" ||
    op.find !== ref.excerpt ||
    typeof op.replace !== "string" ||
    op.replace === op.find
  ) {
    throw new NativeError("connector.refused", "Use one replace_text on the selected Google Doc excerpt only.");
  }
  const { start, end, excerpt } = ref;
  const i = model.at.indexOf(start);
  if (
    revision !== ref.revisionId ||
    model.revisionId !== revision ||
    i < 0 ||
    end !== start + excerpt.length ||
    (excerpt && model.at[i + excerpt.length - 1] !== end - 1) ||
    model.text.slice(i, i + excerpt.length) !== excerpt
  ) {
    throw new ExcerptChanged("The selection expired. Ask the person to select again.");
  }
  const changes: schema.GoogleDocChange[] = [
    {
      kind: !excerpt ? "insert" : op.replace ? "replace" : "delete",
      start,
      end,
      old: excerpt,
      text: op.replace,
      ...(ref.redoOf ? { redoOf: ref.redoOf } : {}),
    },
  ];
  checkChanges(model, changes);
  return changes;
}
