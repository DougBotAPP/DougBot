import { afterEach, describe, expect, test } from "bun:test";
import type { ApprovalPortal, PortalJob } from "@dougbot/adapters";
import { and, desc, eq, schema } from "@dougbot/db";
import {
  afterApproveOf,
  createFileArtifact,
  DESIGN_DELIVER_JOB,
  decideVideoReview,
  deliverDesign,
  getVideoReview,
  sendDesignForReview,
  setAfterApprove,
  type VideoReviewDeps,
} from "../src";
import { type Fixture, setup } from "./fixtures";

/** After "Aprovar" on a design piece (docs/adr/doug-0010-design-review.md §8): the portal, by code, per client. */

let f: Fixture;
afterEach(async () => {
  await f?.close();
  f = undefined as unknown as Fixture;
});

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]);

/** A portal that answers at once and writes down what it was asked. */
function fakePortal(
  card: {
    id: string;
    date: string | null;
    caption?: string;
    type?: "reel" | "carousel" | "image" | "story";
    files?: { id: string; name: string }[];
    item?: string | null;
  } | null,
) {
  const calls: string[] = [];
  const captions: (string | undefined)[] = [];
  const sends: { type: string; files: string[]; cover?: string; caption?: string; card?: string }[] = [];
  const job: PortalJob = {
    id: "job-1",
    state: "done",
    client: "cafe-aurora",
    item: "item-9",
    title: "Post",
    missing: [],
    link: "https://portal.example/p/item-9",
    error: null,
  };
  const portal = {
    upload: async (name: string) => {
      calls.push(`upload ${name}`);
      return `file-${name}`;
    },
    send: async (input: {
      client: string;
      type: string;
      files: string[];
      cover?: string;
      card?: string;
      key?: string;
      caption?: string;
    }) => {
      captions.push(input.caption);
      sends.push({
        type: input.type,
        files: input.files,
        cover: input.cover,
        caption: input.caption,
        card: input.card,
      });
      calls.push(`send ${input.client} ${input.type} ${input.files.length} card=${input.card ?? "-"} key=${input.key}`);
      return job;
    },
    job: async () => job,
    editItem: async (_c: string, item: string, edit: { status?: string }) => {
      calls.push(`edit ${item} ${edit.status}`);
    },
    scheduleItem: async (_c: string, item: string, when: string) => {
      calls.push(`schedule ${item} ${when}`);
    },
    cards: async () => (card ? [{ files: [], item: null, type: "image", ...card, client: "cafe-aurora" }] : []),
    updateCard: async (id: string, patch: { files?: { id: string; name: string }[]; item?: string | null }) => {
      if (card && card.id === id) {
        if (patch.files !== undefined) card.files = patch.files;
        if (patch.item !== undefined) card.item = patch.item;
      }
      return card ? { files: [], item: null, type: "image", ...card, client: "cafe-aurora" } : null;
    },
  } as unknown as ApprovalPortal;
  return { portal, calls, captions, sends };
}

const deps = (portal: ApprovalPortal | null): VideoReviewDeps => ({
  db: f.db,
  pubsub: f.pubsub,
  artifacts: f.artifactDeps,
  engines: () => [],
  publicUrl: "https://doug.example",
  portal,
});

const ctx = () => ({
  orgId: f.org.id,
  agentId: f.agent.id,
  runId: crypto.randomUUID(),
  channelId: f.general.id,
  threadRootId: "",
  triggerMessageId: "",
});

async function approvedPiece(portal: ApprovalPortal | null, card: string | null, caption?: string) {
  const slides = [];
  for (const name of ["01.png", "02.png"]) {
    slides.push(
      await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
        title: name,
        name,
        bytes: PNG,
        contentType: "image/png",
        channelId: f.general.id,
      }),
    );
  }
  const sent = await sendDesignForReview(deps(portal), ctx(), {
    pages: slides.map((s) => s.id),
    title: "Glenwood vendida",
    portalClient: "cafe-aurora",
  });
  if (card)
    await f.db.update(schema.videoReviews).set({ portalCard: card }).where(eq(schema.videoReviews.id, sent.review.id));
  await decideVideoReview(deps(portal), f.owner.id, f.org.id, sent.review.id, {
    decision: "approve",
    ...(caption !== undefined ? { caption } : {}),
  });
  return sent.review.id;
}

const lastBody = async () => {
  const [row] = await f.db
    .select({ body: schema.messages.body })
    .from(schema.messages)
    .where(and(eq(schema.messages.orgId, f.org.id), eq(schema.messages.channelId, f.general.id)))
    .orderBy(desc(schema.messages.createdAt))
    .limit(1);
  return row?.body ?? "";
};

describe("design delivery", () => {
  test("each client is `portal` until the team says `direct`", async () => {
    f = await setup();
    expect(await afterApproveOf(f.db, f.org.id, "vento-sul")).toBe("portal");
    await setAfterApprove(f.db, f.org.id, "vento-sul", "direct", f.owner.id);
    expect(await afterApproveOf(f.db, f.org.id, "vento-sul")).toBe("direct");
    await setAfterApprove(f.db, f.org.id, "vento-sul", "portal", f.owner.id);
    expect(await afterApproveOf(f.db, f.org.id, "vento-sul")).toBe("portal");
  });

  test("approved for a `portal` client: the slides go to the client's approval, said in the conversation", async () => {
    f = await setup({ rightHand: true });
    const { portal, calls } = fakePortal(null);
    const id = await approvedPiece(portal, "card-7");
    // The decision tells the agent the server delivers it.
    const decision = await lastBody();
    expect(decision).toContain(
      "O DougBot já está subindo esta versão ao portal (cafe-aurora), para a aprovação do cliente",
    );
    const [job] = await f.db
      .select()
      .from(schema.outbox)
      .where(and(eq(schema.outbox.orgId, f.org.id), eq(schema.outbox.kind, DESIGN_DELIVER_JOB)));
    expect(job?.payload).toMatchObject({ reviewId: id, version: 1 });

    await deliverDesign({ ...deps(portal), portal }, id, 1);
    expect(calls).toEqual([
      "upload 01.png",
      "upload 02.png",
      `send cafe-aurora carousel 2 card=card-7 key=review:${id}:v1`,
    ]);
    expect(await lastBody()).toBe(
      "«Glenwood vendida» foi para a aprovação do cliente no portal. https://portal.example/p/item-9",
    );
    const view = await getVideoReview(deps(portal), f.owner.id, f.org.id, id);
    expect(view.portal).toEqual({ client: "cafe-aurora", afterApprove: "portal" });
    expect(view.delivery).toMatchObject({ state: "sent", item: "item-9" });

    // Run again (a retried job): nothing is sent twice.
    await deliverDesign({ ...deps(portal), portal }, id, 1);
    expect(calls.filter((c) => c.startsWith("send")).length).toBe(1);
  });

  test("the caption goes up with the slides: the card's, or the one confirmed beside Aprovar", async () => {
    f = await setup({ rightHand: true });
    const card = { id: "card-7", date: null, caption: "Vendida! #glenwood" };
    const { portal, captions } = fakePortal(card);
    // Before the decision the page shows the card's caption, to confirm or change.
    const first = await approvedPiece(portal, "card-7");
    await deliverDesign({ ...deps(portal), portal }, first, 1);
    expect(captions).toEqual(["Vendida! #glenwood"]);

    const second = await approvedPiece(portal, "card-7", "  Outra legenda  ");
    await deliverDesign({ ...deps(portal), portal }, second, 1);
    expect(captions.at(-1)).toBe("Outra legenda");
  });

  test("before Aprovar, the review shows the card's caption", async () => {
    f = await setup({ rightHand: true });
    const { portal } = fakePortal({ id: "card-7", date: null, caption: "Do cartão" });
    const slide = await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "01.png",
      name: "01.png",
      bytes: PNG,
      contentType: "image/png",
      channelId: f.general.id,
    });
    const sent = await sendDesignForReview(deps(portal), ctx(), {
      pages: [slide.id],
      title: "Peça",
      portalClient: "cafe-aurora",
    });
    await f.db
      .update(schema.videoReviews)
      .set({ portalCard: "card-7" })
      .where(eq(schema.videoReviews.id, sent.review.id));
    const view = await getVideoReview(deps(portal), f.owner.id, f.org.id, sent.review.id);
    expect(view.portal?.caption).toBe("Do cartão");
  });

  test("approved for a `direct` client: approved at the portal, never scheduled, even with a day on the card", async () => {
    f = await setup({ rightHand: true });
    await setAfterApprove(f.db, f.org.id, "cafe-aurora", "direct", f.owner.id);
    const { portal, calls } = fakePortal({ id: "card-7", date: "2099-11-18T10:00" });
    const id = await approvedPiece(portal, "card-7");
    expect(await lastBody()).toContain("aprovado direto (sem aprovação do cliente), sem data: quem agenda é a equipe");
    await deliverDesign({ ...deps(portal), portal }, id, 1);
    // Scheduling is a person's, at the Portal (ADR 9001, addendum 2026-11-17): the card's day schedules nothing.
    expect(calls).toContain("edit item-9 approved");
    expect(calls.some((c) => c.startsWith("schedule"))).toBe(false);
    expect(await lastBody()).toBe(
      "«Glenwood vendida» aprovado e pronto no portal. Quando sai é a equipe que decide: agende o post na Gestão de projetos, com o dia e a hora. https://portal.example/p/item-9",
    );
  });

  test("no portal on the server, or no client known: the agent delivers as before", async () => {
    f = await setup();
    const id = await approvedPiece(null, null);
    const [job] = await f.db
      .select()
      .from(schema.outbox)
      .where(and(eq(schema.outbox.orgId, f.org.id), eq(schema.outbox.kind, DESIGN_DELIVER_JOB)));
    expect(job).toBeUndefined();
    expect(await lastBody()).not.toContain("portal");
    void id;
  });

  test("cover approved on a reel card with an approved video goes up as the whole reel (video as media, cover in the cover field), never as an image, keeping the video and the card", async () => {
    f = await setup({ rightHand: true });
    const videoFile = await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Tour virtual Casa Mar.mp4",
      name: "tour-casa-mar.mp4",
      bytes: new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]),
      contentType: "video/mp4",
      channelId: f.general.id,
    });
    const coverFile = await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Vento Sul · Capa do reel Tour virtual · Casa Mar · V4",
      name: "capa-v4.png",
      bytes: PNG,
      contentType: "image/png",
      channelId: f.general.id,
    });
    const card = {
      id: "card-tour-1",
      date: null,
      caption: "Casa Mar, room by room.",
      type: "reel" as const,
      files: [{ id: videoFile.id, name: "Tour virtual Casa Mar.mp4" }],
      item: null as string | null,
    };
    const { portal, calls, sends } = fakePortal(card);

    const [task] = await f.db
      .insert(schema.issues)
      .values({
        orgId: f.org.id,
        number: 278,
        title: "Tour virtual Casa Mar",
        status: "in_review",
        source: { type: "portal", client: "cafe-aurora", cardId: card.id },
        createdByType: "user",
        createdById: f.owner.id,
      })
      .returning();
    if (!task) throw new Error("no task");

    const [videoReview] = await f.db
      .insert(schema.videoReviews)
      .values({
        orgId: f.org.id,
        senderUserId: f.owner.id,
        taskId: task.id,
        channelId: f.general.id,
        medium: "video",
        title: "Tour virtual Casa Mar",
        client: "cafe-aurora",
        portalClient: "cafe-aurora",
        portalCard: card.id,
        status: "approved",
        version: 1,
      })
      .returning();
    if (!videoReview) throw new Error("no video review");
    await f.db.insert(schema.videoReviewVersions).values({
      orgId: f.org.id,
      reviewId: videoReview.id,
      version: 1,
      artifactId: videoFile.id,
    });

    const sent = await sendDesignForReview(deps(portal), ctx(), {
      pages: [coverFile.id],
      title: "Vento Sul · Capa do reel Tour virtual · Casa Mar",
      task: "#278",
    });

    await decideVideoReview(deps(portal), f.owner.id, f.org.id, sent.review.id, { decision: "approve" });

    // The approval queues the delivery of the whole reel, once.
    const jobs = await f.db
      .select()
      .from(schema.outbox)
      .where(and(eq(schema.outbox.orgId, f.org.id), eq(schema.outbox.kind, DESIGN_DELIVER_JOB)));
    expect(jobs).toHaveLength(1);

    await deliverDesign({ ...deps(portal), portal }, sent.review.id, 1);

    // One send, a REEL: the card's video as the only media, the approved cover in the cover field, the card's caption.
    // Never an image or carousel post.
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({
      type: "reel",
      files: ["file-tour-casa-mar.mp4"],
      caption: "Casa Mar, room by room.",
      card: card.id,
    });
    expect(sends[0]?.cover).toMatch(/^file-.+\.png$/i);
    expect(calls.some((c) => / (image|carousel) /.test(c))).toBe(false);

    // The card is still on the board and keeps the video AND the approved cover (with image extension for SendDialog).
    expect((await portal.cards("cafe-aurora")).find((c) => c.id === card.id)).toBeDefined();
    expect(card.files.map((x) => x.id)).toEqual([videoFile.id, coverFile.id]);
    expect(card.files[1]?.name).toMatch(/\.png$/i);

    // The video review is marked as delivered with this reel, so the video never goes up a second time on its own.
    const [updatedVideo] = await f.db
      .select({ delivery: schema.videoReviews.delivery })
      .from(schema.videoReviews)
      .where(eq(schema.videoReviews.id, videoReview.id));
    expect(updatedVideo?.delivery).toMatchObject({ state: "sent", item: "item-9" });
  });

  test("cover approved on a default-image card that has a video file goes up as a reel with that video, never as an image", async () => {
    f = await setup({ rightHand: true });
    const videoFile = await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Vídeo sem extensão no título",
      name: "openhouse.mov",
      bytes: new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]),
      contentType: "video/quicktime",
      channelId: f.general.id,
    });
    const coverFile = await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Arte capa",
      name: "capa.png",
      bytes: PNG,
      contentType: "image/png",
      channelId: f.general.id,
    });
    // Card left at default type "image", holding a video artifact whose title has no .mov extension!
    const card = {
      id: "card-openhouse-1",
      date: null,
      type: "image" as const,
      files: [{ id: videoFile.id, name: "Vídeo sem extensão no título" }],
      item: null as string | null,
    };
    const { portal, calls, sends } = fakePortal(card);
    const sent = await sendDesignForReview(deps(portal), ctx(), {
      pages: [coverFile.id],
      title: "Openhouse Casa Mar",
      portalClient: "cafe-aurora",
    });
    await f.db
      .update(schema.videoReviews)
      .set({ portalCard: card.id })
      .where(eq(schema.videoReviews.id, sent.review.id));

    await decideVideoReview(deps(portal), f.owner.id, f.org.id, sent.review.id, { decision: "approve" });
    await deliverDesign({ ...deps(portal), portal }, sent.review.id, 1);

    // The card's video (found by its stored file, not its title) goes up as the reel's media, the cover as its cover.
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ type: "reel", files: ["file-openhouse.mov"], card: card.id });
    expect(sends[0]?.cover).toMatch(/^file-.+\.png$/i);
    expect(calls.some((c) => / (image|carousel) /.test(c))).toBe(false);
    // Nothing is lost: the card stays and keeps the video and the cover.
    expect((await portal.cards("cafe-aurora")).find((c) => c.id === card.id)).toBeDefined();
    expect(card.files.map((x) => x.id)).toEqual([videoFile.id, coverFile.id]);
  });

  test("cover approved on a reel card with no video yet, or on a card already sent, or unlinked reel cover never uploads as standalone image", async () => {
    f = await setup({ rightHand: true });
    const coverFile = await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Capa.png",
      name: "capa.png",
      bytes: PNG,
      contentType: "image/png",
      channelId: f.general.id,
    });

    // 1. Reel card with no video yet
    const reelCard = { id: "card-reel-empty", date: null, type: "reel" as const, files: [], item: null };
    const p1 = fakePortal(reelCard);
    const r1 = await sendDesignForReview(deps(p1.portal), ctx(), {
      pages: [coverFile.id],
      title: "Capa 1",
      portalClient: "cafe-aurora",
    });
    await f.db
      .update(schema.videoReviews)
      .set({ portalCard: reelCard.id })
      .where(eq(schema.videoReviews.id, r1.review.id));
    await decideVideoReview(deps(p1.portal), f.owner.id, f.org.id, r1.review.id, { decision: "approve" });
    await deliverDesign({ ...deps(p1.portal), portal: p1.portal }, r1.review.id, 1);
    expect(p1.calls).toEqual([]);

    // 2. Card already sent to portal (card.item set)
    const sentCard = { id: "card-already-sent", date: null, type: "image" as const, files: [], item: "up-existing" };
    const p2 = fakePortal(sentCard);
    const r2 = await sendDesignForReview(deps(p2.portal), ctx(), {
      pages: [coverFile.id],
      title: "Post já enviado",
      portalClient: "cafe-aurora",
    });
    await f.db
      .update(schema.videoReviews)
      .set({ portalCard: sentCard.id })
      .where(eq(schema.videoReviews.id, r2.review.id));
    await decideVideoReview(deps(p2.portal), f.owner.id, f.org.id, r2.review.id, { decision: "approve" });
    await deliverDesign({ ...deps(p2.portal), portal: p2.portal }, r2.review.id, 1);
    expect(p2.calls).toEqual([]);

    // 3. Unlinked 1-slide reel cover by title
    const p3 = fakePortal(null);
    const r3 = await sendDesignForReview(deps(p3.portal), ctx(), {
      pages: [coverFile.id],
      title: "Vento Sul · Capa do reel Tour virtual · Casa Mar",
      portalClient: "cafe-aurora",
    });
    await decideVideoReview(deps(p3.portal), f.owner.id, f.org.id, r3.review.id, { decision: "approve" });
    await deliverDesign({ ...deps(p3.portal), portal: p3.portal }, r3.review.id, 1);
    expect(p3.calls).toEqual([]);
  });

  test("failed design delivery cleans up any item created on the portal, or records its id when deletion fails", async () => {
    f = await setup({ rightHand: true });
    const slide = await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "slide-1.png",
      name: "slide-1.png",
      bytes: PNG,
      contentType: "image/png",
      channelId: f.general.id,
    });

    // 1. Delete succeeds: orphan item is deleted and delivery.item stays null.
    const deleted: string[] = [];
    const portalDel = {
      upload: async () => "f-1",
      send: async () => ({
        id: "j-fail-1",
        state: "failed" as const,
        client: "cafe-aurora",
        item: "up-orphan-1",
        title: "Post falho",
        missing: [],
        link: "https://portal.example/i/cafe-aurora/up-orphan-1",
        error: "erro pós-criação",
      }),
      job: async () => null,
      deleteItem: async (client: string, item: string) => {
        deleted.push(`${client}/${item}`);
      },
      cards: async () => [],
    } as unknown as ApprovalPortal;
    const r1 = await sendDesignForReview(deps(portalDel), ctx(), {
      pages: [slide.id],
      title: "Carrossel teste 1",
      portalClient: "cafe-aurora",
    });
    await decideVideoReview(deps(portalDel), f.owner.id, f.org.id, r1.review.id, { decision: "approve" });
    await deliverDesign({ ...deps(portalDel), portal: portalDel }, r1.review.id, 1);
    expect(deleted).toEqual(["cafe-aurora/up-orphan-1"]);
    const got1 = await getVideoReview(deps(portalDel), f.owner.id, f.org.id, r1.review.id);
    expect(got1?.delivery?.state).toBe("failed");
    expect(got1?.delivery?.item).toBeNull();

    // 2. Delete fails: delivery records the created item id & link and chat message names it.
    const portalKept = {
      upload: async () => "f-2",
      send: async () => ({
        id: "j-fail-2",
        state: "failed" as const,
        client: "cafe-aurora",
        item: "up-orphan-2",
        title: "Post falho 2",
        missing: [],
        link: "https://portal.example/i/cafe-aurora/up-orphan-2",
        error: "erro pós-criação",
      }),
      job: async () => null,
      deleteItem: async () => {
        throw new Error("delete refused");
      },
      cards: async () => [],
    } as unknown as ApprovalPortal;
    const r2 = await sendDesignForReview(deps(portalKept), ctx(), {
      pages: [slide.id],
      title: "Carrossel teste 2",
      portalClient: "cafe-aurora",
    });
    await decideVideoReview(deps(portalKept), f.owner.id, f.org.id, r2.review.id, { decision: "approve" });
    await deliverDesign({ ...deps(portalKept), portal: portalKept }, r2.review.id, 1);
    const got2 = await getVideoReview(deps(portalKept), f.owner.id, f.org.id, r2.review.id);
    expect(got2?.delivery?.state).toBe("failed");
    expect(got2?.delivery?.item).toBe("up-orphan-2");
    expect(got2?.delivery?.link).toBe("https://portal.example/i/cafe-aurora/up-orphan-2");
    const [lastMsg] = await f.db
      .select()
      .from(schema.messages)
      .where(and(eq(schema.messages.orgId, f.org.id), eq(schema.messages.channelId, f.general.id)))
      .orderBy(desc(schema.messages.id))
      .limit(1);
    expect(lastMsg?.body).toContain("up-orphan-2");
  });
});
