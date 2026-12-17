import { afterEach, describe, expect, test } from "bun:test";
import {
  currentSessionTitle,
  listSessions,
  openPersonAgentDm,
  postPersonMessage,
  renameSession,
  reopenSession,
  startSession,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

/**
 * A tab's name (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-12-11): a person names a session's tab and
 * the name holds for its whole chain while they go back and forth; blank gives it back its first line.
 */

let f = undefined as unknown as Fixture;
afterEach(async () => {
  const open = f;
  f = undefined as unknown as Fixture;
  await open?.close();
});

const tick = () => new Promise((r) => setTimeout(r, 15));
const say = async (dmId: string, body: string) => {
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, dmId, { body });
  await tick();
};
const named = async (dmId: string) =>
  (await listSessions(f.db, f.owner.id, f.org.id, dmId)).map((s) => ({
    id: s.id,
    current: s.current,
    title: s.title,
    name: s.name,
  }));

describe("naming a session's tab", () => {
  test("the name holds through reopenings, the first conversation included; blank gives back the first line", async () => {
    f = await setup();
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    await say(dm.id, "Monta o relatório da semana");
    const campaign = await startSession(f.db, f.owner.id, f.org.id, dm.id);
    await tick();
    await say(dm.id, "Campanha de Natal: três posts");
    if (!campaign?.id) throw new Error("no session");

    // The campaign's tab gets a name: the list says it beside its first line.
    const renamed = await renameSession(f.db, f.owner.id, f.org.id, dm.id, campaign.id, "  Natal   2026 ");
    expect(renamed?.name).toBe("Natal 2026");
    expect(renamed?.title).toBe("Campanha de Natal: três posts");
    expect(await currentSessionTitle(f.db, f.org.id, dm.id)).toBe("Natal 2026");

    // The first conversation, which has no id, is named too.
    await renameSession(f.db, f.owner.id, f.org.id, dm.id, null, "Relatório");
    expect((await named(dm.id)).find((s) => s.id === null)?.name).toBe("Relatório");

    // Back to the first conversation, then to the campaign: each new session of a tab keeps the tab's name.
    const back = await reopenSession(f.db, f.owner.id, f.org.id, dm.id, null);
    expect(back?.name).toBe("Relatório");
    await tick();
    const again = await reopenSession(f.db, f.owner.id, f.org.id, dm.id, campaign.id);
    expect(again?.name).toBe("Natal 2026");
    expect(again?.title).toBe("Campanha de Natal: três posts");

    // Named from its newest session, it is still the tab's name for every session of it.
    if (!again?.id) throw new Error("no session");
    await renameSession(f.db, f.owner.id, f.org.id, dm.id, again.id, "Natal");
    const list = await named(dm.id);
    expect(list.filter((s) => s.title === "Campanha de Natal: três posts").map((s) => s.name)).toEqual([
      "Natal",
      "Natal",
    ]);

    // Blank: back to its first line.
    const cleared = await renameSession(f.db, f.owner.id, f.org.id, dm.id, again.id, "   ");
    expect(cleared?.name).toBeNull();
    expect(await currentSessionTitle(f.db, f.org.id, dm.id)).toBe("Campanha de Natal: três posts");
  });

  test("refused past its length, for an unknown session and for someone outside the conversation", async () => {
    f = await setup();
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    // No boundary yet: the first conversation isn't listed, so it has no tab to name.
    await expect(renameSession(f.db, f.owner.id, f.org.id, dm.id, null, "Algo")).rejects.toThrow("Session not found");
    await say(dm.id, "Oi");
    const s = await startSession(f.db, f.owner.id, f.org.id, dm.id);
    if (!s?.id) throw new Error("no session");
    await expect(renameSession(f.db, f.owner.id, f.org.id, dm.id, s.id, "x".repeat(81))).rejects.toMatchObject({
      code: "session.title_too_long",
    });
    await expect(renameSession(f.db, f.owner.id, f.org.id, dm.id, crypto.randomUUID(), "Algo")).rejects.toThrow(
      "Session not found",
    );

    // Someone outside the conversation names nothing in it.
    const other = await addMember(f.db, f.org.id, "member", "Caio");
    await expect(renameSession(f.db, other.id, f.org.id, dm.id, s.id, "Meu nome")).rejects.toThrow();
  });

  test("independent branches reopened from the first session keep separate tab names", async () => {
    f = await setup();
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    await say(dm.id, "Conversa inicial");
    await startSession(f.db, f.owner.id, f.org.id, dm.id);
    await tick();
    await say(dm.id, "Outro assunto");

    // Continuation A: reopened from `first` and continued with its own messages.
    const branchA = await reopenSession(f.db, f.owner.id, f.org.id, dm.id, null);
    if (!branchA?.id) throw new Error("no branchA");
    await tick();
    await say(dm.id, "Pedido da continuação A");

    // Continuation B: reopened directly from `first` again, forming a sibling branch.
    const branchB = await reopenSession(f.db, f.owner.id, f.org.id, dm.id, null);
    if (!branchB?.id) throw new Error("no branchB");
    await tick();

    await renameSession(f.db, f.owner.id, f.org.id, dm.id, branchA.id, "Ramo A");
    await renameSession(f.db, f.owner.id, f.org.id, dm.id, branchB.id, "Ramo B");

    const list = await listSessions(f.db, f.owner.id, f.org.id, dm.id);
    expect(list.find((s) => s.id === null)?.name).toBe("Ramo A");
    expect(list.find((s) => s.id === branchA.id)?.name).toBe("Ramo A");
    expect(list.find((s) => s.id === branchB.id)?.name).toBe("Ramo B");
    expect(await currentSessionTitle(f.db, f.org.id, dm.id)).toBe("Ramo B");

    // Continuing branch A keeps branch A's name and never picks up branch B's.
    const branchA2 = await reopenSession(f.db, f.owner.id, f.org.id, dm.id, branchA.id);
    expect(branchA2?.name).toBe("Ramo A");
    expect(await currentSessionTitle(f.db, f.org.id, dm.id)).toBe("Ramo A");
  });
});
