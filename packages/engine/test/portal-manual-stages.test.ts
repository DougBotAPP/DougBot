import { afterEach, describe, expect, test } from "bun:test";
import { createFakeApprovalPortal, createMemoryBlobStore } from "@dougbot/adapters";
import { and, eq, schema } from "@dougbot/db";
import {
  announcePortalStages,
  approveForClient,
  cardWorkflowsForOrg,
  clearCardManualWorkflowOnSend,
  createEmbeddedApprovalPortal,
  listPortalCardEvents,
  movePortalCardStage,
  myPortalWork,
  PORTAL_COLUMNS,
  portalBoard,
  portalClientNaming,
  portalOverview,
  portalPipeline,
  portalPlan,
  portalPolicyOf,
  portalTaskOf,
  sendForApproval,
  setPortalClientPolicy,
  syncPortalTasks,
  upsertPortalClient,
  ValidationError,
  withoutFinance,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
});

describe("manual card stage progression, external approval, history, and client portal policy", () => {
  test("moves an off-portal card through all 7 stages on a fake/bridge portal with history, external approval channel, and manual delivery", async () => {
    f = await setup();
    const portal = createFakeApprovalPortal();
    const card = await portal.createCard("aurora", { title: "Catálogo impresso", members: [f.owner.id] });
    const workflows = cardWorkflowsForOrg(f.db, f.org.id);

    // Default client policy is optional.
    expect(await portalPolicyOf(f.db, f.org.id, "aurora")).toBe("optional");

    for (const stage of ["doing", "approval", "adjusting"] as const) {
      const moved = await movePortalCardStage({ db: f.db, portal }, f.org.id, {
        cardId: card.id,
        client: "aurora",
        stage,
        userId: f.owner.id,
        userName: f.owner.name,
      });
      expect(moved.stage).toBe(stage);
      expect(moved.card.state).toBe("doing");
      expect(moved.card.done).toBe(false);
    }

    // Record external approval with WhatsApp channel + note.
    const approved = await movePortalCardStage({ db: f.db, portal }, f.org.id, {
      cardId: card.id,
      client: "aurora",
      stage: "approved",
      approvalChannel: "whatsapp",
      note: "Cliente aprovou arte final no grupo",
      userId: f.owner.id,
      userName: f.owner.name,
    });
    expect(approved.workflow).toMatchObject({
      stage: "approved",
      approvalChannel: "whatsapp",
      approvalNote: "Cliente aprovou arte final no grupo",
      approvedBy: f.owner.id,
      approvedByName: f.owner.name,
    });
    expect(approved.workflow.approvedAt).toBeTruthy();

    // Advance to scheduled: approval metadata stays preserved.
    const scheduled = await movePortalCardStage({ db: f.db, portal }, f.org.id, {
      cardId: card.id,
      client: "aurora",
      stage: "scheduled",
      userId: f.owner.id,
      userName: f.owner.name,
    });
    expect(scheduled.workflow.stage).toBe("scheduled");
    expect(scheduled.workflow.approvalChannel).toBe("whatsapp");

    // Check board, overview, plan, pipeline, and myPortalWork all agree on stage "scheduled".
    const boardBeforeDeliver = await portalBoard(portal, "aurora", undefined, workflows);
    expect(boardBeforeDeliver.cards.scheduled.map((c) => c.id)).toEqual([card.id]);
    expect(boardBeforeDeliver.cards.scheduled[0]).toMatchObject({
      stage: "scheduled",
      approvalChannel: "whatsapp",
      approvalNote: "Cliente aprovou arte final no grupo",
      manualStage: true,
    });
    const [overviewScheduled] = await portalOverview(portal, undefined, [], workflows);
    expect(overviewScheduled?.counts.scheduled).toBe(1);
    expect(overviewScheduled?.open).toBe(1);
    const planScheduled = await portalPlan(portal, "aurora", undefined, workflows);
    expect(planScheduled.unlisted[0]).toMatchObject({ id: card.id, stage: "scheduled", approvalChannel: "whatsapp" });
    const pipeline = await portalPipeline(portal, undefined, undefined, undefined, workflows);
    expect(pipeline.entries.find((e) => e.id === card.id)?.stage).toBe("scheduled");
    const work = await myPortalWork(portal, f.owner.id, undefined, undefined, undefined, new Map(), workflows);
    expect([...work.late, ...work.today_, ...work.next, ...work.undated].map((c) => c.id)).not.toContain(card.id);

    // Mark delivered manually (`posted`): done=true, counted in posted, visible in board.cards.posted.
    const delivered = await movePortalCardStage({ db: f.db, portal }, f.org.id, {
      cardId: card.id,
      client: "aurora",
      stage: "posted",
      userId: f.owner.id,
      userName: f.owner.name,
    });
    expect(delivered.card.done).toBe(true);
    expect(delivered.workflow.deliveredBy).toBe(f.owner.id);
    expect(delivered.workflow.deliveredAt).toBeTruthy();

    const boardPosted = await portalBoard(portal, "aurora", undefined, workflows);
    expect(boardPosted.cards.posted.map((c) => c.id)).toEqual([card.id]);
    expect(boardPosted.cards.scheduled).toEqual([]);
    const [overviewPosted] = await portalOverview(portal, undefined, [], workflows);
    expect(overviewPosted?.counts.posted).toBe(1);
    expect(overviewPosted?.open).toBe(0);

    // Move back to todo: clears approval and delivery timestamps cleanly.
    const reopened = await movePortalCardStage({ db: f.db, portal }, f.org.id, {
      cardId: card.id,
      client: "aurora",
      stage: "todo",
      userId: f.owner.id,
      userName: f.owner.name,
    });
    expect(reopened.card.state).toBe("todo");
    expect(reopened.card.done).toBe(false);
    expect(reopened.workflow.approvalChannel).toBeNull();
    expect(reopened.workflow.deliveredAt).toBeNull();

    // Structured chronological history contains all transitions with actor names.
    const events = await listPortalCardEvents(f.db, f.org.id, card.id);
    expect(events.map((e) => `${e.kind}:${e.fromStage}->${e.toStage}`)).toEqual([
      "stage_changed:todo->doing",
      "stage_changed:doing->approval",
      "stage_changed:approval->adjusting",
      "external_approved:adjusting->approved",
      "stage_changed:approved->scheduled",
      "delivered:scheduled->posted",
      "stage_changed:posted->todo",
    ]);
    expect(events[3]).toMatchObject({
      channel: "whatsapp",
      note: "Cliente aprovou arte final no grupo",
      byUserId: f.owner.id,
      byName: f.owner.name,
    });
    expect(PORTAL_COLUMNS).toHaveLength(7);
  });

  test("enforces per-client portalPolicy=required and blocks moves past doing and off-portal approvals", async () => {
    f = await setup();
    const portal = createFakeApprovalPortal();
    const card = await portal.createCard("strict-client", { title: "Post obrigatório" });

    expect(await setPortalClientPolicy(f.db, f.org.id, "strict-client", "required", f.owner.id)).toBe("required");
    expect(await portalPolicyOf(f.db, f.org.id, "strict-client")).toBe("required");
    expect((await portalClientNaming(f.db, f.org.id)).policies.get("strict-client")).toBe("required");

    // Moving between todo and doing is still allowed.
    const doing = await movePortalCardStage({ db: f.db, portal }, f.org.id, {
      cardId: card.id,
      stage: "doing",
      userId: f.owner.id,
      userName: f.owner.name,
    });
    expect(doing.stage).toBe("doing");

    // Moving past doing or recording external approval throws ValidationError with code `portal.portal_required`.
    for (const stage of ["approval", "adjusting", "approved", "scheduled", "posted"] as const) {
      let caught: unknown;
      try {
        await movePortalCardStage({ db: f.db, portal }, f.org.id, {
          cardId: card.id,
          stage,
          userId: f.owner.id,
          userName: f.owner.name,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ValidationError);
      expect((caught as ValidationError).code).toBe("portal.portal_required");
    }

    // Switching back to optional unlocks manual movement.
    await setPortalClientPolicy(f.db, f.org.id, "strict-client", "optional", f.owner.id);
    const approved = await movePortalCardStage({ db: f.db, portal }, f.org.id, {
      cardId: card.id,
      stage: "approved",
      approvalChannel: "email",
      userId: f.owner.id,
      userName: f.owner.name,
    });
    expect(approved.stage).toBe("approved");
  });

  test("embedded portal: manual move reconciles portal_posts silently, and sending via Portal clears manual override and logs sent_to_portal", async () => {
    f = await setup();
    const blobs = createMemoryBlobStore();
    const portal = createEmbeddedApprovalPortal({
      orgId: f.org.id,
      db: f.db,
      blobs,
      publicUrl: "https://portal.test",
      secret: "test-secret-0123456789abcdef",
    });
    await upsertPortalClient(
      { db: f.db, publicUrl: "https://portal.test", secret: "test-secret-0123456789abcdef" },
      f.org.id,
      { client: "aurora", name: "Padaria Aurora", contacts: [{ name: "Lia", email: "lia@aurora.test" }] },
      f.owner.id,
    );
    const card = await portal.createCard("aurora", { title: "Carrossel de Natal" });
    const workflows = cardWorkflowsForOrg(f.db, f.org.id);

    // Move manually to approval first (off-portal).
    await movePortalCardStage({ db: f.db, portal }, f.org.id, {
      cardId: card.id,
      stage: "approval",
      userId: f.owner.id,
      userName: f.owner.name,
    });
    expect((await portalBoard(portal, "aurora", undefined, workflows)).cards.approval.map((c) => c.id)).toEqual([
      card.id,
    ]);

    // Explicitly send via Portal: clears manual override and logs sent_to_portal.
    const job = await sendForApproval(
      portal,
      async () => ({ name: "slide.png", bytes: new Uint8Array([137, 80, 78, 71, 1, 2, 3]) }),
      { client: "aurora", type: "image", artifactIds: ["a1"], card: card.id, by: f.owner.id },
    );
    expect(job.state).toBe("done");
    expect(job.item).toBeTruthy();
    await clearCardManualWorkflowOnSend(f.db, f.org.id, {
      cardId: card.id,
      client: "aurora",
      userId: f.owner.id,
    });

    const boardAfterSend = await portalBoard(portal, "aurora", undefined, workflows);
    expect(boardAfterSend.cards.approval).toEqual([]);
    expect(boardAfterSend.items.approval.map((i) => i.id)).toEqual([job.item as string]);

    // Moving an already-sent card manually under optional policy reconciles embedded portal_posts without duplicating.
    const noticesBefore = await f.db
      .select()
      .from(schema.portalNotices)
      .where(eq(schema.portalNotices.orgId, f.org.id));
    await movePortalCardStage({ db: f.db, portal }, f.org.id, {
      cardId: card.id,
      stage: "posted",
      approvalChannel: "in_person",
      userId: f.owner.id,
      userName: f.owner.name,
    });
    const noticesAfter = await f.db.select().from(schema.portalNotices).where(eq(schema.portalNotices.orgId, f.org.id));
    expect(noticesAfter.length).toBe(noticesBefore.length);
    const [postRow] = await f.db
      .select()
      .from(schema.portalPosts)
      .where(and(eq(schema.portalPosts.orgId, f.org.id), eq(schema.portalPosts.id, job.item as string)));
    expect(postRow?.status).toBe("published");

    const events = await listPortalCardEvents(f.db, f.org.id, card.id);
    expect(events.map((e) => e.kind)).toEqual(["stage_changed", "sent_to_portal", "delivered"]);
  });

  test("withoutFinance blocks non-admins from moving finance cards", async () => {
    f = await setup();
    const portal = createFakeApprovalPortal();
    const financeList = await portal.createList("aurora", "A cobrar", "finance");
    const financeCard = await portal.createCard("aurora", { title: "Fatura Dezembro", list: financeList.id });

    await expect(
      movePortalCardStage({ db: f.db, portal: withoutFinance(portal) }, f.org.id, {
        cardId: financeCard.id,
        stage: "approved",
        userId: f.owner.id,
        userName: f.owner.name,
      }),
    ).rejects.toThrow("Card not found");
  });

  test("syncPortalTasks respects manual stages without repeating announcements on subsequent passes", async () => {
    f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub };
    const portal = createFakeApprovalPortal();
    const card = await portal.createCard("acme", { title: "Apresentação comercial", members: [f.owner.id] });

    // Initial pass creates the linked task in todo.
    await syncPortalTasks(deps, portal, f.org.id);
    const task = await portalTaskOf(f.db, f.org.id, card.id);
    expect(task?.status).toBe("todo");

    // Move card manually to approved (via WhatsApp).
    await movePortalCardStage({ db: f.db, portal }, f.org.id, {
      cardId: card.id,
      stage: "approved",
      approvalChannel: "whatsapp",
      userId: f.owner.id,
      userName: f.owner.name,
    });

    // First sync detects the transition once and updates the linked task.
    const pass1 = await syncPortalTasks(deps, portal, f.org.id);
    expect(pass1.changes).toHaveLength(1);
    expect(pass1.changes[0]).toMatchObject({
      cardId: card.id,
      from: "todo",
      to: "approved",
      manual: true,
      approvalChannel: "whatsapp",
    });
    await announcePortalStages(deps, f.org.id, pass1.changes);

    // Subsequent passes MUST emit zero changes (no 20s spam!).
    const pass2 = await syncPortalTasks(deps, portal, f.org.id);
    const pass3 = await syncPortalTasks(deps, portal, f.org.id);
    expect(pass2.changes).toEqual([]);
    expect(pass3.changes).toEqual([]);
    expect(pass2.toTasks).toBe(0);
    expect(pass2.toCards).toBe(0);
  });

  test("approveForClient accepts optional external channel without changing default comment when omitted", async () => {
    const portal = createFakeApprovalPortal({
      items: [
        {
          client: "acme",
          id: "p1",
          title: "Reel produto",
          type: "reel",
          status: "sent",
          scheduledFor: null,
          publishedAt: null,
          createdAt: null,
          updatedAt: null,
          editor: null,
          caption: "",
          files: 1,
          video: true,
          version: 1,
          missing: [],
          released: false,
          lastNote: null,
          postUrl: null,
          link: "https://portal.example/p1",
        },
      ],
    });
    const card = await portal.createCard("acme", { title: "Reel produto", item: "p1" });
    await approveForClient(portal, {
      client: "acme",
      item: "p1",
      channel: "whatsapp",
      note: "OK no grupo",
      by: "u1",
      byName: "Ana",
    });
    const updated = (await portal.cards("acme")).find((c) => c.id === card.id);
    expect(updated?.comments[0]?.text).toBe(
      "Aprovado pela equipe no lugar do cliente, por Ana (WhatsApp). Motivo: OK no grupo",
    );
  });
});
