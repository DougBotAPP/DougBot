import { afterEach, describe, expect, test } from "bun:test";
import {
  createFakeApprovalPortal,
  createFakeVoiceOut,
  createMemoryPubSub,
  type PortalItem,
  type RateLimiter,
} from "@dougbot/adapters";
import { and, countQueries, type Database, eq, schema, sql } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import {
  cardWords,
  createBriefingAudioCache,
  createOrganization,
  decideDougCentralDecision,
  delegateDougCentralDecisions,
  delegatedWithoutWords,
  dispatchDougCentralMessage,
  dougCentralChapterAudio,
  dougCentralMemberships,
  dougCentralView,
  getDougCentralActivity,
  getDougCentralBriefing,
  getDougCentralOverview,
  listDms,
  listMemberships,
  openDm,
  portalOf,
  postPersonMessage,
  proposeChange,
  rankDougCentralRoute,
  readSector,
  rightHandId,
  rightHandPrompt,
  saveDougCentralPrefs,
  setDougCentralColor,
  suggestDougCentralRoute,
} from "../src";
import { addUser, ensureRoles, everyoneWithout } from "./fixtures";

/** docs/adr/doug-0212-doug-central.md */

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  const done = close;
  close = undefined;
  await done?.();
});

const HOUR = 3600_000;

const portalPost = (over: Partial<PortalItem>): PortalItem => ({
  client: "Café Exemplo",
  id: "post-1",
  title: "Carrossel de inverno",
  type: "carousel",
  status: "adjust_requested",
  scheduledFor: new Date(Date.now() + 30 * HOUR).toISOString(),
  publishedAt: null,
  createdAt: new Date(Date.now() - 5 * HOUR).toISOString(),
  updatedAt: new Date(Date.now() - HOUR).toISOString(),
  editor: null,
  caption: "",
  files: 1,
  video: false,
  version: 1,
  missing: [],
  released: false,
  lastNote: { at: new Date(Date.now() - HOUR).toISOString(), by: "cliente", text: "Troque a foto da capa." },
  postUrl: null,
  link: "https://portal.example/p/1",
  ...over,
});

async function approval(db: Database, orgId: string, input: { tool: string; title: string; expiresIn: number }) {
  const agentId = await rightHandId(db, orgId);
  const [general] = await db
    .select({ id: schema.channels.id })
    .from(schema.channels)
    .where(and(eq(schema.channels.orgId, orgId), eq(schema.channels.name, "general")));
  if (!agentId || !general) throw new Error("no Doug or #general");
  const [row] = await db
    .insert(schema.approvals)
    .values({
      orgId,
      agentId,
      channelId: general.id,
      threadRootId: crypto.randomUUID(),
      toolUseId: `tu_${crypto.randomUUID()}`,
      tool: input.tool,
      scope: "*",
      params: {},
      actionHash: crypto.randomUUID(),
      title: input.title,
      why: `Pedido: ${input.title}.`,
      expiresAt: new Date(Date.now() + input.expiresIn),
    })
    .returning();
  if (!row) throw new Error("no approval");
  return row;
}

/**
 * Ana is in four workspaces: two of her own (A and B), one where she is a plain member whose role talks to no agent
 * (C), and one of her own being deleted (D). Bruno owns C.
 */
async function world() {
  const opened = await createTestDatabase();
  close = opened.close;
  const db = opened.db;
  const pubsub = createMemoryPubSub();
  const ana = await addUser(db, "ana");
  const bruno = await addUser(db, "bruno");
  const { organization: a } = await createOrganization(db, ana.id, { name: "Padaria Aurora" });
  const { organization: b } = await createOrganization(db, ana.id, { name: "Oficina Norte" });
  const { organization: c } = await createOrganization(db, bruno.id, { name: "Estúdio Lume" });
  await ensureRoles(db, c.id);
  await db.insert(schema.organizationMembers).values({ orgId: c.id, userId: ana.id, role: "member" });
  await everyoneWithout(db, c.id, "talk_to_agents");
  const { organization: d } = await createOrganization(db, ana.id, { name: "Loja Sul" });
  await db
    .update(schema.organizations)
    .set({ deletionDueAt: new Date(Date.now() + 7 * 24 * HOUR), deletionRequestedAt: new Date() })
    .where(eq(schema.organizations.id, d.id));
  // The installation's Portal belongs to the first workspace (A) and holds one change request and one approved post.
  const portal = createFakeApprovalPortal({
    items: [portalPost({}), portalPost({ id: "post-2", status: "approved", lastNote: null })],
  });
  return { db, pubsub, ana, bruno, a, b, c, d, portal };
}

const dmMessages = async (db: Database, orgId: string) => {
  const doug = await rightHandId(db, orgId);
  const rows = await db
    .select({ id: schema.messages.id, body: schema.messages.body, meta: schema.messages.meta })
    .from(schema.messages)
    .innerJoin(schema.channels, eq(schema.channels.id, schema.messages.channelId))
    .where(and(eq(schema.messages.orgId, orgId), eq(schema.channels.kind, "dm")));
  return { doug, rows };
};

describe("Doug Central", () => {
  for (const change of ["archive", "remove person", "remove agent"] as const) {
    test(`89d5351474 b5200e6d0b: only a listed main DM can supply the last message after ${change}`, async () => {
      const { db, ana, a, b, pubsub } = await world();
      const user = ana.id;
      const deps = { db, pubsub };
      const sent = await dispatchDougCentralMessage(deps, user, {
        orgIds: [a.id, b.id],
        body: "Qual o próximo prazo?",
      });
      const verify = async () => {
        const { workspaces } = await getDougCentralOverview(deps, user);
        for (const result of sent) {
          if (!result.ok) throw Error(result.code);
          const w = workspaces.find((x) => x.orgId === result.orgId);
          const [main] = await listDms(db, user, result.orgId, result.channelId);
          expect(w?.activity.dougWorking).toBe(!!main && result.orgId === a.id);
          expect(w?.activity.working).toBe(result.orgId === a.id ? 1 : 0);
          expect(w?.lastMessage?.fromDoug).toBe(main ? result.orgId === a.id : undefined);
          expect([w?.doug?.dmChannelId, w?.lastMessage?.id ?? null, w?.lastMessage?.text ?? null]).toEqual([
            main?.channelId ?? null,
            main?.lastMessage?.id ?? null,
            main?.lastMessage?.body ?? null,
          ]);
        }
      };
      const first = sent[0];
      const agentId = await rightHandId(db, a.id);
      if (!first?.ok || !agentId) throw Error("missing main DM");
      await db
        .update(schema.agentRuns)
        .set({ status: "running" })
        .where(eq(schema.agentRuns.triggerMessageId, first.messageId));
      await db.insert(schema.messages).values({
        orgId: a.id,
        channelId: first.channelId,
        authorType: "agent",
        authorAgentId: agentId,
        body: "Amanhã às 14h.",
      });
      for (const tab of [{ surface: "chrome" as const }, { tabId: "other" }]) {
        const dm = await openDm(db, user, a.id, { agentId }, tab);
        await postPersonMessage(deps, user, a.id, dm.id, { body: "Outra conversa" });
        await verify();
      }
      if (change === "archive") {
        await db.update(schema.channels).set({ archivedAt: new Date() }).where(eq(schema.channels.id, first.channelId));
      } else {
        const cm = schema.channelMembers;
        const who = change === "remove person" ? eq(cm.userId, user) : eq(cm.agentId, agentId);
        await db.delete(cm).where(and(eq(cm.channelId, first.channelId), who));
      }
      await verify();
      if (change === "remove agent") {
        await db.insert(schema.channelMembers).values({ orgId: a.id, channelId: first.channelId, agentId });
      } else {
        await openDm(db, user, a.id, { agentId });
      }
      await verify();
    });
  }

  test("0fcf746861: colors follow join time, creation time and id, with millisecond ties", async () => {
    const { db, ana, a, b, c, d } = await world();
    const orgs = [a, b, c, d];
    const ids = orgs.map((o) => o.id).sort();
    for (const [i, id] of ids.entries()) {
      // Creation order is deliberately the reverse of id order within each millisecond.
      await db.execute(sql`update organizations set created_at = timestamptz '2026-01-01 00:00:00Z'
        + ${(3 - i) * 100} * interval '1 microsecond' where id = ${id}`);
    }
    expect((await listMemberships(db, ana.id)).map((m) => m.orgId)).toEqual([...ids].reverse());
    for (const groups of [
      [0, 0, 0, 0],
      [1, 0, 1, 0],
      [3, 2, 1, 0],
    ]) {
      for (const [i, id] of ids.entries()) {
        await db.execute(sql`update organization_members set created_at = timestamptz '2026-01-02 00:00:00Z'
          + ${(groups[i] ?? 0) * 1000 + (3 - i) * 100} * interval '1 microsecond'
          where org_id = ${id} and user_id = ${ana.id}`);
      }
      const order = [...ids].sort((x, y) => (groups[ids.indexOf(x)] ?? 0) - (groups[ids.indexOf(y)] ?? 0));
      for (const skip of [null, ...ids]) {
        const { result, queries } = await countQueries(() =>
          dougCentralMemberships({ db, hidden: (m) => m.orgId === skip }, ana.id),
        );
        expect(result.map((m) => m.orgId)).toEqual(order.filter((id) => id !== skip));
        expect(queries).toBe(1);
      }
    }
  });

  test("the overview reads each workspace on its own: Dougs, standing, permissions, colors and one triage", async () => {
    const w = await world();
    const send = await approval(w.db, w.a.id, {
      tool: "gmail.send_email",
      title: "Enviar o orçamento",
      expiresIn: 2 * HOUR,
    });
    const issue = await approval(w.db, w.b.id, {
      tool: "github.create_issue",
      title: "Abrir a issue",
      expiresIn: HOUR,
    });
    await approval(w.db, w.b.id, { tool: "github.create_issue", title: "Expirada", expiresIn: -HOUR });
    // C has an approval too, which Ana (a plain member) may not decide: it never reaches her triage.
    await approval(w.db, w.c.id, { tool: "github.merge", title: "Merge em C", expiresIn: HOUR });
    const dougA = await rightHandId(w.db, w.a.id);
    if (!dougA) throw new Error("no Doug");
    const made = await proposeChange(
      { db: w.db, pubsub: w.pubsub },
      {
        orgId: w.a.id,
        agentId: dougA,
        target: "org_context",
        change: "Pedidos de bolo saem só com sinal pago.",
        rationale: "Três pedidos sem sinal na semana.",
        requesterId: w.ana.id,
      },
    );
    expect(made.proposals).toHaveLength(1);

    const overview = await getDougCentralOverview({ db: w.db, pubsub: w.pubsub, portal: w.portal }, w.ana.id);
    const byId = new Map(overview.workspaces.map((x) => [x.orgId, x]));
    expect(overview.workspaces.map((x) => x.name)).toEqual([
      "Padaria Aurora",
      "Oficina Norte",
      "Estúdio Lume",
      "Loja Sul",
    ]);

    const A = byId.get(w.a.id);
    const B = byId.get(w.b.id);
    const C = byId.get(w.c.id);
    const D = byId.get(w.d.id);
    expect(A?.doug?.agentId).toBe(dougA);
    expect(A).toMatchObject({ standing: "active", state: "ok", canTalk: true, decisions: 3 });
    expect(B).toMatchObject({ standing: "active", canTalk: true, decisions: 1 });
    // C: Ana's role talks to no agent and decides nothing there.
    expect(C).toMatchObject({ standing: "active", canTalk: false, decisions: 0 });
    // D: being deleted, read but never acted on.
    expect(D).toMatchObject({ standing: "deleting", canTalk: false, decisions: 0 });

    // One color each, the default by the order she joined.
    expect(new Set(overview.workspaces.map((x) => x.color)).size).toBe(4);
    expect([A?.color, B?.color, C?.color, D?.color]).toEqual(["green", "pink", "orange", "violet"]);

    // One triage: due first (B's approval in 1 h, A's in 2 h, the Portal's post tomorrow), then no date.
    expect(overview.decisions.map((x) => x.key)).toEqual([
      `approval:${issue.id}`,
      `approval:${send.id}`,
      `portal:${encodeURIComponent("Café Exemplo")}/post-1`,
      `proposal:${made.proposals[0]?.id}`,
    ]);
    const sendDecision = overview.decisions.find((x) => x.targetId === send.id);
    expect(sendDecision).toMatchObject({ orgId: w.a.id, risk: "high", outside: false });
    // Never "Aprovar sempre" from here (ADR 0173).
    expect(sendDecision?.actions).toEqual(["approve", "adjust", "refuse", "delegate"]);
    const portalDecision = overview.decisions.find((x) => x.kind === "portal");
    expect(portalDecision).toMatchObject({
      orgId: w.a.id,
      outside: true,
      actions: ["delegate"],
      client: "Café Exemplo",
    });
    expect(portalDecision?.detail).toBe("Troque a foto da capa.");
    expect(overview.prefs).toEqual({ enabled: false, offerDismissed: false, startHere: false, shouldOffer: true });

    // The Portal is A's alone: B never sees its posts, in Doug Central or in its Doug's sector card.
    const onlyB = await getDougCentralOverview({ db: w.db, portal: w.portal }, w.ana.id, { only: w.b.id });
    expect(onlyB.workspaces.map((x) => x.orgId)).toEqual([w.b.id]);
    expect(onlyB.decisions.every((x) => x.orgId === w.b.id && x.kind !== "portal")).toBe(true);
    const sector = async (orgId: string) =>
      readSector("portal", {
        db: w.db,
        orgId,
        agentId: "",
        personId: w.ana.id,
        zone: "America/Sao_Paulo",
        locale: "pt-BR",
        words: cardWords("pt"),
        now: new Date(),
        since: new Date(Date.now() - 24 * HOUR),
        calendar: null,
        portal: await portalOf(w.db, w.portal, orgId),
      });
    expect(await sector(w.a.id)).not.toBeNull();
    expect(await sector(w.b.id)).toBeNull();

    // A workspace whose read fails is `unavailable`; the others still answer.
    const broken = { ...w.portal, items: async () => Promise.reject(new Error("portal down")) };
    const partial = await getDougCentralOverview({ db: w.db, portal: broken }, w.ana.id);
    expect(partial.workspaces.find((x) => x.orgId === w.a.id)?.state).toBe("unavailable");
    expect(partial.workspaces.find((x) => x.orgId === w.b.id)).toMatchObject({ state: "ok", decisions: 1 });

    // On hold and suspended: shown, never acted on; a suspended one isn't even read.
    await w.db.update(schema.organizations).set({ standing: "hold" }).where(eq(schema.organizations.id, w.b.id));
    await w.db.update(schema.organizations).set({ standing: "suspended" }).where(eq(schema.organizations.id, w.c.id));
    const closed = await getDougCentralOverview({ db: w.db, portal: w.portal }, w.ana.id);
    const B2 = closed.workspaces.find((x) => x.orgId === w.b.id);
    const C2 = closed.workspaces.find((x) => x.orgId === w.c.id);
    expect(B2).toMatchObject({ standing: "hold", canTalk: false, decisions: 0 });
    expect(B2?.doug).not.toBeNull();
    expect(C2).toMatchObject({ standing: "suspended", canTalk: false, doug: null, lastMessage: null, unread: 0 });
    expect(closed.decisions.every((x) => x.orgId === w.a.id)).toBe(true);

    // The bug reports' desk (or anything the server hides from her) is left out.
    const hidden = await getDougCentralOverview({ db: w.db, hidden: (m) => m.orgId === w.d.id }, w.ana.id);
    expect(hidden.workspaces.map((x) => x.orgId)).not.toContain(w.d.id);
  });

  test("dispatch writes one message per chosen Doug, each workspace on its own, once per key", async () => {
    const w = await world();
    const deps = { db: w.db, pubsub: w.pubsub };
    const input = { orgIds: [w.a.id, w.b.id, w.c.id, w.d.id], body: "Bom dia! Como estamos hoje?", clientId: "k1" };
    const results = await dispatchDougCentralMessage(deps, w.ana.id, input);
    expect(results.map((r) => [r.orgId, r.ok])).toEqual([
      [w.a.id, true],
      [w.b.id, true],
      [w.c.id, false],
      [w.d.id, false],
    ]);
    const failed = results.filter((r) => !r.ok) as { code: string }[];
    expect(failed[1]?.code).toBe("org.deleting");

    for (const orgId of [w.a.id, w.b.id]) {
      const { rows } = await dmMessages(w.db, orgId);
      expect(rows.map((r) => r.body)).toEqual(["Bom dia! Como estamos hoje?"]);
      expect((rows[0]?.meta as { dougCentral?: unknown } | undefined)?.dougCentral).toEqual({ via: "dispatch" });
    }
    // Nothing was written in C or D, and no message ever names another workspace.
    expect((await dmMessages(w.db, w.c.id)).rows).toEqual([]);
    expect((await dmMessages(w.db, w.d.id)).rows).toEqual([]);

    // The same key again writes nothing new anywhere.
    await dispatchDougCentralMessage(deps, w.ana.id, input);
    expect((await dmMessages(w.db, w.a.id)).rows).toHaveLength(1);
    expect((await dmMessages(w.db, w.b.id)).rows).toHaveLength(1);

    // Her DM's last message shows in the pulse.
    const overview = await getDougCentralOverview(deps, w.ana.id);
    const A = overview.workspaces.find((x) => x.orgId === w.a.id);
    expect(A?.doug?.dmChannelId).not.toBeNull();
    expect(A?.lastMessage).toMatchObject({ text: "Bom dia! Como estamos hoje?", fromDoug: false });

    // A workspace she isn't in fails alone.
    const stranger = await createOrganization(w.db, w.bruno.id, { name: "Outro" });
    const [only] = await dispatchDougCentralMessage(deps, w.ana.id, { orgIds: [stranger.organization.id], body: "oi" });
    expect(only).toMatchObject({ ok: false, code: "doug_central.not_member" });
    await expect(dispatchDougCentralMessage(deps, w.ana.id, { orgIds: [w.a.id], body: "   " })).rejects.toMatchObject({
      code: "doug_central.body_empty",
    });
  });

  test("decide and delegate act only where the decision lives, as the person may there", async () => {
    const w = await world();
    const deps = { db: w.db, pubsub: w.pubsub, portal: w.portal };
    const send = await approval(w.db, w.a.id, {
      tool: "gmail.send_email",
      title: "Enviar o orçamento",
      expiresIn: HOUR,
    });
    const other = await approval(w.db, w.a.id, {
      tool: "github.create_issue",
      title: "Abrir a issue",
      expiresIn: HOUR,
    });
    const inB = await approval(w.db, w.b.id, { tool: "github.create_issue", title: "Issue de B", expiresIn: HOUR });
    const inC = await approval(w.db, w.c.id, { tool: "github.merge", title: "Merge em C", expiresIn: HOUR });

    // Another workspace's id never decides here.
    await expect(
      decideDougCentralDecision(deps, w.ana.id, {
        orgId: w.a.id,
        kind: "approval",
        targetId: inB.id,
        decision: "approve",
      }),
    ).rejects.toThrow();
    // Where she may not decide, it stays.
    await expect(
      decideDougCentralDecision(deps, w.ana.id, {
        orgId: w.c.id,
        kind: "approval",
        targetId: inC.id,
        decision: "approve",
      }),
    ).rejects.toThrow();
    await expect(
      decideDougCentralDecision(deps, w.ana.id, {
        orgId: w.a.id,
        kind: "approval",
        targetId: send.id,
        decision: "adjust",
      }),
    ).rejects.toMatchObject({ code: "doug_central.adjust_needs_reason" });

    const approved = await decideDougCentralDecision(deps, w.ana.id, {
      orgId: w.a.id,
      kind: "approval",
      targetId: send.id,
      decision: "approve",
    });
    expect(approved).toMatchObject({ orgId: w.a.id, status: "approved" });
    const adjusted = await decideDougCentralDecision(deps, w.ana.id, {
      orgId: w.a.id,
      kind: "approval",
      targetId: other.id,
      decision: "adjust",
      reason: "Use o modelo de issue do time.",
    });
    expect(adjusted.status).toBe("refused");
    const rows = await w.db.select().from(schema.approvals).where(eq(schema.approvals.orgId, w.a.id));
    expect(rows.find((r) => r.id === send.id)).toMatchObject({ status: "approved", decidedByUserId: w.ana.id });
    expect(rows.find((r) => r.id === other.id)).toMatchObject({ reason: "Use o modelo de issue do time." });
    expect((await w.db.select().from(schema.approvals).where(eq(schema.approvals.id, inB.id)))[0]?.status).toBe(
      "pending",
    );
    await expect(
      decideDougCentralDecision(deps, w.ana.id, {
        orgId: w.a.id,
        kind: "portal",
        targetId: `${encodeURIComponent("Café Exemplo")}/post-1`,
        decision: "approve",
      }),
    ).rejects.toMatchObject({ code: "doug_central.portal_not_decided" });

    // Delegate: one message per workspace, naming only its own decisions; a decision that isn't hers fails its own.
    const results = await delegateDougCentralDecisions(deps, w.ana.id, {
      items: [
        { orgId: w.b.id, kind: "approval", targetId: inB.id },
        { orgId: w.a.id, kind: "portal", targetId: `${encodeURIComponent("Café Exemplo")}/post-1` },
        { orgId: w.c.id, kind: "approval", targetId: inC.id },
        { orgId: w.a.id, kind: "approval", targetId: inB.id },
      ],
    });
    expect(results.map((r) => [r.orgId, r.ok])).toEqual([
      [w.b.id, true],
      [w.a.id, false],
      [w.c.id, false],
    ]);
    expect(results[1]).toMatchObject({ code: "doug_central.decision_not_found" });
    const { rows: inBRows } = await dmMessages(w.db, w.b.id);
    expect(inBRows).toHaveLength(1);
    expect(inBRows[0]?.body).toContain("Cuide por mim desta decisão");
    expect(inBRows[0]?.body).toContain("(aprovação)");
    expect(inBRows[0]?.body).not.toContain("Café Exemplo");
    // Handed over without a direction: not a yes (decide_approvals refuses it).
    expect(delegatedWithoutWords(inBRows[0]?.meta)).toBe(true);
    expect((await dmMessages(w.db, w.a.id)).rows).toEqual([]);

    const portalOnly = await delegateDougCentralDecisions(deps, w.ana.id, {
      items: [{ orgId: w.a.id, kind: "portal", targetId: `${encodeURIComponent("Café Exemplo")}/post-1` }],
      instruction: "Troque a capa e reenvie.",
    });
    expect(portalOnly[0]?.ok).toBe(true);
    const { rows: inARows } = await dmMessages(w.db, w.a.id);
    expect(inARows[0]?.body).toContain("Café Exemplo · Carrossel de inverno");
    expect(inARows[0]?.body).toContain("Minha orientação: Troque a capa e reenvie.");
    expect(delegatedWithoutWords(inARows[0]?.meta)).toBe(false);
  });

  test("preferences, colors, the offer and what her Doug is told", async () => {
    const w = await world();
    expect(dougCentralView({}, await listMemberships(w.db, w.ana.id)).shouldOffer).toBe(true);
    const lone = await addUser(w.db, "lia");
    await createOrganization(w.db, lone.id, { name: "Só um" });
    expect(dougCentralView({}, await listMemberships(w.db, lone.id)).shouldOffer).toBe(false);

    // A chosen color wins; the others stay apart.
    expect(await setDougCentralColor(w.db, w.ana.id, w.b.id, "green")).toEqual({ color: "green" });
    expect(await setDougCentralColor(w.db, lone.id, w.b.id, "green")).toBeNull();
    let overview = await getDougCentralOverview({ db: w.db }, w.ana.id);
    const color = (orgId: string) => overview.workspaces.find((x) => x.orgId === orgId);
    expect(color(w.b.id)).toMatchObject({ color: "green", colorChosen: true });
    expect(color(w.a.id)?.color).not.toBe("green");
    expect(new Set(overview.workspaces.map((x) => x.color)).size).toBe(4);
    await setDougCentralColor(w.db, w.ana.id, w.b.id, null);
    overview = await getDougCentralOverview({ db: w.db }, w.ana.id);
    expect(color(w.b.id)).toMatchObject({ color: "pink", colorChosen: false });

    const dougA = await rightHandId(w.db, w.a.id);
    if (!dougA) throw new Error("no Doug");
    const prompt = () =>
      rightHandPrompt(
        { db: w.db },
        { orgId: w.a.id, agent: { id: dougA, name: "Doug", handle: "doug" }, personId: w.ana.id, inDm: true },
      );
    expect(await prompt()).not.toContain("# Doug Central");

    // `startHere` only holds while it is on.
    expect(await saveDougCentralPrefs(w.db, w.ana.id, { startHere: true })).toEqual({
      enabled: false,
      offerDismissed: false,
      startHere: false,
    });
    expect(await saveDougCentralPrefs(w.db, w.ana.id, { enabled: true, startHere: true })).toEqual({
      enabled: true,
      offerDismissed: false,
      startHere: true,
    });
    const told = await prompt();
    expect(told).toContain("# Doug Central");
    expect(told).toContain("never ask about, guess or mention their other workspaces");
    // Nothing of her other workspaces reaches this Doug.
    for (const name of ["Oficina Norte", "Estúdio Lume", "Loja Sul"]) expect(told).not.toContain(name);
    overview = await getDougCentralOverview({ db: w.db }, w.ana.id);
    expect(overview.prefs).toEqual({ enabled: true, offerDismissed: false, startHere: true, shouldOffer: false });
  });

  test("Automático suggests from what she sees; the round reads each workspace and speaks it when the server can", async () => {
    const w = await world();
    await w.db
      .insert(schema.agents)
      .values({ orgId: w.b.id, name: "Rosa", handle: "rosa", role: "Atendimento", model: "fake", instructions: "" });
    const deps = { db: w.db, pubsub: w.pubsub };
    expect(await suggestDougCentralRoute(deps, w.ana.id, "Na Oficina Norte, como ficou a entrega?")).toMatchObject({
      mode: "one",
      orgIds: [w.b.id],
    });
    expect(await suggestDougCentralRoute(deps, w.ana.id, "Pede para a Rosa responder o cliente")).toMatchObject({
      mode: "one",
      orgIds: [w.b.id],
    });
    // "All" is only where she can write now: never C (her role talks to no agent) nor D (being deleted).
    const all = await suggestDougCentralRoute(deps, w.ana.id, "Bom dia para todos os workspaces");
    expect(all.mode).toBe("all");
    expect(all.orgIds.sort()).toEqual([w.a.id, w.b.id].sort());
    expect((await suggestDougCentralRoute(deps, w.ana.id, "Tudo certo?")).mode).toBe("none");
    // C's name is not one she may write to: it never suggests C.
    expect((await suggestDougCentralRoute(deps, w.ana.id, "Como está o Estúdio Lume?")).orgIds).toEqual([]);
    expect(
      rankDougCentralRoute("Padaria Aurora e Oficina Norte", [
        { orgId: "a", name: "Padaria Aurora", agents: [], decisions: [] },
        { orgId: "b", name: "Oficina Norte", agents: [], decisions: [] },
      ]),
    ).toMatchObject({ mode: "several", orgIds: ["a", "b"] });

    const activity = await getDougCentralActivity(deps, w.ana.id);
    expect(activity.workspaces.map((x) => x.orgId)).toEqual([w.a.id, w.b.id, w.c.id, w.d.id]);

    // No voice: text only.
    const silent = await getDougCentralBriefing(deps, w.ana.id);
    expect(silent.audioAvailable).toBe(false);
    expect(silent.lang).toBe("pt");
    expect(silent.chapters.map((x) => x.name)).toEqual(["Padaria Aurora", "Oficina Norte", "Estúdio Lume", "Loja Sul"]);
    expect(silent.chapters[0]?.text).toContain("Padaria Aurora");
    // Each chapter speaks of its own workspace only.
    expect(silent.chapters[0]?.text).not.toContain("Oficina Norte");
    expect(silent.chapters[3]?.text).toContain("excluído");
    await expect(dougCentralChapterAudio(deps, w.ana.id, w.a.id)).rejects.toMatchObject({
      code: "doug_central.audio_unavailable",
    });

    const voice = createFakeVoiceOut();
    const cache = createBriefingAudioCache();
    const spoken = await getDougCentralBriefing({ ...deps, voice }, w.ana.id);
    expect(spoken.audioAvailable).toBe(true);
    const first = await dougCentralChapterAudio({ ...deps, voice, cache }, w.ana.id, w.a.id);
    expect(new TextDecoder().decode(first.bytes)).toBe(`mp3:${first.text}`);
    expect(voice.spoken).toEqual([expect.objectContaining({ orgId: w.a.id, text: first.text })]);
    // Played again: kept, nothing paid twice.
    await dougCentralChapterAudio({ ...deps, voice, cache }, w.ana.id, w.a.id);
    expect(voice.spoken).toHaveLength(1);
    const spent: RateLimiter = {
      consume: async () => ({ allowed: false, remaining: 0, resetAt: new Date(Date.now() + HOUR) }),
      release: async () => {},
    };
    await expect(
      dougCentralChapterAudio({ ...deps, voice, cache, rateLimiter: spent }, w.ana.id, w.b.id),
    ).rejects.toMatchObject({ code: "doug_central.audio_rate_limited" });
    const stranger = await createOrganization(w.db, w.bruno.id, { name: "Outro" });
    await expect(
      dougCentralChapterAudio({ ...deps, voice, cache }, w.ana.id, stranger.organization.id),
    ).rejects.toMatchObject({ code: "doug_central.not_member" });
  });

  test("overview, activity, and briefing stay O(1) queries across many workspaces with full parity", async () => {
    const opened = await createTestDatabase();
    close = opened.close;
    const { db } = opened;
    const pubsub = createMemoryPubSub();
    const ana = await addUser(db, "ana");
    const orgIds: string[] = [];
    for (let i = 0; i < 6; i++) {
      const { organization: org, general } = await createOrganization(db, ana.id, { name: `Central ${i}` });
      orgIds.push(org.id);
      const doug = (await rightHandId(db, org.id)) as string;
      await approval(db, org.id, { tool: "github.create_issue", title: `Task ${i}`, expiresIn: (i + 1) * HOUR });
      await proposeChange(
        { db, pubsub },
        {
          orgId: org.id,
          agentId: doug,
          target: "org_context",
          change: `Policy ${i}`,
          rationale: `Reason ${i}`,
          requesterId: ana.id,
        },
      );
      await db.insert(schema.agentRuns).values({
        orgId: org.id,
        agentId: doug,
        channelId: general.id,
        threadRootId: crypto.randomUUID(),
        triggerMessageId: crypto.randomUUID(),
        trigger: "mention",
        hop: 1,
        status: "running",
      });
    }
    const deps = { db, pubsub };
    const { result: overview, queries: overviewQueries } = await countQueries(() =>
      getDougCentralOverview(deps, ana.id),
    );
    expect(overview.workspaces).toHaveLength(6);
    expect(overview.workspaces.every((w) => w.state === "ok" && w.decisions === 2)).toBe(true);
    expect(overview.decisions).toHaveLength(12);
    expect(overviewQueries).toBeLessThanOrEqual(12);

    const { result: activity, queries: activityQueries } = await countQueries(() =>
      getDougCentralActivity(deps, ana.id),
    );
    expect(activity.workspaces).toHaveLength(6);
    expect(activity.workspaces.every((w) => w.state === "ok" && w.inProgress.length === 1)).toBe(true);
    expect(activityQueries).toBeLessThanOrEqual(5);

    const { result: briefing, queries: briefingQueries } = await countQueries(() =>
      getDougCentralBriefing(deps, ana.id),
    );
    expect(briefing.chapters).toHaveLength(6);
    expect(briefing.chapters.every((c) => c.facts.decisions === 2 && c.facts.inProgress === 1)).toBe(true);
    expect(briefingQueries).toBeLessThanOrEqual(14);
  });
});
