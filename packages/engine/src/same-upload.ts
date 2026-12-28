import { and, type Database, desc, eq, gt, isNull, or, schema, sql } from "@dougbot/db";
import { UUID } from "./authority";
import { requireChannelAccess } from "./channels";
import { ValidationError } from "./errors";

const { artifacts, artifactVersions } = schema;

/**
 * The file a conversation already holds with the same bytes as one about to be uploaded there (the apps'
 * `lib/same-upload.ts`): matched by the SHA-256 and size every stored version keeps, whatever its name, so a renamed
 * copy attaches the file that is there instead of a second upload. Only for someone who reads the conversation
 * (`requireChannelAccess`), and only files that live in it: who sees the reused file is who already saw it, and the
 * message that attaches it goes to that same conversation. A file in the trash or a draft past its time is no match.
 */
export interface SameUploadMatch {
  id: string;
  version: number;
  title: string;
}

const SHA256 = /^[0-9a-f]{64}$/;

export async function sameFileInConversation(
  db: Database,
  userId: string,
  orgId: string,
  input: { channelId: string; sha256: string; size: number },
): Promise<SameUploadMatch | null> {
  const sha256 = input.sha256.toLowerCase();
  if (!SHA256.test(sha256)) throw new ValidationError("sha256 must be 64 hex characters");
  if (!Number.isSafeInteger(input.size) || input.size <= 0) throw new ValidationError("size is not valid");
  if (!UUID.test(input.channelId) || !UUID.test(orgId)) {
    await requireChannelAccess(db, userId, orgId, input.channelId);
    return null;
  }
  const [, [row]] = await Promise.all([
    requireChannelAccess(db, userId, orgId, input.channelId),
    db
      .select({ id: artifacts.id, title: artifacts.title, version: artifactVersions.version })
      .from(artifactVersions)
      .innerJoin(artifacts, eq(artifacts.id, artifactVersions.artifactId))
      .where(
        and(
          eq(artifactVersions.orgId, orgId),
          eq(artifactVersions.sha256, sha256),
          eq(artifactVersions.size, input.size),
          eq(artifacts.orgId, orgId),
          eq(artifacts.channelId, input.channelId),
          eq(artifacts.kind, "file"),
          isNull(artifacts.deletedAt),
          or(isNull(artifacts.expiresAt), gt(artifacts.expiresAt, sql`now()`)),
        ),
      )
      // The latest copy first: what the conversation shows nearest the new message.
      .orderBy(desc(artifactVersions.createdAt), desc(artifactVersions.version))
      .limit(1),
  ]);
  return row ?? null;
}
