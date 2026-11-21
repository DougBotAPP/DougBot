// DEMO ONLY: fictional data for screenshots of the glass redesign (docs/adr/doug-0055-redesign-vidro.md), so the
// running app can be shot in the same states its approved mockups show. Never run it against a real workspace.
//
// It adds, to the demo workspace "Estúdio Farol" (Ana Ribeiro and her agents):
//   1. Doug's DM with Ana: his approvals card, her answer, his reply and a run still at work with its steps;
//   2. what waits on Ana in Decisões: three approvals and a request to connect Gmail;
//   3. two client change requests at the approval portal (Ipê and Vento Sul);
//   4. Café Aurora's schedule: three weeks of cards;
//   5. a video review, "Vista Mar", version 3, with a resolved comment and a client's one.
//
// Run with the server stopped, or on a copy of its database (PGlite is one process):
//   bun --env-file=<env with DATABASE_URL, PUBLIC_URL, AGENTES_SECRET> scripts/vidro-demo-seed.ts
// Platform files must be in Postgres (no FILES_DIR), as in the demo. ffmpeg makes the pictures and the video.
// Run again, it skips what it already made (found by its title).
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryPubSub, createPostgresBlobStore, singleStoreResolver } from "@dougbot/adapters";
import { and, createDatabase, eq, inArray, schema, sql } from "@dougbot/db";
import {
  APPROVAL_DETAIL_CHARS,
  APPROVALS_CARD,
  actionHash,
  addReviewNote,
  addRunStep,
  bodyCode,
  CONNECT_APP_CARD,
  catalogConnector,
  clientDecision,
  createEmbeddedApprovalPortal,
  createFileArtifact,
  highRisk,
  insertMessage,
  memberIdsByName,
  notifiedIds,
  notify,
  notifyApproval,
  openPersonAgentDm,
  postPauseCards,
  sendForReview,
  syncPortalTasks,
} from "@dougbot/engine";

const ORG_ID = "2c1f5343-c08a-45d8-a187-2d03207624db";
const PERSON_NAME = "Ana Ribeiro";
/** Demo only: what waits stays put for a month, so a later server's sweeps (expiry, stale runs) leave it alone. */
const KEEP_MS = 30 * 24 * 3600_000;
const MIN = 60_000;

const handle = createDatabase({ url: process.env.DATABASE_URL ?? "", poolMax: 1 });
const db = handle.db;
await handle.ping();
if (process.env.FILES_DIR) throw new Error("this demo seed writes files to Postgres: unset FILES_DIR");
const platform = createPostgresBlobStore(db);
const pubsub = createMemoryPubSub();
const artifacts = { db, blobs: singleStoreResolver(platform), pubsub };
const portal = createEmbeddedApprovalPortal({
  db,
  blobs: platform,
  publicUrl: process.env.PUBLIC_URL ?? "http://localhost:3000",
  secret: process.env.AGENTES_SECRET ?? "",
});

// ── Who and where (demo workspace) ──────────────────────────────────────────────────────────────────────────────────

const [ana] = await db
  .select({ id: schema.users.id })
  .from(schema.users)
  .innerJoin(schema.organizationMembers, eq(schema.organizationMembers.userId, schema.users.id))
  .where(and(eq(schema.organizationMembers.orgId, ORG_ID), eq(schema.users.name, PERSON_NAME)));
if (!ana) throw new Error(`no ${PERSON_NAME} in the demo workspace`);
const anaId = ana.id;

const agentRows = await db
  .select({ id: schema.agents.id, handle: schema.agents.handle })
  .from(schema.agents)
  .where(eq(schema.agents.orgId, ORG_ID));
const agentId = (h: string) => {
  const found = agentRows.find((a) => a.handle === h);
  if (!found) throw new Error(`no agent @${h} in the demo workspace`);
  return found.id;
};
const doug = agentId("doug");
const rosa = agentId("rosa");
const sony = agentId("sony");
const kiara = agentId("kiara");
const junin = agentId("junin");

const channelRows = await db
  .select({ id: schema.channels.id, name: schema.channels.name })
  .from(schema.channels)
  .where(and(eq(schema.channels.orgId, ORG_ID), eq(schema.channels.kind, "channel")));
const channelId = (name: string) => {
  const found = channelRows.find((c) => c.name === name);
  if (!found) throw new Error(`no #${name} in the demo workspace`);
  return found.id;
};
const cafe = channelId("cafe-aurora");
const ipe = channelId("ipe-invest");
const ventoSul = channelId("vento-sul");

const ago = (ms: number) => new Date(Date.now() - ms);
const created: Record<string, unknown> = {};

/** Every message this seed writes, so none of them is routed to an agent afterwards (`unrouted`). */
const written: string[] = [];
/** Demo only: `insertMessage`, keeping the message's id for `unrouted`. */
async function say(input: Omit<Parameters<typeof insertMessage>[1], "orgId">) {
  const message = await insertMessage(db, { orgId: ORG_ID, ...input });
  written.push(message.id);
  return message;
}

// ── Pictures and the video (demo only, drawn by ffmpeg) ─────────────────────────────────────────────────────────────

const work = mkdtempSync(join(tmpdir(), "vidro-demo-"));
function ffmpeg(name: string, args: string[]) {
  const out = join(work, name);
  const run = Bun.spawnSync(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", ...args, out]);
  if (run.exitCode !== 0) throw new Error(`ffmpeg failed for ${name}: ${run.stderr.toString()}`);
  return new Uint8Array(readFileSync(out));
}
/** A still picture: a soft gradient in the piece's colours. */
const picture = (name: string, colors: string[], radial = false) =>
  ffmpeg(name, [
    "-f",
    "lavfi",
    "-i",
    `gradients=s=1080x1350:${colors.map((c, i) => `c${i}=0x${c}`).join(":")}:nb_colors=${colors.length}:seed=7${radial ? ":type=radial" : ""}`,
    "-frames:v",
    "1",
  ]);
const cacauPng = picture("cacau-e-canela.png", ["2b150b", "9a5b32", "d9a066"], true);
const dezembroPng = picture("carrossel-dezembro.png", ["e9d5b9", "b98a62", "6f4a30"]);
const cdbPng = picture("o-que-e-cdb.png", ["0f3d3e", "2f7d6d", "9fd3b8"]);
const torraPng = picture("bastidores-da-torra-v2.png", ["3a2416", "c08a55", "f3e2c7"]);
/** "Vista Mar": 48 silent seconds of moving sea colours, vertical like a reel. */
const vistaMarMp4 = ffmpeg("vista-mar.mp4", [
  "-f",
  "lavfi",
  "-i",
  "gradients=s=360x640:r=12:c0=0x0b3954:c1=0x7fb7be:c2=0xe8d5b5:nb_colors=3:speed=0.02:d=48",
  "-c:v",
  "libx264",
  "-preset",
  "veryfast",
  "-crf",
  "34",
  "-pix_fmt",
  "yuv420p",
  "-an",
  "-movflags",
  "+faststart",
]);

// ── 2. Decisões: approvals waiting on Ana ───────────────────────────────────────────────────────────────────────────

/**
 * Demo only: an agent asked Ana for something in a client's group and waits on her. Ana's request, the agent's run
 * waiting for approval, the approval row with the Tool Gateway's own columns, its steps, then the card and Ana's
 * notification through the engine (`postPauseCards`, `notifyApproval`). The right hand's digest of approvals is not
 * queued, so Doug's DM keeps the single card the mock shows.
 */
async function askApproval(input: {
  agent: string;
  channel: string;
  ask: string;
  tool: string;
  scope: string;
  title: string;
  detail: string;
  why: string;
  params: (runId: string) => Promise<Record<string, unknown>>;
  minutesAgo: number;
}) {
  const [already] = await db
    .select()
    .from(schema.approvals)
    .where(
      and(
        eq(schema.approvals.orgId, ORG_ID),
        eq(schema.approvals.title, input.title),
        eq(schema.approvals.status, "pending"),
      ),
    );
  if (already) return already;
  const trigger = await say({
    channelId: input.channel,
    author: { type: "person", userId: anaId },
    body: input.ask,
    createdAt: ago(input.minutesAgo * MIN),
  });
  const [run] = await db
    .insert(schema.agentRuns)
    .values({
      orgId: ORG_ID,
      agentId: input.agent,
      channelId: input.channel,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
      trigger: "mention",
      hop: 0,
      status: "waiting_approval",
      startedAt: ago((input.minutesAgo - 1) * MIN),
    })
    .returning();
  if (!run) throw new Error("run not inserted");
  const params = await input.params(run.id);
  const toolUseId = `toolu_demo_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
  const [approval] = await db
    .insert(schema.approvals)
    .values({
      orgId: ORG_ID,
      runId: run.id,
      agentId: input.agent,
      channelId: input.channel,
      threadRootId: trigger.id,
      toolUseId,
      tool: input.tool,
      scope: input.scope,
      connectionId: null,
      params,
      actionHash: actionHash({ tool: input.tool, scope: input.scope, connectionId: null, params }),
      title: input.title,
      detail: input.detail.slice(0, APPROVAL_DETAIL_CHARS),
      why: input.why,
      ownerUserId: anaId,
      requestedByUserId: anaId,
      highRisk: highRisk(input.tool, input.scope),
      expiresAt: new Date(Date.now() + KEEP_MS),
    })
    .returning();
  if (!approval) throw new Error("approval not inserted");
  await addRunStep(db, run, "tool_call", { toolUseId, name: input.tool, input: params, detail: input.detail });
  await addRunStep(db, run, "approval", { approvalId: approval.id, toolUseId, title: approval.title });
  const posted = await db.transaction((tx) =>
    postPauseCards(tx, run, { approvals: [approval], questions: [], secretRequestIds: [] }),
  );
  written.push(...posted.messages.map((m) => m.id));
  const linked = posted.approvals[0] ?? approval;
  await notifyApproval({ db, pubsub }, linked, await notifiedIds(db, linked));
  return linked;
}

/** Demo only: a picture the agent made, saved where it works (a file of that conversation). */
async function agentPicture(agent: string, channel: string, runId: string | null, name: string, bytes: Uint8Array) {
  const file = await createFileArtifact(
    artifacts,
    { type: "agent", agentId: agent, channelId: channel, threadId: null, runId },
    ORG_ID,
    { title: name.replace(/\.[a-z0-9]+$/, ""), name, contentType: "image/png", bytes },
  );
  return file.id;
}

let cacauApproval: typeof schema.approvals.$inferSelect | null = null;

async function seedDecisions() {
  const tomorrow10 = new Date();
  tomorrow10.setUTCDate(tomorrow10.getUTCDate() + 1);
  tomorrow10.setUTCHours(13, 0, 0, 0);
  cacauApproval = await askApproval({
    agent: rosa,
    channel: cafe,
    ask: "@rosa fecha a capa do Cacau e canela e deixa agendado pra amanhã às 10h no Instagram do Café Aurora.",
    tool: "instagram_scheduler",
    scope: "instagram:write",
    title: "Post “Cacau e canela”",
    detail: "Instagram do Café Aurora · amanhã 10h",
    why: "Capa pronta e legenda revisada: agendo o post do Café Aurora para amanhã às 10h.",
    params: async (runId) => ({
      account: "@cafeaurora",
      type: "image",
      title: "Cacau e canela",
      caption: "Notas de cacau e canela no blend da semana. Vem provar.",
      publish_at: tomorrow10.toISOString(),
      artifact_ids: [await agentPicture(rosa, cafe, runId, "cacau-e-canela.png", cacauPng)],
    }),
    minutesAgo: 9 * 60,
  });
  const ads = await askApproval({
    agent: junin,
    channel: ipe,
    ask: "@junin testa um impulsionamento pequeno no post de renda fixa da Ipê.",
    tool: "meta_ads_budget",
    scope: "ads:spend",
    title: "R$ 40 em anúncio",
    detail: "Ipê Investimentos · teste de 3 dias",
    why: "Teste de 3 dias no post de renda fixa, R$ 40 no total, para ver o custo por clique antes de investir mais.",
    params: async () => ({ account: "Ipê Investimentos", post: "Renda fixa é estratégia", amount_brl: 40, days: 3 }),
    minutesAgo: 3 * 60,
  });
  const carrossel = await askApproval({
    agent: rosa,
    channel: ipe,
    ask: "@rosa fecha o carrossel de dezembro da Ipê.",
    tool: "portal_delivery",
    scope: "portal:write",
    title: "Carrossel de dezembro",
    detail: "Ipê Investimentos · pronto para o cliente",
    why: "Os seis slides estão prontos: mando ao portal para a Ipê aprovar.",
    params: async (runId) => ({
      client: "ipe",
      type: "carousel",
      title: "Carrossel de dezembro",
      artifact_ids: [await agentPicture(rosa, ipe, runId, "carrossel-dezembro.png", dezembroPng)],
    }),
    minutesAgo: 2 * 60,
  });
  created.approvals = {
    [cacauApproval.title]: cacauApproval.id,
    [ads.title]: ads.id,
    [carrossel.title]: carrossel.id,
  };
}

// ── 1. Doug's DM with Ana and his run at work ───────────────────────────────────────────────────────────────────────

/**
 * Demo only: the mock's exchange in Doug's DM. His first message is the right hand's approvals card (`offer_approvals`'
 * own meta) with Rosa's post on it; Ana answers; his run is still at work, with two calls done and one running. The run
 * is inserted as the dispatcher would, with its heartbeat a month ahead: this demo has no worker for it, and the
 * stale-run sweep (`recovery.ts`) would otherwise end it as interrupted.
 */
async function seedDougDm() {
  const dm = await openPersonAgentDm(db, ORG_ID, anaId, doug);
  const ask = "Pode. E monta o relatório da semana pros 3 clientes?";
  const [said] = await db
    .select({ id: schema.messages.id })
    .from(schema.messages)
    .where(and(eq(schema.messages.orgId, ORG_ID), eq(schema.messages.channelId, dm.id), eq(schema.messages.body, ask)));
  if (said) {
    created.dougDm = { channelId: dm.id, skipped: true };
    return;
  }
  if (!cacauApproval) throw new Error("the post's approval comes first");
  const card = await say({
    channelId: dm.id,
    author: { type: "agent", agentId: doug, runId: null, hop: 0, stretchId: null },
    body: "Approvals waiting: 1",
    meta: {
      ...bodyCode(APPROVALS_CARD),
      actionCard: {
        kind: "approvals",
        forUserId: anaId,
        params: {
          approvalIds: [cacauApproval.id],
          why: "Bom dia, Ana. Enquanto você dormia a Rosa fez as capas do Café Aurora e a Kiara montou 6 cobranças. Só preciso de um ok seu:",
        },
      },
    },
    createdAt: ago(40 * MIN),
  });
  const trigger = await say({
    channelId: dm.id,
    author: { type: "person", userId: anaId },
    body: ask,
    createdAt: ago(6.5 * MIN),
  });
  const [run] = await db
    .insert(schema.agentRuns)
    .values({
      orgId: ORG_ID,
      agentId: doug,
      channelId: dm.id,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
      trigger: "dm",
      hop: 0,
      status: "running",
      startedAt: ago(6 * MIN),
      // Demo only: a month ahead, so no sweep takes the run while the screenshots are made.
      heartbeatAt: new Date(Date.now() + KEEP_MS),
      workingSince: ago(2 * MIN),
    })
    .returning();
  if (!run) throw new Error("run not inserted");
  const reply = await say({
    channelId: dm.id,
    author: { type: "agent", agentId: doug, runId: run.id, hop: 0 },
    body: "Deixa comigo. Te mostro antes de mandar.",
    createdAt: ago(5.5 * MIN),
  });
  // Its calls as the Tool Gateway records them (`tool_call` / `tool_result`), dated as they happened.
  const calls = [
    {
      name: "instagram_list_posts",
      input: { accounts: ["@cafeaurora", "@ventosulimoveis", "@ipeinvest"], period: "week" },
      connector: "Instagram",
      service: "instagram",
      detail: "18 posts em 3 contas",
      at: 5 * MIN,
      result: { at: 4.5 * MIN, content: "18 posts this week across 3 accounts." },
    },
    {
      name: "portal_board",
      input: {},
      builtIn: true,
      detail: "94% de primeira",
      at: 4 * MIN,
      result: { at: 3 * MIN, content: "17 of 18 posts approved at the first version." },
    },
    {
      name: "googlesheets_create_spreadsheet",
      input: { title: "Relatório da semana" },
      connector: "Planilhas Google",
      service: "googlesheets",
      detail: "Montando a planilha",
      at: 2 * MIN,
      result: null,
    },
  ];
  for (const [i, call] of calls.entries()) {
    const toolUseId = `toolu_demo_report_${i + 1}`;
    await addRunStep(db, run, "tool_call", {
      toolUseId,
      name: call.name,
      input: call.input,
      detail: call.detail,
      ...(call.builtIn ? { builtIn: true } : {}),
      ...(call.connector ? { connector: call.connector } : {}),
      ...(call.service ? { service: call.service } : {}),
    });
    await dateLastStep(run.id, ago(call.at));
    if (call.result) {
      await addRunStep(db, run, "tool_result", {
        toolUseId,
        name: call.name,
        isError: false,
        content: call.result.content,
        ...(call.connector ? { external: true } : {}),
      });
      await dateLastStep(run.id, ago(call.result.at));
    }
  }
  // Its own status line, as `set_status` writes it.
  await db
    .update(schema.agents)
    .set({
      statusSource: "self",
      statusText: "montando o relatório da semana",
      statusEmoji: null,
      statusBusy: false,
      statusRunId: run.id,
      statusUntil: null,
      statusKind: null,
      statusSubject: null,
      statusAt: ago(5 * MIN),
    })
    .where(and(eq(schema.agents.orgId, ORG_ID), eq(schema.agents.id, doug)));
  created.dougDm = { channelId: dm.id, card: card.id, ask: trigger.id, reply: reply.id, runId: run.id };
}

/** Demo only: the run's newest step gets the time it happened (`addRunStep` stamps now). */
async function dateLastStep(runId: string, at: Date) {
  await db.execute(sql`update ${schema.agentRunSteps} set created_at = ${at.toISOString()}::timestamptz
    where run_id = ${runId}::uuid and seq = (select max(seq) from ${schema.agentRunSteps} where run_id = ${runId}::uuid)`);
}

// ── 2. Decisões: Kiara asks for Gmail ───────────────────────────────────────────────────────────────────────────────

/**
 * Demo only: Kiara's request to connect Gmail in her DM with Ana, as `request_connection` writes it (the request row,
 * the Connect card) and the waiting notice to the person asked (`admin_ask`, reason `connector`). Ana owns the
 * workspace, so the real tool would ask nobody else and leave no notice; here she is the one asked, so the request
 * shows in Decisões as the mock has it. Its expiry job is not queued: the request waits as long as the demo does.
 */
async function seedGmailRequest() {
  const service = catalogConnector("gmail") ?? { id: "gmail", label: "Gmail" };
  const [open] = await db
    .select({ id: schema.connectionRequests.id })
    .from(schema.connectionRequests)
    .where(
      and(
        eq(schema.connectionRequests.orgId, ORG_ID),
        eq(schema.connectionRequests.agentId, kiara),
        eq(schema.connectionRequests.service, service.id),
        eq(schema.connectionRequests.state, "waiting"),
      ),
    );
  if (open) {
    created.gmailRequest = { id: open.id, skipped: true };
    return;
  }
  const dm = await openPersonAgentDm(db, ORG_ID, anaId, kiara);
  const trigger = await say({
    channelId: dm.id,
    author: { type: "person", userId: anaId },
    body: "Kiara, monta as cobranças de novembro dos clientes e manda hoje?",
    createdAt: ago(11 * 60 * MIN),
  });
  const [run] = await db
    .insert(schema.agentRuns)
    .values({
      orgId: ORG_ID,
      agentId: kiara,
      channelId: dm.id,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
      trigger: "dm",
      hop: 0,
      status: "waiting_input",
      startedAt: ago((11 * 60 - 1) * MIN),
    })
    .returning();
  if (!run) throw new Error("run not inserted");
  const author = { type: "agent" as const, agentId: kiara, runId: run.id, hop: 0 };
  await say({
    channelId: dm.id,
    author,
    body: "Montei as 6 cobranças de novembro. Para mandar pelo seu e-mail, preciso que você conecte o Gmail.",
  });
  const id = Bun.randomUUIDv7();
  const until = new Date(Date.now() + KEEP_MS);
  const why = "6 cobranças esperando para sair";
  const next = "Mando as 6 cobranças de novembro pelo seu Gmail e te aviso quando saírem.";
  const request = {
    id,
    agentId: kiara,
    runId: run.id,
    state: "waiting",
    askedUserIds: [anaId],
    until: until.toISOString(),
  };
  await db.insert(schema.connectionRequests).values({
    id,
    orgId: ORG_ID,
    agentId: kiara,
    runId: run.id,
    channelId: dm.id,
    threadId: null,
    requestedForUserId: anaId,
    service: service.id,
    label: service.label,
    why,
    nextStep: next,
    askedUserIds: [anaId],
    expiresAt: until,
  });
  const card = await say({
    channelId: dm.id,
    author,
    body: `Connect ${service.label}: ${why}`,
    meta: {
      ...bodyCode(CONNECT_APP_CARD, { name: service.label }),
      actionCard: { kind: "connect_app", forUserId: anaId, params: { connector: service.id, why, request } },
    },
  });
  await db
    .update(schema.connectionRequests)
    .set({ messageId: card.id })
    .where(and(eq(schema.connectionRequests.orgId, ORG_ID), eq(schema.connectionRequests.id, id)));
  // The call that asked, as the Tool Gateway records it.
  await addRunStep(db, run, "tool_call", {
    toolUseId: "toolu_demo_gmail",
    name: "request_connection",
    input: { service: service.id, why, next },
    builtIn: true,
    detail: service.label,
  });
  await notify(
    { db, pubsub },
    {
      orgId: ORG_ID,
      userIds: [anaId],
      kind: "admin_ask",
      groupKey: `admin-ask:connector:${id}`,
      waiting: true,
      actor: { type: "agent", id: kiara },
      source: { channelId: dm.id, messageId: card.id, agentId: kiara, userId: anaId, runId: run.id },
      latest: { reason: "connector", title: service.label, text: why },
    },
  );
  created.gmailRequest = { id, channelId: dm.id, card: card.id, runId: run.id };
}

// ── 3. The clients' change requests ─────────────────────────────────────────────────────────────────────────────────

/** Demo only: the portal post titled so for that client, if it is there. */
async function postNamed(client: string, title: string) {
  const [post] = await db
    .select()
    .from(schema.portalPosts)
    .where(
      and(
        eq(schema.portalPosts.orgId, ORG_ID),
        eq(schema.portalPosts.client, client),
        eq(schema.portalPosts.title, title),
      ),
    );
  return post ?? null;
}

/**
 * Demo only: a post goes to the client (the portal's own upload and send), and the client sends it back with words
 * (`clientDecision`, as the client's page does). The note is then dated `minutesAgo`, when the mock says it came.
 */
async function sentBack(input: {
  client: string;
  title: string;
  type: "carousel" | "reel";
  files: { name: string; bytes: Uint8Array }[];
  card?: string;
  note: string;
  atSeconds?: number;
  by: string;
  minutesAgo: number;
}) {
  const before = await postNamed(input.client, input.title);
  if (before) return { postId: before.id, skipped: true };
  const uploads = [];
  for (const f of input.files) uploads.push(await portal.upload(f.name, f.bytes));
  const job = await portal.send({
    client: input.client,
    type: input.type,
    files: uploads,
    title: input.title,
    ...(input.card ? { card: input.card } : {}),
    key: `demo:${input.client}:${input.title}`,
    by: `user:${anaId}`,
  });
  if (!job.item) throw new Error(`the send of ${input.title} made no post`);
  await clientDecision(
    { db },
    { orgId: ORG_ID, client: input.client },
    { postId: job.item, decision: "adjust", text: input.note, atSeconds: input.atSeconds ?? null, by: input.by },
  );
  const at = ago(input.minutesAgo * MIN);
  await db
    .update(schema.portalPostNotes)
    .set({ at })
    .where(and(eq(schema.portalPostNotes.orgId, ORG_ID), eq(schema.portalPostNotes.postId, job.item)));
  // Sent a little before the client answered, and answered at `at`: dated so, as the portal would have them.
  await db
    .update(schema.portalPosts)
    .set({ createdAt: ago((input.minutesAgo + 30) * MIN), updatedAt: at })
    .where(eq(schema.portalPosts.id, job.item));
  return { postId: job.item };
}

let vistaMarNoteId: string | null = null;

async function seedClientChanges() {
  // The demo's older change request (Café Aurora, "Bastidores da torra") gets its next version, as the team would
  // answer it (`newVersion`): Decisões then lists the two requests the mock shows.
  const torra = await postNamed("aurora", "Bastidores da torra");
  if (torra && (torra.status === "adjust_requested" || torra.status === "adjusting")) {
    const upload = await portal.upload("bastidores-da-torra-v2.png", torraPng);
    await portal.newVersion("aurora", torra.id, {
      files: [upload],
      note: "Foto da torra trocada por uma com mais luz.",
      key: `demo:aurora:${torra.id}:v2`,
      by: `user:${anaId}`,
    });
  }
  // Ipê's carousel, tied to its card on the schedule (a carousel, as its name says).
  const [cdbCard] = await db
    .select({ id: schema.portalCards.id })
    .from(schema.portalCards)
    .where(
      and(
        eq(schema.portalCards.orgId, ORG_ID),
        eq(schema.portalCards.client, "ipe"),
        eq(schema.portalCards.title, "Carrossel: o que é CDB"),
      ),
    );
  if (cdbCard) await portal.updateCard(cdbCard.id, { type: "carousel" });
  const ipePost = await sentBack({
    client: "ipe",
    title: "O que é CDB",
    type: "carousel",
    files: [
      { name: "o-que-e-cdb-1.png", bytes: cdbPng },
      { name: "o-que-e-cdb-2.png", bytes: cdbPng },
      { name: "o-que-e-cdb-3.png", bytes: cdbPng },
    ],
    ...(cdbCard ? { card: cdbCard.id } : {}),
    note: "Pode ser num verde mais claro?",
    by: "Ipê Investimentos",
    minutesAgo: 60,
  });
  const ventoPost = await sentBack({
    client: "ventosul",
    title: "Vista Mar",
    type: "reel",
    files: [{ name: "vista-mar.mp4", bytes: vistaMarMp4 }],
    note: "Trocar a música do vídeo",
    atSeconds: 31,
    by: "Vento Sul Imóveis",
    minutesAgo: 3 * 60,
  });
  const [note] = await db
    .select({ id: schema.portalPostNotes.id })
    .from(schema.portalPostNotes)
    .where(and(eq(schema.portalPostNotes.orgId, ORG_ID), eq(schema.portalPostNotes.postId, ventoPost.postId)));
  vistaMarNoteId = note?.id ?? null;
  created.changeRequests = { ipe: ipePost, ventosul: ventoPost, auroraTorraAnswered: Boolean(torra) };
}

// ── 4. Café Aurora's schedule ───────────────────────────────────────────────────────────────────────────────────────

type Stage = "todo" | "doing" | "approval" | "adjusting" | "scheduled";
interface PlanCardSeed {
  week: number;
  title: string;
  type: "reel" | "carousel" | "story";
  stage: Stage;
  day: number;
  who: "Rosa" | "Sony";
  labels?: string[];
  comments?: string[];
  checklist?: [string, boolean][];
}

/** The mock's cards, week by week (December). */
const PLAN: PlanCardSeed[] = [
  {
    week: 1,
    title: "Notas de cacau & canela",
    type: "reel",
    stage: "approval",
    day: 3,
    who: "Rosa",
    comments: ["Capa com a xícara de lado, como a de outubro.", "Feito: subi a versão com a capa nova."],
    checklist: [
      ["Capa", true],
      ["Legenda", true],
      ["Música", false],
    ],
  },
  {
    week: 1,
    title: "5 jeitos de pedir seu café",
    type: "carousel",
    stage: "doing",
    day: 5,
    who: "Rosa",
    checklist: [
      ["Roteiro dos 5 slides", true],
      ["Fotos da loja", false],
      ["Arte final", false],
      ["Legenda", false],
    ],
  },
  { week: 1, title: "Bastidores da loja 3", type: "story", stage: "todo", day: 6, who: "Sony" },
  {
    week: 1,
    title: "Lançamento do panetone",
    type: "reel",
    stage: "scheduled",
    day: 7,
    who: "Sony",
    labels: ["Impulsionar"],
    comments: [
      "Corte de 30 s com o panetone abrindo no começo.",
      "Cliente aprovou de primeira.",
      "Agendado para as 10h do dia 7.",
      "Impulsionar por 3 dias depois de postar.",
    ],
  },
  {
    week: 2,
    title: "Natal no Café Aurora",
    type: "carousel",
    stage: "adjusting",
    day: 10,
    who: "Rosa",
    comments: ["Trocar o vermelho pelo dourado da marca."],
  },
  { week: 2, title: "Enquete: qual sabor?", type: "story", stage: "todo", day: 12, who: "Rosa" },
  { week: 2, title: "Receita de chocolate quente", type: "reel", stage: "todo", day: 13, who: "Sony" },
  { week: 3, title: "Presentes de Natal", type: "carousel", stage: "todo", day: 17, who: "Rosa" },
  { week: 3, title: "Fim de ano na loja", type: "reel", stage: "todo", day: 20, who: "Sony" },
];
const WEEKS = ["Semana 1", "Semana 2", "Semana 3"];

/**
 * Demo only: Café Aurora's lists, label and cards through the portal's own functions (`createList`, `createLabel`,
 * `createCard`, `comment`). A card past the team's stages became a post: sent (Para aprovação), sent and taken back by
 * the team to adjust (Em ajuste), or sent, approved by the client and scheduled (Agendado).
 */
async function seedSchedule() {
  const now = new Date();
  // The coming December (this year's until it ends).
  const year = now.getUTCFullYear();
  const date = (day: number) => `${year}-12-${String(day).padStart(2, "0")}`;
  const lists = [];
  for (const name of WEEKS) lists.push(await portal.createList("aurora", name, "plan"));
  const labels = await portal.labels();
  const boost = labels.find((l) => l.name === "Impulsionar") ?? (await portal.createLabel("Impulsionar", "green"));
  const existing = new Set((await portal.cards("aurora")).map((c) => c.title));
  const [rosaMember, sonyMember] = await memberIdsByName(db, ORG_ID, ["rosa", "sony"]);
  const made: Record<string, string> = {};
  for (const seed of PLAN) {
    if (existing.has(seed.title)) continue;
    const member = seed.who === "Rosa" ? rosaMember : sonyMember;
    const card = await portal.createCard("aurora", {
      title: seed.title,
      type: seed.type,
      state: seed.stage === "todo" ? "todo" : "doing",
      date: date(seed.day),
      list: lists[seed.week - 1]?.id ?? null,
      members: member ? [member] : [],
      labels: (seed.labels ?? []).map((name) => (name === boost.name ? boost.id : name)),
      checklist: (seed.checklist ?? []).map(([text, done]) => ({ id: crypto.randomUUID(), text, done })),
    });
    for (const [i, text] of (seed.comments ?? []).entries()) {
      await portal.comment(card.id, text, i % 2 === 0 ? anaId : `agent:${member}`);
    }
    if (seed.stage === "approval" || seed.stage === "adjusting" || seed.stage === "scheduled") {
      const files =
        seed.type === "reel"
          ? [await portal.upload(`${slug(seed.title)}.mp4`, vistaMarMp4)]
          : [await portal.upload(`${slug(seed.title)}-1.png`, dezembroPng)];
      const cover = seed.type === "reel" ? await portal.upload(`${slug(seed.title)}-capa.png`, cacauPng) : undefined;
      const job = await portal.send({
        client: "aurora",
        type: seed.type,
        files,
        ...(cover ? { cover } : {}),
        title: seed.title,
        card: card.id,
        key: `demo:aurora:${card.id}`,
        by: `user:${anaId}`,
      });
      if (!job.item) throw new Error(`the send of ${seed.title} made no post`);
      if (seed.stage === "adjusting") await portal.editItem("aurora", job.item, { status: "adjusting" });
      if (seed.stage === "scheduled") {
        await clientDecision(
          { db },
          { orgId: ORG_ID, client: "aurora" },
          { postId: job.item, decision: "approve", by: "Café Aurora" },
        );
        await portal.scheduleItem("aurora", job.item, `${date(seed.day)}T13:00:00.000Z`);
      }
    }
    made[seed.title] = card.id;
  }
  created.schedule = { lists: Object.fromEntries(lists.map((l) => [l.name, l.id])), cards: made };
  // Demo only: the portal's own pass that keeps tasks in step with cards, run here with nobody to tell (no pubsub, so
  // `announcePortalStages` is not reached). The cards get their tasks now, and a server started on this database later
  // finds nothing new to announce: no agent is started on a change and no notice lands in Doug's DM.
  const sync = await syncPortalTasks({ db, embedded: true }, portal, ORG_ID);
  created.portalSync = { tasksMade: sync.created, changesNotAnnounced: sync.changes.length };
}

const slug = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

// ── 5. Revisão: "Vista Mar", version 3 ──────────────────────────────────────────────────────────────────────────────

/**
 * Demo only: Sony sends "Vista Mar" for review three times (`sendForReview`, one file per version). Ana's comment on
 * version 2 ("Logo maior no começo", `addReviewNote`) went to Sony with that round, so version 3 answers it; the round's
 * decision itself is not replayed (it would start a run of Sony's that this demo can't serve): the note is only marked
 * sent. The client's comment on version 3 is written as `bringClientNotes` writes one from the portal.
 */
async function seedReview() {
  const [before] = await db
    .select({ id: schema.videoReviews.id })
    .from(schema.videoReviews)
    .where(and(eq(schema.videoReviews.orgId, ORG_ID), eq(schema.videoReviews.title, "Vista Mar")));
  if (before) {
    created.review = { id: before.id, skipped: true };
    return;
  }
  const trigger = await say({
    channelId: ventoSul,
    author: { type: "person", userId: anaId },
    body: "@sony monta o reels do Vista Mar, 48 s, com a logo no começo.",
    createdAt: ago(26 * 60 * MIN),
  });
  const deps = { db, pubsub, artifacts, engines: () => [], publicUrl: process.env.PUBLIC_URL ?? "" };
  const ctx = {
    orgId: ORG_ID,
    agentId: sony,
    runId: "",
    channelId: ventoSul,
    threadRootId: trigger.id,
    triggerMessageId: trigger.id,
  };
  const notes = ["Primeiro corte, 48 s.", "Cores do mar mais quentes e a cartela no fim.", "Logo maior no começo."];
  let reviewId: string | undefined;
  for (const [i, note] of notes.entries()) {
    const version = i + 1;
    const file = await createFileArtifact(
      artifacts,
      { type: "agent", agentId: sony, channelId: ventoSul, threadId: null, runId: null },
      ORG_ID,
      {
        title: `Vista Mar v${version}`,
        name: `vista-mar-v${version}.mp4`,
        contentType: "video/mp4",
        bytes: vistaMarMp4,
      },
    );
    const sent = await sendForReview(deps, ctx, {
      artifactId: file.id,
      title: "Vista Mar",
      client: "Vento Sul",
      note,
      ...(reviewId
        ? { reviewId }
        : { brief: "Reels de 48 s do lançamento Vista Mar: logo no começo, cartela no fim." }),
    });
    reviewId = sent.review.id;
    if (version === 2) {
      const asked = await addReviewNote({ db, pubsub }, anaId, ORG_ID, reviewId, {
        version: 2,
        atMs: 11_000,
        body: "Logo maior no começo",
      });
      await db
        .update(schema.videoReviewNotes)
        .set({ sentAt: ago(3.5 * 60 * MIN) })
        .where(eq(schema.videoReviewNotes.id, asked.id));
    }
  }
  if (!reviewId) throw new Error("no review made");
  await db.insert(schema.videoReviewNotes).values({
    orgId: ORG_ID,
    reviewId,
    version: 3,
    atMs: 31_000,
    page: null,
    x: null,
    y: null,
    body: "Trocar a música",
    attachments: [],
    authorName: "Cliente",
    externalId: `portal:${vistaMarNoteId ?? crypto.randomUUID()}`,
    fromClient: true,
    sentAt: ago(3 * 60 * MIN),
  });
  created.review = { id: reviewId, channelId: ventoSul };
}

/**
 * Demo only: the routing job of every message this seed wrote is marked done. They are fictional, and no agent in the
 * demo has an AI: a run started for one of them would fail and post its "no AI" card in the very conversations the
 * screenshots show. Their notification jobs stay queued.
 */
async function unrouted() {
  if (written.length === 0) return;
  await db.execute(sql`update ${schema.outbox} set status = 'done', completed_at = now()
    where org_id = ${ORG_ID}::uuid and kind = 'message.posted' and status = 'pending'
      and payload->>'messageId' in (${sql.join(
        written.map((id) => sql`${id}`),
        sql`, `,
      )})`);
}

/**
 * Demo only: the client's cards from before this seed that sit in no list go on a shelf of its materials ("Arquivo"),
 * so the Cronograma shows the mock's three weeks and nothing else; they stay one tab away (Materiais).
 */
async function shelveOlderCards() {
  const loose = await db
    .select({ id: schema.portalCards.id })
    .from(schema.portalCards)
    .where(
      and(
        eq(schema.portalCards.orgId, ORG_ID),
        eq(schema.portalCards.client, "aurora"),
        sql`${schema.portalCards.list} is null`,
      ),
    );
  if (loose.length === 0) return;
  const [shelf] =
    (await db
      .select({ id: schema.portalLists.id })
      .from(schema.portalLists)
      .where(
        and(
          eq(schema.portalLists.orgId, ORG_ID),
          eq(schema.portalLists.client, "aurora"),
          eq(schema.portalLists.kind, "materials"),
          eq(schema.portalLists.name, "Arquivo"),
        ),
      )) ?? [];
  const shelfId =
    shelf?.id ??
    (
      await db
        .insert(schema.portalLists)
        .values({ orgId: ORG_ID, client: "aurora", name: "Arquivo", kind: "materials", position: 0 })
        .returning({ id: schema.portalLists.id })
    )[0]?.id;
  if (!shelfId) return;
  await db
    .update(schema.portalCards)
    .set({ list: shelfId })
    .where(
      inArray(
        schema.portalCards.id,
        loose.map((c) => c.id),
      ),
    );
  created.shelved = loose.length;
}

/**
 * Demo only: Ana's conversation with the Doug starts a session ("Nova sessão", docs/adr/doug-0056-conversation-
 * sessions.md) just before this seed's exchange, so the screen shows the mock's conversation and not the demo's older
 * messages, which stay in "Sessões anteriores".
 */
async function freshDougSession() {
  const dm = await openPersonAgentDm(db, ORG_ID, anaId, doug);
  const [first] = await db
    .select({ at: schema.messages.createdAt })
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.orgId, ORG_ID),
        eq(schema.messages.channelId, dm.id),
        eq(schema.messages.body, "Approvals waiting: 1"),
      ),
    )
    .orderBy(schema.messages.createdAt)
    .limit(1);
  if (!first) return;
  const startedAt = new Date(first.at.getTime() - 1000);
  const [had] = await db
    .select({ id: schema.conversationSessions.id })
    .from(schema.conversationSessions)
    .where(and(eq(schema.conversationSessions.channelId, dm.id), eq(schema.conversationSessions.startedAt, startedAt)));
  if (had) return;
  await db
    .insert(schema.conversationSessions)
    .values({ id: crypto.randomUUID(), orgId: ORG_ID, channelId: dm.id, startedBy: anaId, startedAt });
  created.dougSession = startedAt.toISOString();
}

// ── Run (at the end of the file: the steps above use what the whole module declares) ────────────────────────────────

try {
  await seedDecisions();
  await seedDougDm();
  await freshDougSession();
  await seedGmailRequest();
  await seedClientChanges();
  await seedSchedule();
  await shelveOlderCards();
  await seedReview();
  await unrouted();
  console.log(JSON.stringify(created, null, 2));
} finally {
  rmSync(work, { recursive: true, force: true });
  await handle.close();
}
process.exit(0);
