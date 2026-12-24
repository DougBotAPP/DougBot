import { expect, test } from "bun:test";
import { channelTopic, userTopic } from "@dougbot/adapters";
import { schema } from "@dougbot/db";
import {
  type ApprovalView,
  cancelAheadApproval,
  decideApproval,
  expireApprovals,
  getApproval,
  publishApproval,
} from "../src";
import { setup } from "./fixtures";

test("a9b9f12c0a 75dea5ed19: personal events offer exactly the decisions still available on a fresh read", async () => {
  const f = await setup();
  const { db, pubsub, org, owner, agent, general } = f;
  const mine: ApprovalView[] = [];
  const shared: ApprovalView[] = [];
  const listen = (out: ApprovalView[]) => (event: unknown) => {
    const { type, approval } = event as { type: string; approval: ApprovalView };
    if (type === "approval.created" || type === "approval.decided") out.push(approval);
  };
  const off = pubsub.subscribe(userTopic(org.id, owner.id), listen(mine));
  const stop = pubsub.subscribe(channelTopic(general.id), listen(shared));
  const rights = ({ status, canDecide, canCancel }: ApprovalView) => ({ status, canDecide, canCancel });
  const errors: { expected: ReturnType<typeof rights>; received?: ReturnType<typeof rights> }[] = [];
  try {
    const now = Date.now();
    const later = new Date(now + 3_600_000);
    const check = async (id: string, expected: ApprovalView["status"]) => {
      const current = await getApproval(db, owner.id, org.id, id);
      expect(current.status).toBe(expected);
      expect(shared.at(-1)).toMatchObject({ id, status: expected, canDecide: false, canCancel: false });
      const event = mine.at(-1);
      if (!event || event.id !== id || !Bun.deepEquals(rights(event), rights(current))) {
        errors.push({ expected: rights(current), received: event && rights(event) });
      }
    };
    for (const scheduled of [false, true]) {
      for (const action of ["refuse", "expire", "approve", "withdraw"] as const) {
        if (!scheduled && action === "withdraw") continue;
        const [request] = await db
          .insert(schema.approvals)
          .values({
            orgId: org.id,
            agentId: agent.id,
            channelId: general.id,
            ownerUserId: owner.id,
            toolUseId: crypto.randomUUID(),
            threadRootId: crypto.randomUUID(),
            tool: "notes_create_page",
            scope: "notes:write",
            params: {},
            title: "Create a page",
            actionHash: crypto.randomUUID(),
            expiresAt: later,
            runAt: scheduled ? later : null,
          })
          .returning();
        if (!request) throw new Error("Missing approval");
        await publishApproval(f, request, "approval.created");
        await check(request.id, "pending");
        if (action === "expire") {
          await expireApprovals(f, new Date(later.getTime() + 1));
          await check(request.id, "expired");
        } else {
          await decideApproval(f, owner.id, org.id, request.id, {
            decision: action === "refuse" ? "refuse" : "approve",
          });
          await check(request.id, action === "refuse" ? "refused" : "approved");
          if (action === "withdraw") {
            await cancelAheadApproval(f, owner.id, org.id, request.id);
            await check(request.id, "canceled");
          }
        }
      }
    }
    expect(mine).toHaveLength(15);
    expect(shared).toHaveLength(mine.length);
    expect(errors).toEqual([]);
  } finally {
    off();
    stop();
    await f.close();
  }
});
