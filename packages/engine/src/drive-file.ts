import { and, eq, isNull, schema } from "@dougbot/db";
import { type ArtifactDeps, type ArtifactKind, artifactFileAs } from "./artifacts";
import { caches } from "./cache";
import { ValidationError } from "./errors";
import { replyThreadOf } from "./runs";
import type { ToolContext } from "./tools/types";

const NO_PDF_KINDS = new Set<string>(["file", "diff", "block", "poll", "choices", "canvas"]);

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** A name on one line, without what a path, a header or an approval card splits on. */
const plainName = (name: string) => {
  const clean = name
    .replace(/\p{Cc}/gu, " ")
    .replace(/["|\\/]/g, "-")
    .trim();
  return [...clean].slice(0, 200).join("") || "file";
};

/** Said of every input that takes a file. */
export const DRIVE_FILE_INPUT =
  "A Drive file's artifact id (a file people sent in the conversation has one; a file on your computer: upload_file first).";

/**
 * A Drive file to send out through a connected service (an email's attachment, an upload), read as the agent: refused
 * when it may not read it. A written document or a table goes as its PDF, the way people open one; any other file as
 * it is.
 */
export async function driveFileFor(deps: ArtifactDeps, ctx: ToolContext, id: string) {
  if (!UUID.test(id)) {
    throw new Error(
      `"${id.slice(0, 80)}" is not a Drive file's artifact id. A file on your computer goes to the Drive first (upload_file): use the id it gives.`,
    );
  }
  const artifacts = { ...deps, db: ctx.db };
  const actor = {
    type: "agent" as const,
    agentId: ctx.agentId,
    channelId: ctx.channelId,
    threadId: replyThreadOf(ctx),
    runId: ctx.runId,
  };
  const read = (format?: "pdf") => artifactFileAs(artifacts, actor, ctx.orgId, id, format ? { format } : {});
  // Peek the artifact kind through `caches.artifacts` (shared with `artifactFileAs`) so tables export straight to PDF
  // and non-PDF JSON/markdown kinds skip a doomed second DB auth + S3 download.
  const cached = (await caches.artifacts.getOrLoad(`${ctx.orgId}:${id}`, async () => {
    const [row] = await ctx.db
      .select()
      .from(schema.artifacts)
      .where(
        and(eq(schema.artifacts.id, id), eq(schema.artifacts.orgId, ctx.orgId), isNull(schema.artifacts.deletedAt)),
      );
    return row ?? null;
  })) as { kind: ArtifactKind } | null;
  let file: Awaited<ReturnType<typeof read>>;
  if (cached?.kind === "table") {
    file = await read("pdf").catch((error: unknown) => {
      if (error instanceof ValidationError) return read();
      throw error;
    });
  } else {
    const first = await read();
    file =
      !NO_PDF_KINDS.has(cached?.kind ?? "") && /^(text\/markdown|application\/json)/.test(first.contentType)
        ? await read("pdf").catch(() => first)
        : first;
  }
  return {
    filename: plainName(file.filename),
    contentType: file.contentType.split(";")[0]?.trim() || "application/octet-stream",
    data: file.body,
  };
}
