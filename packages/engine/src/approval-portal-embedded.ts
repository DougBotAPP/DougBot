import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ApprovalPortal,
  BlobStore,
  PortalArchivedItem,
  PortalCard,
  PortalCardInput,
  PortalItem,
  PortalJob,
  PortalLabel,
  PortalState,
} from "@dougbot/adapters";
import { ApprovalPortalError, orderedPortalLists, PORTAL_FILE_BYTES, takesNewVersion } from "@dougbot/adapters";
import type { Database, Executor, SQL } from "@dougbot/db";
import { and, asc, desc, eq, inArray, isNull, schema, sql } from "@dougbot/db";
import { ConflictError } from "./errors";
import { groupBy } from "./groups";
import { assertStorageRoom } from "./limits";
import { enqueue } from "./outbox";
import { notArchivedSql } from "./portal-archive";
import { archivePortalCard } from "./portal-attachments";
import { backupCardFiles } from "./portal-card-backup";
import { recordPostEvent } from "./portal-client-page";
import { portalNotifyPostKey } from "./portal-notices";
import { writePositions } from "./positions";

const {
  portalCards,
  portalClients,
  portalJobs,
  portalLabels,
  portalLists,
  portalPostArchive,
  portalPostFiles,
  portalPostNotes,
} = schema;

// Only these fields travel in both directions. Drizzle omits undefined values and writes explicit nulls.
function cardFields(card: Required<PortalCardInput>): Required<PortalCardInput>;
function cardFields(card: PortalCardInput): PortalCardInput;
function cardFields(card: PortalCardInput): PortalCardInput {
  return {
    title: card.title,
    type: card.type,
    state: card.state,
    caption: card.caption,
    date: card.date,
    editor: card.editor,
    owner: card.owner,
    note: card.note,
    files: card.files,
    produceOn: card.produceOn,
    list: card.list,
    order: card.order,
    description: card.description,
    labels: card.labels,
    members: card.members,
    checklist: card.checklist,
    item: card.item,
    task: card.task,
    done: card.done,
  };
}

const labelView = (row: typeof portalLabels.$inferSelect): PortalLabel => ({
  id: row.id,
  name: row.name,
  color: row.color as PortalLabel["color"],
});

/** A list as the contract says it, its own week with it (null: none set). */
const listView = (row: typeof portalLists.$inferSelect) => ({
  id: row.id,
  name: row.name,
  kind: row.kind,
  week: row.startsOn && row.endsOn ? { from: row.startsOn, to: row.endsOn } : null,
});
const { portalPosts, portalUploads } = schema;

/**
 * The approval portal kept in this server (docs/adr/doug-0031-embedded-approval-portal.md): the same contract as the
 * bridge (`ApprovalPortal`, ADR 9001), with every client, card, post and note in this database instead of another
 * service. An installation with no bridge of its own gets this one, so the Portal page, the agents' tools and the
 * clients' own links work out of the box.
 *
 * It speaks for the installation's portal workspace, as the bridge does (ADR 9001 §18): every row carries that
 * workspace's `org_id`, and a workspace that isn't the portal's has none of it.
 */

/** Where a post's files are kept in the platform's storage, beside the workspace's own keys. */
export const PORTAL_BLOB_PREFIX = (orgId: string) => `orgs/${orgId}/portal`;

/**
 * A send whose key another request took meanwhile: the transaction rolls everything it wrote back, and the row that
 * already exists answers (marked so it is never mistaken for anything else thrown inside the transaction).
 */
const SEND_TAKEN = Symbol("portal.send.taken");

/** The type of a file by its name: what a browser needs to play or draw it. */
export function portalContentType(name: string): string {
  const ext = name.toLowerCase().split(".").at(-1) ?? "";
  return (
    {
      mp4: "video/mp4",
      mov: "video/quicktime",
      webm: "video/webm",
      m4v: "video/mp4",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      png: "image/png",
      webp: "image/webp",
      gif: "image/gif",
      pdf: "application/pdf",
    }[ext] ?? "application/octet-stream"
  );
}

export const isVideoFile = (name: string, contentType?: string | null) =>
  (contentType ?? portalContentType(name)).startsWith("video/");

/**
 * The extension a file's kept key ends with: the name's own, when it is one the storage's key can hold
 * (`[a-z0-9]{1,8}`), and nothing otherwise. The name itself is never part of a key — it is a path a browser sent,
 * and a key is one segment of the bucket's own prefix.
 */
export function portalBlobExtension(name: string): string {
  const ext = /\.([a-z0-9]{1,8})$/i.exec(name.trim())?.[1]?.toLowerCase();
  return ext ? `.${ext}` : "";
}

/** What a sent post still lacks. Never shown to the client (ADR 9001). */
function missingOf(
  post: { type: string; caption: string; editor: string | null; scheduledFor: Date | null },
  cover: boolean,
) {
  const missing: ("cover" | "caption" | "editor" | "date")[] = [];
  if (post.type === "reel" && !cover) missing.push("cover");
  if (!post.caption.trim()) missing.push("caption");
  if (!post.editor) missing.push("editor");
  if (!post.scheduledFor) missing.push("date");
  return missing;
}

const iso = (at: Date | null | undefined) => at?.toISOString() ?? null;
const seconds = (at: Date) => Math.round(at.getTime());

export interface EmbeddedPortalDeps {
  db: Database;
  /** The workspace whose portal this is: every read and write is of its rows alone. */
  orgId: string;
  /** The installation's platform storage: a post's files and the clients' logos live there. */
  blobs: BlobStore;
  /** Where a client's page is (`<PUBLIC_URL>/p/<token>`) and what its links are derived from. */
  publicUrl: string;
  secret: string;
}

/**
 * A portal in this server's own database. Idempotent by key like the bridge: the same send key answers the same job.
 * `notify` is enqueued as the `portal.notify` job, so every way a post reaches a client tells them once.
 */
export function createEmbeddedApprovalPortal(deps: EmbeddedPortalDeps): ApprovalPortal {
  const { db, blobs, publicUrl, orgId } = deps;

  async function itemsOf(posts: (typeof portalPosts.$inferSelect)[]) {
    if (!posts.length) return [];
    const ids = posts.map((p) => p.id);
    const [files, notes] = await Promise.all([
      db
        .select({ postId: portalPostFiles.postId, version: portalPostFiles.version, role: portalPostFiles.role })
        .from(portalPostFiles)
        .where(and(eq(portalPostFiles.orgId, orgId), inArray(portalPostFiles.postId, ids))),
      // Drafts stay on the client's page until they send them (doug-0105 §4).
      db
        .select()
        .from(portalPostNotes)
        .where(
          and(eq(portalPostNotes.orgId, orgId), inArray(portalPostNotes.postId, ids), eq(portalPostNotes.draft, false)),
        )
        .orderBy(asc(portalPostNotes.at)),
    ]);
    const byPost = groupBy(files, (f) => f.postId);
    const replies = groupBy(notes, (n) => n.postId);
    return posts.map((p) => itemOf(p, byPost.get(p.id) ?? [], replies.get(p.id) ?? []));
  }

  /** One post as the contract reads it, with its files and the client's notes. */
  const itemOf = (
    post: typeof portalPosts.$inferSelect,
    files: Pick<typeof portalPostFiles.$inferSelect, "version" | "role">[],
    notes: (typeof portalPostNotes.$inferSelect)[],
  ): PortalItem => {
    const mine = files.filter((f) => f.version === post.version);
    const media = mine.filter((f) => f.role === "media");
    const last = notes.at(-1);
    return {
      client: post.client,
      id: post.id,
      title: post.title,
      type: post.type,
      status: post.status,
      scheduledFor: iso(post.scheduledFor),
      publishedAt: iso(post.publishedAt),
      createdAt: iso(post.createdAt),
      updatedAt: iso(post.updatedAt),
      editor: post.editor,
      caption: post.caption,
      files: media.length,
      video: post.video,
      version: post.version,
      missing: missingOf(
        post,
        mine.some((f) => f.role === "cover"),
      ),
      released: post.released,
      lastNote: last ? { at: iso(last.at), by: last.by, text: last.text } : null,
      clientNotes: notes.map((n) => ({
        id: n.id,
        version: n.version,
        atSeconds: n.atSeconds,
        page: n.page,
        x: n.x,
        y: n.y,
        text: n.text,
        files: n.files,
        by: n.by,
        at: iso(n.at),
        kind: n.kind,
        voice: Boolean(n.voice),
        attachments: n.attachments.map((a) => ({ id: a.id, name: a.name, contentType: a.contentType })),
        links: n.links,
      })),
      postUrl: post.postUrl,
      // The team reads a post on the workspace's own board, never through a client's link (that one is the client's).
      link: `${publicUrl.replace(/\/+$/, "")}/org/${post.orgId}/portal?client=${encodeURIComponent(post.client)}`,
    };
  };

  /** The client's lists that hold no work, by kind: its materials (ADR 9001 §20) and its finance (§21). */
  type CardRow = typeof portalCards.$inferSelect;
  const cardOf = (card: CardRow, kind?: (typeof portalLists.$inferSelect)["kind"] | null): PortalCard => ({
    id: card.id,
    client: card.client,
    ...cardFields(card),
    comments: card.comments,
    material: kind === "materials",
    finance: kind === "finance",
    createdAt: seconds(card.createdAt),
    updatedAt: seconds(card.updatedAt),
  });

  const listWhere = (id: string) => and(eq(portalLists.orgId, orgId), eq(portalLists.id, id));
  const cardView = async (card: CardRow, tx: Executor = db) => {
    if (!card.list) return cardOf(card);
    const [list] = await tx.select({ kind: portalLists.kind }).from(portalLists).where(listWhere(card.list));
    return cardOf(card, list?.kind);
  };

  const cardWhere = (id: string) => and(eq(portalCards.orgId, orgId), eq(portalCards.id, id));
  const readCard = async (tx: Executor, id: string) =>
    (await tx.select().from(portalCards).where(cardWhere(id)).for("update"))[0];
  const saveCard = async (tx: Executor, id: string, change: PortalCardInput | { comments: SQL }) => {
    const [saved] = await tx
      .update(portalCards)
      .set({ ...change, updatedAt: new Date() })
      .where(cardWhere(id))
      .returning();
    if (!saved) throw new ApprovalPortalError(404, "card not found");
    return saved;
  };
  const changeComments = async (id: string, comments: SQL) => cardView(await saveCard(db, id, { comments }));
  const listsFor = (client: string) =>
    db
      .select()
      .from(portalLists)
      .where(and(eq(portalLists.orgId, orgId), eq(portalLists.client, client)));
  const editList = async (
    id: string,
    change: Partial<Pick<typeof portalLists.$inferInsert, "name" | "kind" | "startsOn" | "endsOn" | "weekBackfilled">>,
  ) => {
    const [row] = await db.update(portalLists).set(change).where(listWhere(id)).returning();
    if (!row) throw new ApprovalPortalError(404, "list not found");
    return listView(row);
  };
  const editLook = async (client: string, change: { logo: string | null } | { color: string | null }) => {
    await db
      .update(portalClients)
      .set({ ...change, updatedAt: new Date() })
      .where(and(eq(portalClients.orgId, orgId), eq(portalClients.client, client)));
  };

  const jobOf = (job: typeof portalJobs.$inferSelect): PortalJob => ({
    id: job.id,
    state: job.state,
    client: job.client,
    item: job.item,
    title: job.title,
    missing: job.missing as PortalJob["missing"],
    link: job.item
      ? `${publicUrl.replace(/\/+$/, "")}/org/${job.orgId}/portal?client=${encodeURIComponent(job.client)}`
      : null,
    error: job.error,
  });

  /**
   * Reads a file into the platform's storage, answering the id a send takes. Every file a post carries counts against
   * the workspace's storage (`limits.ts`), as anything else written there does: a workspace past its limit is refused
   * with the same `storage.full`/`storage.daily_full` a Drive upload gets, before a byte is written.
   *
   * The key is the upload's own id and its extension (`portalBlobExtension`), never the name: a name is what a browser
   * sent, and a key is one segment under the workspace's prefix, so `../x.png` stays where it was put and the name the
   * client reads travels in the row alone.
   */
  const keep = async (orgId: string, name: string, bytes: Uint8Array, contentType: string) => {
    if (bytes.byteLength > PORTAL_FILE_BYTES) throw new ApprovalPortalError(413, "That file is too large to send");
    await assertStorageRoom(db, orgId, bytes.byteLength).catch((error: unknown) => {
      if (error instanceof ConflictError) throw new ApprovalPortalError(409, error.message);
      throw error;
    });
    const id = Bun.randomUUIDv7();
    const [row] = await db
      .insert(portalUploads)
      .values({
        orgId,
        name,
        contentType,
        size: bytes.byteLength,
        blobKey: `${PORTAL_BLOB_PREFIX(orgId)}/uploads/${id}${portalBlobExtension(name)}`,
      })
      .returning();
    if (!row) throw new ApprovalPortalError(500, "The file could not be kept");
    await blobs.put(row.blobKey, bytes, { contentType });
    return row;
  };

  /** The uploads a send names, in its order, or a refusal. */
  const uploadsOf = async (orgId: string, ids: string[], tx: Executor = db) => {
    const rows = ids.length
      ? await tx
          .select()
          .from(portalUploads)
          .where(and(eq(portalUploads.orgId, orgId), inArray(portalUploads.id, ids)))
      : [];
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.map((id) => {
      const row = byId.get(id);
      if (!row) throw new ApprovalPortalError(400, `The upload ${id} isn't here: send it again`);
      return row;
    });
  };

  const jobForKey = async (orgId: string, key: string | undefined, tx: Executor = db) =>
    key
      ? ((
          await tx
            .select()
            .from(portalJobs)
            .where(and(eq(portalJobs.orgId, orgId), eq(portalJobs.key, key)))
            .limit(1)
        )[0] ?? null)
      : null;

  /**
   * The job a send or a new version leaves for the client's notice, in the caller's own transaction: a post and its
   * notice are kept together, so a notice is never queued for a post the transaction rolled back, and never lost for
   * one it committed. A failure here fails the send: a post the client is never told of is a post they never see.
   */
  const notify = (tx: Executor, orgId: string, client: string, postId: string, version: number) =>
    enqueue(tx, {
      orgId,
      kind: "portal.notify",
      // The client is named in the payload: a retry that comes back at the end of the hour tells that client whatever
      // became of this post (`announcePortalPost`), so the notice is never lost with the post it first came with.
      payload: { postId, version, client },
      // The same post and version tell once (`portalNotifyPostKey`, portal-notices.ts); a new version is another key.
      dedupeKey: portalNotifyPostKey(postId, version),
    });

  /** The statuses a new version of the same piece replaces: still with the client, or sent back by them. */
  const REPLACEABLE = ["sent", "seen", "adjusted", "adjust_requested", "adjusting"] as const;

  /** Why a send leaves an existing post alone, in the team's language (shown in review threads and agent replies). */
  const LOCKED_WORDS: Record<string, string> = {
    approved: "já foi aprovada pelo cliente",
    scheduled: "já está agendada",
    published: "já foi publicada",
  };

  /**
   * Finds the active post at the portal for the same piece (`replaces` id first, else newest post for `card`),
   * excluding posts archived off the portal. Returns null when the piece has no active post yet.
   */
  const samePieceOf = async (
    tx: Executor,
    orgId: string,
    client: string,
    card: string | undefined,
    replaces: string | undefined,
  ) => {
    const pick = async (where: ReturnType<typeof eq>) =>
      (
        await tx
          .select()
          .from(portalPosts)
          .where(and(eq(portalPosts.orgId, orgId), eq(portalPosts.client, client), where, notArchivedSql))
          .orderBy(desc(portalPosts.updatedAt))
          .limit(1)
      )[0] ?? null;
    if (replaces && /^[0-9a-f-]{36}$/i.test(replaces)) {
      const named = await pick(eq(portalPosts.id, replaces));
      if (named) return named;
    }
    return card ? pick(eq(portalPosts.card, card)) : null;
  };

  /**
   * Sends a new version onto an existing active post for the same piece instead of creating a duplicate post.
   * Preserves the post's scheduled date and existing caption (unless the send provides a non-card caption or the post
   * had none). Refuses with a failed job (`item: null`) once client-approved, scheduled, or published.
   */
  const sendAsVersion = async (
    tx: Executor,
    orgId: string,
    post: typeof portalPosts.$inferSelect,
    input: Parameters<ApprovalPortal["send"]>[0],
    uploads: (typeof portalUploads.$inferSelect)[],
    cover: typeof portalUploads.$inferSelect | null | undefined,
    video: boolean,
  ) => {
    if (post.released || !(REPLACEABLE as readonly string[]).includes(post.status)) {
      const word = post.released
        ? LOCKED_WORDS.scheduled
        : (LOCKED_WORDS[post.status] ?? "não está mais com o cliente");
      const [refused] = await tx
        .insert(portalJobs)
        .values({
          orgId,
          state: "failed",
          client: input.client,
          // Never set `item` to the existing post: callers clean up a failed job's item (`cleanupFailedSend`).
          item: null,
          title: post.title,
          missing: [],
          error: `esta peça ${word} no portal (item ${post.id}) e não foi alterada. Para trocar, retire o item antigo no portal ("Retirar do portal") e envie de novo`,
          key: input.key ?? null,
        })
        .onConflictDoNothing()
        .returning();
      if (!refused) throw SEND_TAKEN;
      return refused;
    }
    const version = post.version + 1;
    const files = [
      ...uploads.map((u, position) => ({ u, position, role: "media" as const })),
      ...(cover ? [{ u: cover, position: 0, role: "cover" as const }] : []),
    ];
    for (const { u, position, role } of files) {
      await tx.insert(portalPostFiles).values({
        orgId,
        postId: post.id,
        version,
        position,
        role,
        name: u.name,
        contentType: u.contentType,
        size: u.size,
        blobKey: u.blobKey,
        storageConfigId: u.storageConfigId,
      });
    }
    // Keep the previous version's reel cover when the replacement send omits a new cover.
    let hasCover = Boolean(cover);
    if (!cover) {
      const [old] = await tx
        .select()
        .from(portalPostFiles)
        .where(
          and(
            eq(portalPostFiles.orgId, orgId),
            eq(portalPostFiles.postId, post.id),
            eq(portalPostFiles.version, post.version),
            eq(portalPostFiles.role, "cover"),
          ),
        )
        .limit(1);
      if (old) {
        await tx.insert(portalPostFiles).values({
          orgId,
          postId: post.id,
          version,
          position: 0,
          role: "cover",
          name: old.name,
          contentType: old.contentType,
          size: old.size,
          blobKey: old.blobKey,
          storageConfigId: old.storageConfigId,
        });
        hasCover = true;
      }
    }
    await tx.delete(portalUploads).where(and(eq(portalUploads.orgId, orgId), inArray(portalUploads.id, input.files)));
    if (cover) await tx.delete(portalUploads).where(eq(portalUploads.id, cover.id));
    let caption = post.caption;
    const given = input.caption?.trim() ?? "";
    if (given) {
      const [card] = input.card
        ? await tx
            .select({ caption: portalCards.caption })
            .from(portalCards)
            .where(and(eq(portalCards.orgId, orgId), eq(portalCards.id, input.card)))
        : [];
      if (!post.caption.trim() || given !== (card?.caption ?? "").trim()) caption = input.caption ?? post.caption;
    }
    const sentBack = post.status === "adjust_requested" || post.status === "adjusting" || post.status === "adjusted";
    const [turned] = await tx
      .update(portalPosts)
      .set({
        version,
        status: sentBack ? "adjusted" : "sent",
        type: input.type,
        video,
        caption,
        editor: input.editor ?? post.editor,
        card: post.card ?? input.card ?? null,
        seenAt: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(portalPosts.id, post.id),
          eq(portalPosts.version, post.version),
          eq(portalPosts.released, false),
          inArray(portalPosts.status, [...REPLACEABLE]),
        ),
      )
      .returning();
    if (!turned) throw new ApprovalPortalError(409, "This post changed while its new version went up, send it again");
    if (input.card) {
      await tx
        .update(portalCards)
        .set({ item: post.id, updatedAt: new Date() })
        .where(and(eq(portalCards.orgId, orgId), eq(portalCards.id, input.card)));
    }
    const [made] = await tx
      .insert(portalJobs)
      .values({
        orgId,
        state: "done",
        client: input.client,
        item: post.id,
        title: turned.title,
        missing: missingOf(turned, hasCover),
        key: input.key ?? null,
      })
      .onConflictDoNothing()
      .returning();
    if (!made) throw SEND_TAKEN;
    await recordPostEvent(tx, { orgId, postId: post.id, client: input.client, kind: "new_version", version });
    await notify(tx, orgId, input.client, post.id, version);
    return made;
  };

  return {
    state: async (): Promise<PortalState> => ({ stale: false, readAt: new Date().toISOString(), queued: 0 }),

    items: async () =>
      itemsOf(
        await db
          .select()
          .from(portalPosts)
          .where(and(eq(portalPosts.orgId, orgId), notArchivedSql))
          .orderBy(desc(portalPosts.updatedAt)),
      ),

    cards: async (client) => {
      const rows = await db
        .select({ card: portalCards, kind: portalLists.kind })
        .from(portalCards)
        .leftJoin(portalLists, and(eq(portalLists.id, portalCards.list), eq(portalLists.orgId, orgId)))
        .where(and(eq(portalCards.orgId, orgId), client ? eq(portalCards.client, client) : undefined))
        .orderBy(asc(portalCards.order), asc(portalCards.createdAt), asc(portalCards.id));
      return rows.map(({ card, kind }) => cardOf(card, kind));
    },

    spaceCardOrders: async (client, list) => {
      // Only after a tie or when no float lies between the neighbours. Keep the same tie-break as cards().
      await db.execute(sql`
        with locked as (
          select id, "order", created_at from ${portalCards} c
          where org_id=${orgId}::uuid and client=${client} and list is not distinct from ${list}::uuid
            and (list is null or exists (select 1 from ${portalLists} l
              where l.id=c.list and l.org_id=c.org_id and l.client=c.client and l.kind<>'finance'))
          order by id for update
        ), ranked as (
          select id, row_number() over (order by "order", created_at, id) * 1024 as place from locked
        )
        update ${portalCards} c set "order"=ranked.place from ranked where c.id=ranked.id`);
    },

    appendPlan: async (client, posts) => {
      if (!posts.length) return;
      const lists = [...new Set(posts.map((p) => p.list))];
      await db.transaction(async (tx) => {
        // Serialize plans sharing a list. A list can be removed or made private after name resolution.
        const locked = await tx
          .select({ kind: portalLists.kind })
          .from(portalLists)
          .where(and(eq(portalLists.orgId, orgId), eq(portalLists.client, client), inArray(portalLists.id, lists)))
          .orderBy(asc(portalLists.id))
          .for("update");
        if (locked.length !== lists.length || locked.some((l) => l.kind === "finance"))
          throw new ApprovalPortalError(404, "list not found");
        const [last] = await tx
          .select({ order: sql<number>`coalesce(max(${portalCards.order}), -1)` })
          .from(portalCards)
          .where(and(eq(portalCards.orgId, orgId), eq(portalCards.client, client), inArray(portalCards.list, lists)));
        let order = Number(last?.order) + 1;
        await tx.insert(portalCards).values(posts.map((p) => ({ ...cardFields(p), orgId, client, order: order++ })));
      });
    },

    createCard: async (client, input) => {
      // Where the person asked for it ("Adicionar cartão" sends the end of its week), else after the list's last card.
      const [last] =
        input.order === undefined
          ? await db
              .select({ order: sql<number | null>`max(${portalCards.order})` })
              .from(portalCards)
              .where(
                and(
                  eq(portalCards.orgId, orgId),
                  eq(portalCards.client, client),
                  input.list ? eq(portalCards.list, input.list) : isNull(portalCards.list),
                ),
              )
          : [];
      const order = input.order ?? (last?.order == null ? 0 : Number(last.order) + 1);
      const [card] = await db
        .insert(portalCards)
        .values({ ...cardFields(input), orgId, client, order })
        .returning();
      if (!card) throw new ApprovalPortalError(500, "The card could not be made");
      return cardView(card);
    },

    updateCard: async (id, input, by) => {
      const change = cardFields(input);
      const files = input.files;
      const saved =
        files === undefined
          ? await saveCard(db, id, change)
          : await db.transaction(async (tx) => {
              // Compare and back up the exact files being replaced, even under concurrent edits.
              const card = await readCard(tx, id);
              if (!card) throw new ApprovalPortalError(404, "card not found");
              const kept = new Set(files.map((f) => f.id));
              const removed = card.files.filter((f) => !kept.has(f.id));
              if (removed.length)
                await backupCardFiles(tx, orgId, { card, files: removed, reason: "file_removed", by });
              return saveCard(tx, id, change);
            });
      return cardView(saved);
    },

    deleteCard: async (id, by) => {
      await db.transaction(async (tx) => {
        const before = await readCard(tx, id);
        // A card's files are always saved to recoverable backup before the card row is deleted.
        if (before && before.files.length > 0) {
          await backupCardFiles(tx, orgId, {
            card: before,
            files: before.files,
            reason: "card_deleted",
            by,
          });
        }
        // A non-finance card's snapshot stays readable after it goes, so agents still open it and its files. Its own
        // savepoint: a snapshot that can't be saved never keeps the card from being deleted.
        if (before) {
          const view = await cardView(before, tx);
          if (!view.finance) {
            await tx.transaction((sp) => archivePortalCard(sp, orgId, view, by ?? null)).catch(() => {});
          }
        }
        await tx.delete(portalCards).where(cardWhere(id));
      });
    },

    // Evaluate against the locked row so concurrent requests cannot erase one another.
    comment: (id, text, by) =>
      changeComments(
        id,
        sql`${portalCards.comments} || ${JSON.stringify([{ id: Bun.randomUUIDv7(), by, text, at: Date.now() }])}::jsonb`,
      ),
    deleteComment: (id, commentId) =>
      changeComments(
        id,
        sql`coalesce((select jsonb_agg(c order by n)
      from jsonb_array_elements(${portalCards.comments}) with ordinality as entries(c,n)
      where c->>'id' is distinct from ${commentId}), '[]'::jsonb)`,
      ),

    lists: async (client) =>
      (await listsFor(client).orderBy(asc(portalLists.position), asc(portalLists.createdAt))).map(listView),

    createList: async (client, name, kind = "plan", week = null) => {
      const rows = await listsFor(client);
      const same = rows.find((l) => l.name.toLowerCase() === name.toLowerCase());
      if (same) return listView(same);
      const [row] = await db
        .insert(portalLists)
        .values({ orgId, client, name, kind, position: rows.length, startsOn: week?.from, endsOn: week?.to })
        .returning();
      if (!row) throw new ApprovalPortalError(500, "The list could not be made");
      return listView(row);
    },

    renameList: (id, name) => editList(id, { name }),
    setListWeek: (id, week) =>
      editList(id, { startsOn: week?.from ?? null, endsOn: week?.to ?? null, weekBackfilled: true }),
    setListKind: (id, kind) => editList(id, { kind }),

    orderLists: async (client, ids) => {
      const rows = await listsFor(client);
      const ordered = orderedPortalLists(rows, ids);
      await writePositions(db, portalLists, orgId, ids);
      return ordered.map(listView);
    },

    deleteList: async (id) => {
      await db
        .update(portalCards)
        .set({ list: null })
        .where(and(eq(portalCards.orgId, orgId), eq(portalCards.list, id)));
      await db.delete(portalLists).where(listWhere(id));
    },

    labels: async () => {
      const rows = await db
        .select()
        .from(portalLabels)
        .where(eq(portalLabels.orgId, orgId))
        .orderBy(asc(portalLabels.createdAt));
      return rows.map(labelView);
    },

    createLabel: async (name, color) => {
      const [row] = await db.insert(portalLabels).values({ orgId, name, color }).returning();
      if (!row) throw new ApprovalPortalError(500, "The label could not be made");
      return labelView(row);
    },

    updateLabel: async (id, change) => {
      const [row] = await db
        .update(portalLabels)
        .set({
          ...(change.name !== undefined ? { name: change.name } : {}),
          ...(change.color !== undefined ? { color: change.color } : {}),
        })
        .where(and(eq(portalLabels.orgId, orgId), eq(portalLabels.id, id)))
        .returning();
      if (!row) throw new ApprovalPortalError(404, "label not found");
      return labelView(row);
    },

    deleteLabel: async (id) => {
      await db.execute(sql`
        with removed as (delete from ${portalLabels} where org_id=${orgId} and id=${id})
        update ${portalCards} set labels=labels - ${id}::text
        where org_id=${orgId} and labels ? ${id}::text`);
    },

    clientLooks: async () => {
      const rows = await db
        .select({ client: portalClients.client, color: portalClients.color, logo: portalClients.logo })
        .from(portalClients)
        .where(eq(portalClients.orgId, orgId));
      const colors: Record<string, never> = {};
      const logos: Record<string, string> = {};
      for (const row of rows) {
        if (row.color) colors[row.client] = row.color as never;
        if (row.logo) logos[row.client] = row.logo;
      }
      return { colors, logos };
    },

    setClientColor: (client, color) => editLook(client, { color }),
    setClientLogo: (client, logo) => editLook(client, { logo }),
    upload: async (name, bytes) => (await keep(orgId, name, bytes, portalContentType(name))).id,

    uploadStream: async (name, stream, size) => {
      if (size > PORTAL_FILE_BYTES) {
        await stream.cancel().catch(() => undefined);
        throw new ApprovalPortalError(413, "That file is too large to send");
      }
      const contentType = portalContentType(name);
      if (!blobs.putFile) {
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        return (await keep(orgId, name, bytes, contentType)).id;
      }
      await assertStorageRoom(db, orgId, size).catch(async (error: unknown) => {
        await stream.cancel().catch(() => undefined);
        if (error instanceof ConflictError) throw new ApprovalPortalError(409, error.message);
        throw error;
      });
      const dir = await mkdtemp(join(tmpdir(), "portal-upload-"));
      try {
        const path = join(dir, "file");
        const sink = Bun.file(path).writer();
        const hash = createHash("sha256");
        let written = 0;
        const reader = stream.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            written += value.byteLength;
            if (written > PORTAL_FILE_BYTES) throw new ApprovalPortalError(413, "That file is too large to send");
            hash.update(value);
            sink.write(value);
          }
          await sink.end();
        } catch (error) {
          await reader.cancel().catch(() => undefined);
          await Promise.resolve(sink.end()).catch(() => undefined);
          throw error;
        }
        const id = Bun.randomUUIDv7();
        const blobKey = `${PORTAL_BLOB_PREFIX(orgId)}/uploads/${id}${portalBlobExtension(name)}`;
        await blobs.putFile(blobKey, path, { contentType, size: written, sha256: hash.digest("hex") });
        const [row] = await db
          .insert(portalUploads)
          .values({
            orgId,
            name,
            contentType,
            size: written,
            blobKey,
          })
          .returning();
        if (!row) throw new ApprovalPortalError(500, "The file could not be kept");
        return row.id;
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    },

    send: async (input) => {
      // One send per key, whatever arrives at the same moment: the job's `(org_id, key)` is unique, so a second
      // request's insert loses and answers the first one's row instead of sending a second post. Without a key the
      // insert always goes, as the contract says (a key is the caller's own way of making a send idempotent).
      const [job] = await db
        .transaction(async (tx) => {
          // One send at a time for this key, across every process on the database: a transaction-scoped advisory lock
          // taken before the read, so two requests at the same moment line up instead of both reading "no job" and
          // both inserting. The lock is the transaction's own: it goes when the transaction ends, whatever the answer.
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtext(${`${orgId}:${input.key ?? input.files.join("+")}`}))`,
          );
          const before = input.key ? await jobForKey(orgId, input.key, tx) : null;
          if (before) return [before];
          const uploads = await uploadsOf(orgId, input.files, tx);
          const cover = input.cover ? (await uploadsOf(orgId, [input.cover], tx))[0] : null;
          if (uploads.length === 0) {
            throw new ApprovalPortalError(400, "Nothing to send: at least one file is required");
          }
          if (input.type === "reel") {
            const first = uploads[0];
            const firstType = first ? first.contentType || portalContentType(first.name) : "";
            if (uploads.length !== 1 || firstType.startsWith("image/")) {
              throw new ApprovalPortalError(
                400,
                "A reel needs one video file; send its cover in the cover field, not as the reel file",
              );
            }
          }
          // Verify every uploaded blob actually exists and is non-empty before creating the post or consuming a card.
          const allUploads = cover ? [...uploads, cover] : uploads;
          for (const u of allUploads) {
            if (u.size <= 0) {
              throw new ApprovalPortalError(400, `The uploaded file "${u.name}" is empty`);
            }
            const present = blobs.getRange
              ? await blobs.getRange(u.blobKey, 0, 0).catch(() => null)
              : await blobs.get(u.blobKey).catch(() => null);
            if (!present) {
              throw new ApprovalPortalError(400, `The uploaded file "${u.name}" is missing from storage`);
            }
          }
          const video = input.type === "reel" || uploads.some((u) => isVideoFile(u.name, u.contentType));
          // Re-sending the same piece (matched by card or explicit post id) adds a new version in place instead of
          // creating a duplicate post. Serialize concurrent sends for the same card across processes.
          if (input.card) {
            await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`${orgId}:card:${input.card}`}))`);
          }
          const same = await samePieceOf(tx, orgId, input.client, input.card, input.replaces);
          if (same) return [await sendAsVersion(tx, orgId, same, input, uploads, cover, video)];
          // A post's title: the send's own, else the card's it finishes, else its first file's name.
          const title = input.title?.trim() || (await cardTitle(orgId, input.card, tx)) || uploads[0]?.name || "";
          const [post] = await tx
            .insert(portalPosts)
            .values({
              orgId,
              client: input.client,
              title,
              type: input.type,
              status: "sent",
              caption: input.caption ?? "",
              editor: input.editor ?? null,
              video,
              version: 1,
              card: input.card ?? null,
            })
            .returning();
          if (!post) throw new ApprovalPortalError(500, "The post could not be sent");
          const files = [
            ...uploads.map((u, position) => ({ u, position, role: "media" as const })),
            ...(cover ? [{ u: cover, position: 0, role: "cover" as const }] : []),
          ];
          for (const { u, position, role } of files) {
            await tx.insert(portalPostFiles).values({
              orgId,
              postId: post.id,
              version: 1,
              position,
              role,
              name: u.name,
              contentType: u.contentType,
              size: u.size,
              blobKey: u.blobKey,
              storageConfigId: u.storageConfigId,
            });
          }
          // Confirm every expected post file is stored before touching or consuming any card.
          const verifiedFiles = await tx
            .select({ role: portalPostFiles.role, size: portalPostFiles.size, blobKey: portalPostFiles.blobKey })
            .from(portalPostFiles)
            .where(
              and(
                eq(portalPostFiles.orgId, orgId),
                eq(portalPostFiles.postId, post.id),
                eq(portalPostFiles.version, 1),
              ),
            );
          const verifiedMedia = verifiedFiles.filter((f) => f.role === "media" && f.size > 0 && Boolean(f.blobKey));
          const verifiedCover = verifiedFiles.filter((f) => f.role === "cover" && f.size > 0 && Boolean(f.blobKey));
          if (verifiedMedia.length !== uploads.length || (cover && verifiedCover.length !== 1)) {
            throw new ApprovalPortalError(500, "Post files could not be verified at the portal");
          }
          await tx
            .delete(portalUploads)
            .where(and(eq(portalUploads.orgId, orgId), inArray(portalUploads.id, input.files)));
          if (cover) await tx.delete(portalUploads).where(eq(portalUploads.id, cover.id));
          // A card that is sent stays in its list, tied to the post it became only after all post files are verified.
          if (input.card) {
            const [existingCard] = await tx
              .select()
              .from(portalCards)
              .where(and(eq(portalCards.orgId, orgId), eq(portalCards.id, input.card)));
            if (existingCard && existingCard.files.length > 0) {
              await backupCardFiles(tx, orgId, {
                card: existingCard,
                files: existingCard.files,
                reason: "card_sent",
                by: input.by,
              });
            }
            await tx
              .update(portalCards)
              .set({ item: post.id, updatedAt: new Date() })
              .where(and(eq(portalCards.orgId, orgId), eq(portalCards.id, input.card)));
          }
          const [made] = await tx
            .insert(portalJobs)
            .values({
              orgId,
              state: "done",
              client: input.client,
              item: post.id,
              title,
              missing: missingOf(post, !!cover),
              key: input.key ?? null,
            })
            // The same key again, from another process (this one's lock is the database's, so it lines the two up: what
            // is left is a send whose row landed after this transaction's read). The insert adds nothing, and the
            // transaction is rolled back: the post, its files and the card it would have tied are undone with it.
            .onConflictDoNothing()
            .returning();
          if (!made) throw SEND_TAKEN;
          // The client's notice goes in this same transaction: a send either keeps the post, its files and the job that
          // tells the client, or none of them.
          await recordPostEvent(tx, { orgId, postId: post.id, client: input.client, kind: "sent", version: 1 });
          await notify(tx, orgId, input.client, post.id, 1);
          return [made];
        })
        .catch(async (error: unknown) => {
          // The other request's row is the answer, and the transaction it was found in is rolled back.
          if (error !== SEND_TAKEN) throw error;
          const first = input.key ? await jobForKey(orgId, input.key) : null;
          if (!first) throw new ApprovalPortalError(500, "The send could not be kept");
          return [first];
        });
      if (!job) throw new ApprovalPortalError(500, "The send could not be kept");
      return jobOf(job);
    },

    job: async (id) => {
      const [job] = await db
        .select()
        .from(portalJobs)
        .where(and(eq(portalJobs.orgId, orgId), eq(portalJobs.id, id)));
      return job ? jobOf(job) : null;
    },

    newVersion: async (client, item, input) => {
      // Idempotent by key, and one version per post waiting on the client: the post's row is turned in the same
      // statement that reads its version, so a second send at the same moment (a retried request) finds the post
      // already `adjusted` and is refused, as the contract's own second send would be.
      const [job] = await db.transaction(async (tx) => {
        const before = input.key ? await jobForKey(orgId, input.key, tx) : null;
        if (before) return [before];
        const [post] = await tx
          .select()
          .from(portalPosts)
          .where(and(eq(portalPosts.orgId, orgId), eq(portalPosts.client, client), eq(portalPosts.id, item)));
        if (!post) throw new ApprovalPortalError(404, "item not found");
        if (!takesNewVersion(post.status, input.replace)) {
          throw new ApprovalPortalError(409, "a new version only goes up on a post the client asked a change on");
        }
        const uploads = await uploadsOf(orgId, input.files, tx);
        const version = post.version + 1;
        for (const [position, u] of uploads.entries()) {
          await tx.insert(portalPostFiles).values({
            orgId,
            postId: post.id,
            version,
            position,
            role: "media",
            name: u.name,
            contentType: u.contentType,
            size: u.size,
            blobKey: u.blobKey,
            storageConfigId: u.storageConfigId,
          });
        }
        await tx
          .delete(portalUploads)
          .where(and(eq(portalUploads.orgId, orgId), inArray(portalUploads.id, input.files)));
        const [turned] = await tx
          .update(portalPosts)
          .set({
            version,
            status: "adjusted",
            video: uploads.some((u) => isVideoFile(u.name, u.contentType)) || post.video,
            updatedAt: new Date(),
          })
          // The version read above too: two replacements at once must not both go up.
          .where(
            and(
              eq(portalPosts.id, post.id),
              eq(portalPosts.status, post.status),
              eq(portalPosts.version, post.version),
            ),
          )
          .returning({ id: portalPosts.id });
        if (!turned)
          throw new ApprovalPortalError(409, "a new version only goes up on a post the client asked a change on");
        const [made] = await tx
          .insert(portalJobs)
          .values({
            orgId,
            state: "done",
            client,
            item: post.id,
            title: post.title,
            missing: [],
            key: input.key ?? null,
          })
          .onConflictDoNothing()
          .returning();
        if (!made) return [];
        // The notice names the version this transaction turned, and goes with it: a version and the note that tells
        // the client are kept together or not at all.
        // The team's note says what changed: the client reads it in the post's versions and history (doug-0105).
        await recordPostEvent(tx, {
          orgId,
          postId: post.id,
          client,
          kind: "new_version",
          version,
          text: input.note?.trim() || null,
        });
        await notify(tx, orgId, client, post.id, version);
        return [made];
      });
      if (!job) {
        const first = input.key ? await jobForKey(orgId, input.key) : null;
        if (!first) throw new ApprovalPortalError(500, "The version could not be kept");
        return jobOf(first);
      }
      return jobOf(job);
    },

    editItem: async (client, item, edit) => {
      const [post] = await db
        .select()
        .from(portalPosts)
        .where(and(eq(portalPosts.orgId, orgId), eq(portalPosts.client, client), eq(portalPosts.id, item)));
      if (!post) throw new ApprovalPortalError(404, "item not found");
      // The team approving for the client is in the post's history too (doug-0105).
      if (edit.status === "approved" && post.status !== "approved") {
        await recordPostEvent(db, { orgId, postId: post.id, client, kind: "approved", version: post.version });
      }
      await db
        .update(portalPosts)
        .set({
          ...(edit.title !== undefined ? { title: edit.title } : {}),
          ...(edit.caption !== undefined ? { caption: edit.caption } : {}),
          ...(edit.scheduledFor !== undefined ? { scheduledFor: null } : {}),
          ...(edit.status !== undefined ? { status: edit.status } : {}),
          ...(edit.editor !== undefined ? { editor: edit.editor } : {}),
          updatedAt: new Date(),
        })
        .where(eq(portalPosts.id, post.id));
    },

    setCover: async (client, item, file) => {
      await db.transaction(async (tx) => {
        const [post] = await tx
          .select()
          .from(portalPosts)
          .where(and(eq(portalPosts.orgId, orgId), eq(portalPosts.client, client), eq(portalPosts.id, item)));
        if (!post) throw new ApprovalPortalError(404, "item not found");
        if (post.type !== "reel") throw new ApprovalPortalError(409, "only a reel has a cover");
        const [cover] = await uploadsOf(orgId, [file], tx);
        if (!cover) throw new ApprovalPortalError(404, "file not found");
        // A cover is the post's, whatever its version: the new one takes the place of every earlier one.
        await tx
          .delete(portalPostFiles)
          .where(
            and(
              eq(portalPostFiles.orgId, orgId),
              eq(portalPostFiles.postId, post.id),
              eq(portalPostFiles.role, "cover"),
            ),
          );
        await tx.insert(portalPostFiles).values({
          orgId,
          postId: post.id,
          version: post.version,
          position: 0,
          role: "cover",
          name: cover.name,
          contentType: cover.contentType,
          size: cover.size,
          blobKey: cover.blobKey,
          storageConfigId: cover.storageConfigId,
        });
        await tx.delete(portalUploads).where(and(eq(portalUploads.orgId, orgId), eq(portalUploads.id, file)));
        await tx.update(portalPosts).set({ updatedAt: new Date() }).where(eq(portalPosts.id, post.id));
      });
    },

    deleteItem: async (client, item, by) => {
      const [post] = await db
        .select()
        .from(portalPosts)
        .where(and(eq(portalPosts.orgId, orgId), eq(portalPosts.client, client), eq(portalPosts.id, item)));
      if (!post) throw new ApprovalPortalError(404, "item not found");
      if (post.released || post.status === "scheduled" || post.status === "published") {
        throw new ApprovalPortalError(409, "a post already released to the publishing service can't be deleted");
      }
      const files = await db
        .select({ id: portalPostFiles.id, name: portalPostFiles.name, blobKey: portalPostFiles.blobKey })
        .from(portalPostFiles)
        .where(and(eq(portalPostFiles.orgId, orgId), eq(portalPostFiles.postId, post.id)));
      // Keep every post/card file in recoverable backup instead of deleting its blob.
      await db.transaction(async (tx) => {
        const linked = await tx
          .select()
          .from(portalCards)
          .where(and(eq(portalCards.orgId, orgId), eq(portalCards.item, post.id)));
        for (const card of linked) {
          if (card.files.length > 0) {
            await backupCardFiles(tx, orgId, { card, files: card.files, reason: "item_deleted", by });
          }
        }
        if (files.length > 0) {
          const targetCard = linked[0] ?? {
            id: post.card ?? post.id,
            client: post.client,
            title: post.title,
            type: post.type,
            caption: post.caption,
            item: post.id,
          };
          await backupCardFiles(tx, orgId, {
            card: targetCard,
            files: files.map((f) => ({ id: f.id, name: f.name, blobKey: f.blobKey })),
            reason: "item_deleted",
            by,
          });
        }
        await tx
          .update(portalCards)
          .set({ item: null, updatedAt: new Date() })
          .where(and(eq(portalCards.orgId, orgId), eq(portalCards.item, post.id)));
        await tx.delete(portalPosts).where(eq(portalPosts.id, post.id));
      });
    },

    scheduleItem: async (client, item, when) => {
      const [post] = await db
        .select()
        .from(portalPosts)
        .where(and(eq(portalPosts.orgId, orgId), eq(portalPosts.client, client), eq(portalPosts.id, item)));
      if (!post) throw new ApprovalPortalError(404, "item not found");
      if (post.status !== "approved") throw new ApprovalPortalError(409, "only an approved post is scheduled");
      if (post.released) throw new ApprovalPortalError(409, "this post was already released");
      // This server has no publishing service: a released post is `scheduled` at once, for the team to publish and
      // say so with `markPublished` (docs/adr/doug-0031-embedded-approval-portal.md).
      await db
        .update(portalPosts)
        .set({ released: true, scheduledFor: new Date(when), status: "scheduled", updatedAt: new Date() })
        .where(eq(portalPosts.id, post.id));
      await recordPostEvent(db, { orgId, postId: post.id, client, kind: "scheduled", version: post.version });
    },

    archiveItem: async (client, item, by, reason) => {
      if (!/^[0-9a-f-]{36}$/i.test(item)) throw new ApprovalPortalError(404, "item not found");
      const [post] = await db
        .select()
        .from(portalPosts)
        .where(and(eq(portalPosts.orgId, orgId), eq(portalPosts.client, client), eq(portalPosts.id, item)));
      if (!post) throw new ApprovalPortalError(404, "item not found");
      if (post.released || post.status === "scheduled" || post.status === "published") {
        throw new ApprovalPortalError(409, "a post already released for publication can't be taken off the portal");
      }
      await db
        .insert(portalPostArchive)
        .values({
          postId: post.id,
          orgId,
          client,
          archivedBy: by ?? null,
          reason: reason?.slice(0, 300) ?? null,
        })
        .onConflictDoNothing({ target: portalPostArchive.postId });
    },

    restoreItem: async (client, item) => {
      if (!/^[0-9a-f-]{36}$/i.test(item)) throw new ApprovalPortalError(404, "item not found");
      const gone = await db
        .delete(portalPostArchive)
        .where(
          and(
            eq(portalPostArchive.postId, item),
            eq(portalPostArchive.orgId, orgId),
            eq(portalPostArchive.client, client),
          ),
        )
        .returning({ postId: portalPostArchive.postId });
      if (gone.length === 0) throw new ApprovalPortalError(404, "this post isn't taken off the portal");
    },

    archivedItems: async (client): Promise<PortalArchivedItem[]> => {
      const rows = await db
        .select({ post: portalPosts, by: portalPostArchive.archivedBy, at: portalPostArchive.archivedAt })
        .from(portalPostArchive)
        .innerJoin(portalPosts, and(eq(portalPosts.id, portalPostArchive.postId), eq(portalPosts.orgId, orgId)))
        .where(and(eq(portalPostArchive.orgId, orgId), client ? eq(portalPostArchive.client, client) : undefined))
        .orderBy(desc(portalPostArchive.archivedAt));
      const items = await itemsOf(rows.map((r) => r.post));
      return items.map((item, i) => ({ ...item, archivedAt: iso(rows[i]?.at), archivedBy: rows[i]?.by ?? null }));
    },

    markPublished: async (client, item, input) => {
      const [post] = await db
        .select()
        .from(portalPosts)
        .where(and(eq(portalPosts.orgId, orgId), eq(portalPosts.client, client), eq(portalPosts.id, item)));
      if (!post) throw new ApprovalPortalError(404, "item not found");
      if (post.status !== "scheduled") throw new ApprovalPortalError(409, "only a scheduled post is marked posted");
      const at = input.at ? new Date(input.at) : new Date();
      if (Number.isNaN(at.getTime())) throw new ApprovalPortalError(400, "that isn't a date");
      await db
        .update(portalPosts)
        .set({
          status: "published",
          publishedAt: at,
          ...(input.postUrl !== undefined && input.postUrl !== null ? { postUrl: input.postUrl } : {}),
          updatedAt: new Date(),
        })
        .where(eq(portalPosts.id, post.id));
      await recordPostEvent(db, { orgId, postId: post.id, client, kind: "published", version: post.version });
    },
  };

  async function cardTitle(orgId: string, cardId: string | undefined, tx: Executor = db) {
    if (!cardId) return null;
    const [card] = await tx
      .select({ title: portalCards.title })
      .from(portalCards)
      .where(and(eq(portalCards.orgId, orgId), eq(portalCards.id, cardId)));
    return card?.title ?? null;
  }
}
