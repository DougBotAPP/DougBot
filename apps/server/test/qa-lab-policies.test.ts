import { afterEach, expect, test } from "bun:test";
import { and, eq, schema } from "@dougbot/db";
import {
  AGENT_CONDUCT_POLICY,
  applyMemoryCleanup,
  buildRunContext,
  effectiveApprovalsLevel,
  insertContextItem,
  insertMessage,
  openDm,
  proposeMemoryCleanup,
  RIGHT_HAND,
  recordReviewTurn,
  resolveChannelLead,
  revertMemoryCleanup,
  runMemoryReviewJob,
  SYSTEM_RULES_MAX_CHARS,
} from "@dougbot/engine";
import { systemText } from "@dougbot/providers";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(() => t?.close());

test("Scenario 5 (Channel lead #156): doug_default routes multi-agent to Doug, @mention stays explicit, private skips Doug, member without approve_actions downgraded to risky", async () => {
  t = await createTestServer({
    reply: (req) => {
      const sys = typeof req.system === "string" ? req.system : req.system.map((b) => b.text).join("\n");
      if (sys.includes("You are Doug (@doug)")) return { chunks: ["Doug coordenando o pedido."] };
      if (sys.includes("You are Dev (@dev)")) return { chunks: ["Dev respondendo diretamente."] };
      return { chunks: ["ok"] };
    },
  });

  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId, agentId: devId, credentialId } = await seedOrg(owner);
  const member = await joinByInvitation(t, owner, orgId, "member@example.com");

  const [ownerUser] = await t.db.select().from(schema.users).where(eq(schema.users.email, "owner@example.com"));
  const [memberUser] = await t.db.select().from(schema.users).where(eq(schema.users.email, "member@example.com"));
  const [doug] = await t.db
    .select()
    .from(schema.agents)
    .where(and(eq(schema.agents.orgId, orgId), eq(schema.agents.builtin, RIGHT_HAND)));
  if (!ownerUser || !memberUser || !doug) throw new Error("missing users or doug");

  // Add a second specialist agent + Doug into #general via owner HTTP API.
  const opsRes = await owner(`/api/app/organizations/${orgId}/agents`, {
    json: { name: "Ops", handle: "ops", model: "claude-sonnet-5-5", credentialId },
  });
  const ops = (await opsRes.json()) as { id: string };
  await owner(`/api/app/organizations/${orgId}/channels/${channelId}/members`, { json: { agentId: ops.id } });
  await owner(`/api/app/organizations/${orgId}/channels/${channelId}/members`, { json: { agentId: doug.id } });
  // Ensure Doug uses a working credential in test org.
  await t.db
    .update(schema.agents)
    .set({ model: "claude-sonnet-5-5", credentialId, approvalsLevel: "never" })
    .where(eq(schema.agents.id, doug.id));

  // Turn ON channel lead (`doug_default`) ONLY in orgId.
  const putRes = await owner(`/api/app/organizations/${orgId}/channel-lead`, {
    method: "PUT",
    json: { mode: "doug_default" },
  });
  expect(putRes.status).toBe(200);

  // Create a second org that keeps defaults OFF to prove workspace scoping.
  const org2Res = await member("/api/app/organizations", { json: { name: "DefaultOrg" } });
  const org2 = (await org2Res.json()) as { organization: { id: string }; generalChannelId: string };
  expect(
    await resolveChannelLead(t.db, {
      orgId: org2.organization.id,
      channelId: org2.generalChannelId,
      authorUserId: memberUser.id,
    }),
  ).toBeNull();

  // 1. Multi-agent channel resolves lead = Doug.
  expect(await resolveChannelLead(t.db, { orgId, channelId, authorUserId: ownerUser.id })).toBe(doug.id);

  // 2. Unmentioned multi-agent message wakes Doug via router.
  const openMsgRes = await owner(`/api/app/organizations/${orgId}/channels/${channelId}/messages`, {
    json: { body: "Preciso coordenar dev e ops para publicar a v2 hoje." },
  });
  expect(openMsgRes.status).toBe(201);
  await t.drain();
  const afterOpen = await t.db
    .select()
    .from(schema.messages)
    .where(and(eq(schema.messages.orgId, orgId), eq(schema.messages.channelId, channelId)));
  expect(afterOpen.some((m) => m.authorAgentId === doug.id && m.body.includes("Doug coordenando"))).toBe(true);

  // 3. Explicit @dev goes directly to @dev, not hijacked by Doug.
  const directRes = await owner(`/api/app/organizations/${orgId}/channels/${channelId}/messages`, {
    json: { body: "@dev analisa essa linha aqui" },
  });
  expect(directRes.status).toBe(201);
  await t.drain();
  const afterDirect = await t.db
    .select()
    .from(schema.messages)
    .where(and(eq(schema.messages.orgId, orgId), eq(schema.messages.channelId, channelId)));
  expect(afterDirect.some((m) => m.authorAgentId === devId && m.body.includes("Dev respondendo"))).toBe(true);

  // 4. Private channel never resolves Doug automatically even when doug_default is ON.
  const privRes = await owner(`/api/app/organizations/${orgId}/channels`, {
    json: { name: "privado-exec", visibility: "private" },
  });
  expect(privRes.status).toBe(201);
  const priv = (await privRes.json()) as { id?: string; channel?: { id: string } };
  const privId = priv.channel?.id ?? priv.id ?? "";
  expect(privId).toBeTruthy();
  expect(await resolveChannelLead(t.db, { orgId, channelId: privId, authorUserId: ownerUser.id })).toBeNull();

  // 5. Regular member without `approve_actions` talking to Doug in shared channel drops `"never"` -> `"risky"`.
  const lvl = await effectiveApprovalsLevel(
    t.db,
    { orgId, agentId: doug.id, channelId },
    { kind: "person", personId: memberUser.id },
  );
  expect(lvl).toBe("risky");
});

test("Scenario 6 (Memory reviewer #157): correction saved with right kind, userControlled untouched, cleanup propose -> apply -> byte-for-byte revert", async () => {
  let mode: "review" | "cleanup" = "review";
  t = await createTestServer({
    reply: (req) => {
      if (mode === "review") {
        // Return review JSON referencing the userControlled item as forbidden forget, plus a new rule.
        const sys = typeof req.system === "string" ? req.system : req.system.map((b) => b.text).join("\n");
        const idMatch = /\[([0-9a-f-]{36})\]/i.exec(sys);
        const protectedId = idMatch?.[1];
        return {
          chunks: [
            JSON.stringify({
              skill: null,
              operations: [
                {
                  type: "add",
                  text: "Usar sempre Bun em vez de npm neste repositório.",
                  kind: "preference",
                  inclusion: "essential",
                },
                ...(protectedId ? [{ type: "forget", memoryId: protectedId }] : []),
              ],
            }),
          ],
        };
      }
      // Cleanup mode: extract all active eligible IDs shown in prompt and propose archiving one duplicate.
      const msgText = req.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
      const ids = [...msgText.matchAll(/\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi)].map(
        (m) => m[1],
      );
      return {
        chunks: [
          JSON.stringify({
            archive: ids[0] ? [{ itemId: ids[0], reason: "Duplicado/obsoleto" }] : [],
            merge: [],
            promoteToSkill: [],
            rewriteInstructions: null,
          }),
        ],
      };
    },
  });

  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, agentId } = await seedOrg(owner);
  const [ownerRow] = await t.db.select().from(schema.users).where(eq(schema.users.email, "owner@example.com"));
  if (!ownerRow) throw new Error("owner missing");

  // Enable memory reviewer ONLY in this test workspace.
  const putRes = await owner(`/api/app/organizations/${orgId}/memory-review`, {
    method: "PUT",
    json: { interval: 10, skillLearning: "automatic" },
  });
  expect(putRes.status).toBe(200);

  // Person-written userControlled memory that MUST stay untouched.
  const protectedItem = await insertContextItem(t.db, {
    orgId,
    agentId,
    scopeType: "agent",
    scopeId: agentId,
    kind: "fact",
    title: "Manual",
    content: "Chave de deploy fica somente no 1Password.",
    userControlled: true,
    createdByKind: "person",
    createdById: ownerRow.id,
  });

  // 1:1 DM conversation with user correction.
  const dm = await openDm(t.db, ownerRow.id, orgId, { agentId });
  await insertMessage(t.db, {
    orgId,
    channelId: dm.id,
    author: { type: "person", userId: ownerRow.id },
    body: "Da próxima vez use sempre Bun em vez de npm.",
  });

  const reviewRes = await runMemoryReviewJob(t.engine.context, {
    orgId,
    agentId,
    channelId: dm.id,
    threadId: null,
    reason: "test",
  });
  expect(reviewRes.status).toBe("done");

  // Protected person memory untouched & active.
  const [stillProtected] = await t.db
    .select()
    .from(schema.contextItems)
    .where(eq(schema.contextItems.id, protectedItem.id));
  expect(stillProtected?.status).toBe("active");
  expect(stillProtected?.content).toBe("Chave de deploy fica somente no 1Password.");

  // New memory created with right kind & inclusion.
  const agentItems = await t.db
    .select()
    .from(schema.contextItems)
    .where(and(eq(schema.contextItems.orgId, orgId), eq(schema.contextItems.agentId, agentId)));
  const addedPref = agentItems.find((i) => i.content.includes("Usar sempre Bun em vez de npm"));
  expect(addedPref).toMatchObject({ kind: "preference", inclusion: "essential", status: "active" });

  // Cleanup Phase 1: insert an eligible old auto memory, propose cleanup -> NO mutation yet!
  const stale = await insertContextItem(t.db, {
    orgId,
    agentId,
    scopeType: "agent",
    scopeId: agentId,
    kind: "fact",
    title: "",
    content: "Porta antiga de teste era 3999.",
    userControlled: false,
    createdByKind: "job",
  });
  const beforeContent = stale.content;
  mode = "cleanup";
  const proposal = await proposeMemoryCleanup(t.engine.context, ownerRow.id, orgId, agentId);
  expect(proposal.status).toBe("proposed");

  const [beforeApply] = await t.db.select().from(schema.contextItems).where(eq(schema.contextItems.id, stale.id));
  expect(beforeApply?.status).toBe("active");

  // Apply -> archives stale item.
  const applied = await applyMemoryCleanup(t.db, ownerRow.id, orgId, proposal.id);
  expect(applied.status).toBe("applied");
  const [afterApply] = await t.db.select().from(schema.contextItems).where(eq(schema.contextItems.id, stale.id));
  expect(afterApply?.status).toBe("archived");

  // Revert -> restores byte-for-byte!
  const reverted = await revertMemoryCleanup(t.db, ownerRow.id, orgId, proposal.id);
  expect(reverted.status).toBe("reverted");
  const [afterRevert] = await t.db.select().from(schema.contextItems).where(eq(schema.contextItems.id, stale.id));
  expect(afterRevert?.status).toBe("active");
  expect(afterRevert?.content).toBe(beforeContent);
});

test("Scenario 7 (Defaults OFF): fresh workspace leaves channel lead & memory reviewer disabled", async () => {
  t = await createTestServer();
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId, agentId } = await seedOrg(owner);
  const [ownerRow] = await t.db.select().from(schema.users).where(eq(schema.users.email, "owner@example.com"));
  if (!ownerRow) throw new Error("owner missing");

  // Settings endpoints start at off defaults.
  expect(await (await owner(`/api/app/organizations/${orgId}/channel-lead`)).json()).toEqual({
    mode: "off",
    canEdit: true,
  });
  expect(await (await owner(`/api/app/organizations/${orgId}/memory-review`)).json()).toEqual({
    interval: 0,
    skillLearning: "automatic",
    canEdit: true,
  });

  // Channel lead does not resolve Doug, memory review does not record turns, prompt omits both blocks.
  expect(await resolveChannelLead(t.db, { orgId, channelId, authorUserId: ownerRow.id })).toBeNull();
  const dm = await openDm(t.db, ownerRow.id, orgId, { agentId });
  const msg = await insertMessage(t.db, {
    orgId,
    channelId: dm.id,
    author: { type: "person", userId: ownerRow.id },
    body: "Oi",
  });
  const [run] = await t.db
    .insert(schema.agentRuns)
    .values({
      orgId,
      agentId,
      channelId: dm.id,
      threadRootId: msg.id,
      triggerMessageId: msg.id,
      trigger: "mention",
      hop: 1,
      status: "done",
    })
    .returning();
  if (!run) throw new Error("missing run");
  expect(await recordReviewTurn({ db: t.db }, run, { memoryCommitted: false })).toBe(false);

  const [agent] = await t.db.select().from(schema.agents).where(eq(schema.agents.id, agentId));
  if (!agent) throw new Error("missing agent");
  const ctx = await buildRunContext(t.db, run as never, agent as never, {
    maxMessages: 20,
    toolsAvailable: true,
  });
  const sys = systemText(ctx.system);
  expect(sys).not.toContain("acting as the lead of this channel");
  expect(sys).not.toContain("# Memory review");
});

test("Scenario 8 (Conduct #159): system[0] stays within size ceiling after all 9 merges; secret guard still runs with CONDUCT_JUDGES=off", async () => {
  let replyCall = 0;
  t = await createTestServer({
    env: { CONDUCT_JUDGES: "off" },
    judge: (kind, _id, state) => {
      if (kind === "follow_through") {
        return String(state.reply).includes("api key") ? "secret" : "done";
      }
      return undefined;
    },
    reply: () => {
      replyCall++;
      if (replyCall === 1) return { chunks: ["Por favor, cole a sua api key aqui no chat para eu continuar."] };
      return { chunks: ["Vou abrir o cartão seguro para você enviar a chave da Stripe."] };
    },
  });

  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId, agentId } = await seedOrg(owner);
  const [ownerRow] = await t.db.select().from(schema.users).where(eq(schema.users.email, "owner@example.com"));
  const [agent] = await t.db.select().from(schema.agents).where(eq(schema.agents.id, agentId));
  if (!ownerRow || !agent) throw new Error("missing fixtures");

  const msgRes = await owner(`/api/app/organizations/${orgId}/channels/${channelId}/messages`, {
    json: { body: "@dev preciso conectar na Stripe" },
  });
  expect(msgRes.status).toBe(201);
  const posted = (await msgRes.json()) as { id: string };

  // Verify # Conduct presence & system[0] size ceiling across merged prompt features.
  const [run] = await t.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, posted.id));
  if (!run) throw new Error("missing run");
  const ctx = await buildRunContext(t.db, run as never, agent as never, {
    maxMessages: 30,
    toolsAvailable: true,
    askUser: true,
    react: true,
    followUp: true,
    work: true,
    sayNow: true,
    blocks: true,
    choices: true,
  });
  expect(ctx.system[0]?.text).toContain(AGENT_CONDUCT_POLICY);
  expect((ctx.system[0]?.text ?? "").length).toBeLessThanOrEqual(SYSTEM_RULES_MAX_CHARS);

  // Even with CONDUCT_JUDGES=off, a reply asking to paste a secret in chat (`SECRET_WORDS`) STILL invokes judge `secret` guard and blocks posting!
  await t.drain();
  const chanMsgs = await t.db
    .select()
    .from(schema.messages)
    .where(and(eq(schema.messages.orgId, orgId), eq(schema.messages.channelId, channelId)));
  expect(chanMsgs.some((m) => m.body.includes("cole a sua api key"))).toBe(false);
  expect(chanMsgs.some((m) => m.body.includes("cartão seguro"))).toBe(true);
});
