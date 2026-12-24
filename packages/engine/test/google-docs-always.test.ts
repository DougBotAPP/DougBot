import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { type ComposioClient, channelTopic, createFakeComposioClient } from "@dougbot/adapters";
import { eq, schema, sql } from "@dougbot/db";
import {
  type Approval,
  approvalView,
  askGoogleDocPassage,
  CONNECTOR_ALL,
  completeOAuth,
  composioToolkitUrl,
  createComposioDocsToolSource,
  createNativeConnectorToolSource,
  createToolGateway,
  decideApproval,
  forgetDocsAccounts,
  googleDocByLink,
  googleDocPassages,
  googleDocRequests,
  googleDocView,
  googleFileEditRule,
  grantScopes,
  invokeWithChip,
  redoGoogleDocAction,
  runWhere,
  startOAuth,
  type ToolContext,
  type ToolSource,
  undoGoogleDocEdit,
} from "../src";
import { forgetDocReadings } from "../src/connectors/native/google/doc-readings";
import { applyRequests, type RawDocument, readDocument } from "../src/connectors/native/google/docs-plan";
import { toTurns } from "../src/context";
import { addMember, type Fixture, setup } from "./fixtures";
import { fakeDoc } from "./google-docs-fixtures";
import { runContext } from "./mail-fixtures";

/**
 * "Aprovar sempre neste documento" (docs/adr/doug-0233-google-docs-edits.md): one agent's edits of one document go in
 * without waiting, the same on the native connection and on Composio's.
 */

let f: Fixture;
afterEach(async () => {
  forgetDocsAccounts();
  forgetDocReadings();
  const cur = f;
  f = undefined as unknown as Fixture;
  await cur?.close();
});

const DOC = "1DocAbcdefghij";
const OTHER_DOC = "1DocZyxwvutsrq";
const link = (id: string) => `https://docs.google.com/document/d/${id}/edit?tab=t.0`;

/** Google's side: documents that change only through a batch at their current revision. */
function google() {
  const docs = new Map<string, { doc: RawDocument; revision: number }>();
  const set = (id: string, paragraphs: string[]) => {
    const revision = (docs.get(id)?.revision ?? 0) + 1;
    docs.set(id, { doc: fakeDoc(paragraphs, `rev-${revision}`, { documentId: id }) as RawDocument, revision });
  };
  set(DOC, ["Proposta", "Valor: R$ 10 mil por mês."]);
  set(OTHER_DOC, ["Contrato", "Valor: R$ 10 mil por mês."]);
  const pins: (string | undefined)[] = [];
  const batch = (id: string, requests: Record<string, unknown>[], pin: string | undefined) => {
    const now = docs.get(id);
    if (!now || pin !== now.doc.revisionId) return null;
    pins.push(pin);
    const text = applyRequests(readDocument(now.doc), requests)
      .filter((c) => c !== null)
      .join("");
    set(id, text.split("\n").slice(0, -1));
    return { documentId: id, replies: [], writeControl: { requiredRevisionId: docs.get(id)?.doc.revisionId } };
  };
  const text = (id: string) => readDocument(docs.get(id)?.doc as RawDocument).text;
  const revision = (id: string) => docs.get(id)?.doc.revisionId ?? "";
  return { get: (id: string) => docs.get(id)?.doc, set, batch, pins, text, revision };
}
type Google = ReturnType<typeof google>;

interface Way {
  source: ToolSource;
  connectionId: string;
  edit: string;
  undo: string;
  composio?: ComposioClient;
  native?: Parameters<typeof startOAuth>[0];
}

async function composioWay(g: Google): Promise<Way> {
  const client: ComposioClient = {
    ...createFakeComposioClient().client,
    executeTool: async (slug, _account, args) => {
      if (slug === "GOOGLEDOCS_GET_DOCUMENT_BY_ID") return g.get(String(args.id));
      const control = args.write_control as { requiredRevisionId?: string };
      return g.batch(String(args.document_id), args.requests as Record<string, unknown>[], control.requiredRevisionId);
    },
  };
  const id = crypto.randomUUID();
  await f.db.insert(schema.connectorConnections).values({
    id,
    orgId: f.org.id,
    connector: `custom:${id}`,
    label: "Google Docs (ana@acme.com)",
    serverUrl: composioToolkitUrl("googledocs"),
    authType: "oauth",
    toolPrefix: "gdocs",
    accountLabel: "ana@acme.com",
    composioAccountId: "ca_1",
  });
  await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: id, scope: CONNECTOR_ALL }]);
  const source = createComposioDocsToolSource({ composio: { client } });
  return { source, connectionId: id, edit: "gdocs_docs_edit", undo: "gdocs_docs_undo", composio: client };
}

async function nativeWay(g: Google): Promise<Way> {
  const scope = "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/drive";
  const http = (async (given: string | URL, init?: RequestInit) => {
    const url = String(given);
    if (url.startsWith("https://oauth2.googleapis.com/token"))
      return Response.json({ access_token: "ya29.x", refresh_token: "1//r", expires_in: 3600, scope });
    if (url.startsWith("https://www.googleapis.com/oauth2/v2/userinfo"))
      return Response.json({ id: "sub-ana", email: "ana@acme.com" });
    const id = /\/v1\/documents\/([^:?]+)/.exec(url)?.[1] ?? "";
    if (!url.includes(":batchUpdate")) return Response.json(g.get(id));
    const body = JSON.parse(String(init?.body));
    return Response.json(g.batch(id, body.requests, body.writeControl.requiredRevisionId));
  }) as unknown as typeof fetch;
  const deps = {
    db: f.db,
    keyWrappers: [f.keyWrapper],
    publicUrl: "https://chat.example.com",
    oauthApps: { "google-workspace": { clientId: "id", clientSecret: "secret", bundles: ["drive"] } },
    http,
  } as Parameters<typeof startOAuth>[0];
  const started = await startOAuth(deps, f.owner.id, f.org.id, "google-workspace", {
    returnTo: "/settings/connectors",
    bundles: ["drive"],
  });
  const state = new URL(started.authorizeUrl).searchParams.get("state") ?? "";
  const { connection } = await completeOAuth(deps, { id: f.owner.id }, { state, code: "code-1" });
  await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: connection.id, scope: CONNECTOR_ALL }]);
  const source = createNativeConnectorToolSource(deps);
  return { source, native: deps, connectionId: connection.id, edit: "google_docs_edit", undo: "google_docs_undo" };
}

let calls = 0;
const change = (g: Google, find: string, replace: string, doc = DOC) => ({
  // The bare id or the link, with any tab: the same document.
  document: calls % 2 ? doc : link(doc),
  revision_id: g.revision(doc),
  operations: [{ type: "replace_text", find, replace }],
  why: "A Ana pediu o novo valor.",
});

/** One call as a brain makes it, with its line and its cards. */
async function call(way: Way, ctx: ToolContext, name: string, input: Record<string, unknown>) {
  const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, ctx.runId));
  if (!run) throw new Error("no run");
  calls += 1;
  return invokeWithChip(
    {
      deps: { db: f.db, pubsub: f.pubsub },
      tools: createToolGateway({ sources: [way.source] }),
      ctx,
      where: runWhere(run),
      turnTools: null,
    },
    { id: `call-${calls}`, name, input },
  );
}

const asked = (out: Awaited<ReturnType<typeof call>>): Approval => {
  if (out.type !== "approval") throw new Error(`no card: ${JSON.stringify(out).slice(0, 400)}`);
  return out.approval;
};
const answered = (out: Awaited<ReturnType<typeof call>>) => {
  if (out.type !== "result") throw new Error(`it asked: ${out.type}`);
  return out;
};
const always = (id: string, by = f.owner.id) =>
  decideApproval({ db: f.db, pubsub: f.pubsub }, by, f.org.id, id, { decision: "approve", always: true });

describe.each([
  ["the native connection", nativeWay],
  ["Composio's", composioWay],
])("Aprovar sempre neste documento, on %s", (_name, connect) => {
  async function world() {
    f = await setup();
    const g = google();
    const way = await connect(g);
    return { g, way, ctx: await runContext(f) };
  }

  test("the workspace rule applies to the exact Docs file and stops after revocation", async () => {
    const { g, way, ctx } = await world();
    const configure = (enabled: boolean) =>
      googleFileEditRule(f.db, f.org.id, f.owner.id, f.general.id, "document", DOC, enabled);
    await configure(true);
    const out = answered(await call(way, ctx, way.edit, change(g, "R$ 10 mil", "R$ 15 mil")));
    expect(out.ran?.decidedByUserId).toBe(f.owner.id);
    expect(g.text(DOC)).toContain("R$ 15 mil");
    await configure(false);
    asked(await call(way, ctx, way.edit, change(g, "R$ 15 mil", "R$ 20 mil")));
  });

  test("kept on one card, the next edits of that document go in at once, with their card and the way back", async () => {
    const { g, way, ctx } = await world();
    const first = asked(await call(way, ctx, way.edit, change(g, "R$ 10 mil", "R$ 12 mil")));
    expect(approvalView(first).approveAlways).toEqual({ tool: "docs_edit", actions: [`google-doc:${DOC}`] });
    await always(first.id);

    const heard: { type: string; approval?: { id: string; status: string; ruleId: string | null } }[] = [];
    f.pubsub.subscribe(channelTopic(f.general.id), (e) => heard.push(e as (typeof heard)[number]));
    const before = g.revision(DOC);
    const out = answered(await call(way, ctx, way.edit, change(g, "R$ 10 mil", "R$ 15 mil")));
    expect(out.output.isError).toBeFalsy();
    expect(g.text(DOC)).toBe("Proposta\nValor: R$ 15 mil por mês.\n");
    // Pinned to the revision it was made on, as an approved one is.
    expect(g.pins).toEqual([before]);

    // This agent's alone, though an administrator said it: the whole file's rule is the panel's switch.
    expect(await f.db.select().from(schema.googleFileEditRules)).toHaveLength(0);
    const [rule] = await f.db.select().from(schema.approvalRules);
    expect(rule).toMatchObject({ agentId: f.agent.id, action: `google-doc:${DOC}` });
    const [row] = await f.db
      .select()
      .from(schema.approvals)
      .where(eq(schema.approvals.id, out.ran?.id ?? ""));
    expect(row).toMatchObject({ status: "approved", ruleId: rule?.id, decidedByUserId: f.owner.id });
    expect(row?.executedAt).not.toBeNull();
    expect(row?.preview?.changes.map((c) => [c.before.text, c.after.text])).toEqual([["R$ 10 mil", "R$ 15 mil"]]);
    // Its card is in the conversation, already approved, and nobody was asked.
    const [card] = await f.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, row?.messageId ?? ""));
    expect(card).toMatchObject({ channelId: f.general.id, authorAgentId: f.agent.id });
    expect(card?.meta).toMatchObject({ approvalId: row?.id, bodyCode: "approval_by_rule" });
    expect(heard).toContainEqual(
      expect.objectContaining({
        type: "approval.created",
        approval: expect.objectContaining({ id: row?.id, status: "approved", ruleId: rule?.id }),
      }),
    );
    const told = await f.db.select().from(schema.notifications);
    expect(told.filter((n) => JSON.stringify(n).includes(row?.id ?? "?"))).toHaveLength(0);
    const audits = await f.db.select().from(schema.auditLog);
    expect(audits.some((a) => JSON.stringify(a.details).includes(rule?.id ?? "?"))).toBe(true);

    if (way.composio) {
      const deps = { db: f.db, composio: { client: way.composio } };
      const who = { actorId: f.owner.id, orgId: f.org.id, approvalId: row?.id ?? "" };
      expect(await googleDocView(deps, who)).toMatchObject({ state: "applied", canUndo: true });
      await undoGoogleDocEdit(deps, who);
      expect(g.text(DOC)).toBe("Proposta\nValor: R$ 10 mil por mês.\n");
    }
  });

  test("Alterar trecho: the second occurrence alone, sent from the live reading and pinned through the gateway", async () => {
    const { g, way, ctx } = await world();
    const deps = {
      wakeWorkers: mock(() => {}),
      db: f.db,
      pubsub: f.pubsub,
      native: way.native,
      composio: way.composio ? { client: way.composio } : null,
    };
    const who = { orgId: f.org.id, actorId: f.owner.id };
    const place = { channelId: f.general.id, documentId: DOC };
    await always(asked(await call(way, ctx, way.edit, change(g, "Proposta", "Oferta"))).id);
    expect(await googleDocByLink(deps, who, { ...place, tabId: null })).toMatchObject({ documentId: DOC });
    const excerpt = "Mesmo texto\nMais uma linha";
    g.set(DOC, ["📌 Primeiro", excerpt, "Segundo", excerpt, "Fim"]);
    const live = await googleDocPassages(deps, who, place);
    const tab = live.tabs[0];
    const block = tab?.blocks[0];
    if (!tab || !block) throw new Error("Missing text");
    expect(live.agents.map((a) => a.id)).toEqual([f.agent.id]);
    const start = block.start + block.text.lastIndexOf(excerpt);
    const input = {
      start,
      end: start + excerpt.length,
      tabId: tab.id,
      revisionId: live.revisionId,
      connectionId: live.connectionId,
      agentId: f.agent.id,
      note: "Resuma",
    };
    await expect(askGoogleDocPassage(deps, who, place, { ...input, end: 99999 })).rejects.toMatchObject({
      code: "connector.excerpt_changed",
    });
    const { messageId } = await askGoogleDocPassage(deps, who, place, input);
    expect(deps.wakeWorkers).toHaveBeenCalledTimes(1);
    const [msg] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, messageId));
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, messageId));
    if (!msg || !run) throw new Error("Missing request");
    expect(msg.meta.googleDoc).toMatchObject({ ...input, excerpt });
    expect(JSON.stringify(toTurns([msg], f.agent.id, new Map(), msg.id))).toContain("Google Docs request");
    expect(JSON.stringify(toTurns([msg], f.agent.id, new Map(), ctx.triggerMessageId))).not.toContain(
      "Google Docs request",
    );
    const scoped = { ...ctx, runId: run.id, threadRootId: run.threadRootId, triggerMessageId: messageId };
    const update = change(g, excerpt, "Resumo");
    const out = answered(await call(way, scoped, way.edit, update));
    expect(out.output.isError).toBeFalsy();
    expect(g.text(DOC)).toBe(`📌 Primeiro\n${excerpt}\nSegundo\nResumo\nFim\n`);
    expect((await googleDocRequests(deps, who, place)).requests.flatMap((r) => r.actions)).toContainEqual(
      expect.objectContaining({ editId: out.output.data?.editId, state: "done" }),
    );
    await expect(askGoogleDocPassage(deps, who, place, input)).rejects.toMatchObject({
      code: "connector.excerpt_changed",
    });
    expect(answered(await call(way, scoped, way.edit, update)).output.isError).toBe(true);
    expect(g.pins).toEqual([live.revisionId]);

    // An alphabetically earlier agent joins, but the visible editor remains first.
    const [editor] = await f.db.select().from(schema.agents).where(eq(schema.agents.id, f.agent.id));
    if (!editor) throw new Error("Missing editor");
    const id = crypto.randomUUID();
    await f.db.insert(schema.agents).values({ ...editor, id, handle: "alice", name: "Aaa" });
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: place.channelId, agentId: id });
    expect((await googleDocPassages(deps, who, place)).agents.map((a) => a.id)).toEqual([f.agent.id]);
    await grantScopes(f.db, f.org.id, id, [{ connectionId: way.connectionId, scope: CONNECTOR_ALL }]);
    expect((await googleDocPassages(deps, who, place)).agents.map((a) => a.id)).toEqual([f.agent.id, id]);
  });

  test("Refazer binds the fresh excerpt to its own run and respects both approval choices", async () => {
    const { g, way, ctx } = await world();
    const deps = {
      wakeWorkers: mock(() => {}),
      db: f.db,
      pubsub: f.pubsub,
      native: way.native,
      composio: way.composio ? { client: way.composio } : null,
    };
    const who = { orgId: f.org.id, actorId: f.owner.id };
    const place = { channelId: f.general.id, documentId: DOC };
    await always(asked(await call(way, ctx, way.edit, change(g, "Proposta", "Oferta"))).id);
    const original = answered(await call(way, ctx, way.edit, change(g, "R$ 10 mil", "R$ 12 mil")));
    const editId = String(original.output.data?.editId);
    g.set(DOC, ["Proposta", "Valor: R$ 14 mil por mês."]);
    const { messageId } = await redoGoogleDocAction(deps, who, place, {
      editId,
      actionIndex: 0,
      note: "Aumente o valor",
    });
    expect(deps.wakeWorkers).toHaveBeenCalledTimes(1);
    const [msg] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, messageId));
    expect(msg?.meta.googleDoc).toMatchObject({
      agentId: f.agent.id,
      before: "R$ 10 mil",
      after: "R$ 12 mil",
      excerpt: "R$ 14 mil",
      originalRequest: "check the mail",
      revisionId: g.revision(DOC),
    });
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, messageId));
    if (!run) throw new Error("Missing panel run");
    expect(run).toMatchObject({ agentId: f.agent.id, channelId: f.general.id });
    const scoped = { ...ctx, runId: run.id, threadRootId: run.threadRootId, triggerMessageId: messageId };
    expect(answered(await call(way, scoped, way.undo, { edit_id: editId, why: "Undo" })).output.isError).toBe(true);
    expect(answered(await call(way, scoped, way.edit, change(g, "Proposta", "Unsafe"))).output.isError).toBe(true);
    const updated = answered(await call(way, scoped, way.edit, change(g, "R$ 14 mil", "R$ 16 mil")));
    expect(updated.output.isError).toBeFalsy();
    expect(g.pins).toEqual(["rev-1", "rev-3"]);
    expect(g.text(DOC)).toBe("Proposta\nValor: R$ 16 mil por mês.\n");
    const actions = (await googleDocRequests(deps, who, place)).requests.flatMap((r) => r.actions);
    const nextId = String(updated.output.data?.editId);
    expect(actions.find((a) => a.editId === editId)).toMatchObject({
      state: "redone",
      redoneBy: `${nextId}:0`,
      canWithdraw: false,
      canRedo: false,
    });
    expect(actions.find((a) => a.editId === nextId)).toMatchObject({ state: "done", canWithdraw: true });
    await googleFileEditRule(f.db, f.org.id, f.owner.id, f.general.id, "document", DOC, false);
    const second = await redoGoogleDocAction(deps, who, place, { editId: nextId, actionIndex: 0, note: "Mais" });
    const [again] = await f.db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.triggerMessageId, second.messageId));
    if (!again) throw new Error("Missing second run");
    const waiting = asked(
      await call(
        way,
        { ...ctx, runId: again.id, threadRootId: again.threadRootId, triggerMessageId: second.messageId },
        way.edit,
        change(g, "R$ 16 mil", "R$ 18 mil"),
      ),
    );
    expect(waiting.status).toBe("pending");
    expect(g.pins).toHaveLength(2);
  });

  test("another document, an undo and another agent ask again; the panel's switch covers every agent", async () => {
    const { g, way, ctx } = await world();
    await always(asked(await call(way, ctx, way.edit, change(g, "Proposta", "Orçamento"))).id);
    const out = answered(await call(way, ctx, way.edit, change(g, "R$ 10 mil", "R$ 15 mil")));

    asked(await call(way, ctx, way.edit, change(g, "R$ 10 mil", "R$ 1 mil", OTHER_DOC)));
    expect(g.text(OTHER_DOC)).toContain("R$ 10 mil");

    const undo = asked(
      await call(way, ctx, way.undo, { edit_id: String(out.output.data?.editId), why: "A Ana mudou de ideia." }),
    );
    expect(undo.approveAlways).toBeNull();

    const [mine] = await f.db.select().from(schema.agents).where(eq(schema.agents.id, f.agent.id));
    if (!mine) throw new Error("no agent");
    const id = crypto.randomUUID();
    await f.db.insert(schema.agents).values({ ...mine, id, handle: "outro", name: "Outro" });
    await grantScopes(f.db, f.org.id, id, [{ connectionId: way.connectionId, scope: CONNECTOR_ALL }]);
    const theirs = await runContext(f);
    await f.db.update(schema.agentRuns).set({ agentId: id }).where(eq(schema.agentRuns.id, theirs.runId));
    const other = { ...theirs, agentId: id };
    asked(await call(way, other, way.edit, change(g, "R$ 15 mil", "R$ 2 mil")));
    await googleFileEditRule(f.db, f.org.id, f.owner.id, f.general.id, "document", DOC, true);
    answered(await call(way, other, way.edit, change(g, "R$ 15 mil", "R$ 2 mil")));
    expect(g.text(DOC)).toContain("R$ 2 mil");
  });

  test("turned off, it asks again; only who decides may turn it on or off", async () => {
    const { g, way, ctx } = await world();
    const card = asked(await call(way, ctx, way.edit, change(g, "Proposta", "Orçamento")));
    const member = await addMember(f.db, f.org.id, "member", "Bia");
    await expect(always(card.id, member.id)).rejects.toThrow();
    expect((await googleFileEditRule(f.db, f.org.id, f.owner.id, f.general.id, "document", DOC)).enabled).toBe(false);

    await always(card.id);
    answered(await call(way, ctx, way.edit, change(g, "R$ 10 mil", "R$ 15 mil")));
    // The card's yes is the agent's; the panel's switch, for every agent, stays off.
    expect((await googleFileEditRule(f.db, f.org.id, f.owner.id, f.general.id, "document", DOC)).enabled).toBe(false);
    await expect(googleFileEditRule(f.db, f.org.id, member.id, f.general.id, "document", DOC, false)).rejects.toThrow();
    await googleFileEditRule(f.db, f.org.id, f.owner.id, f.general.id, "document", DOC, false);
    asked(await call(way, ctx, way.edit, change(g, "R$ 15 mil", "R$ 20 mil")));
    expect(g.text(DOC)).toContain("R$ 15 mil");
  });

  test("an excerpt someone changed is still refused, with nothing written and no card", async () => {
    const { g, way, ctx } = await world();
    await always(asked(await call(way, ctx, way.edit, change(g, "Proposta", "Orçamento"))).id);
    const read = change(g, "R$ 10 mil", "R$ 15 mil");
    g.set(DOC, ["Proposta", "Valor: R$ 11 mil por mês."]);
    const out = answered(await call(way, ctx, way.edit, read));
    expect(out.output.isError).toBe(true);
    expect(g.text(DOC)).toBe("Proposta\nValor: R$ 11 mil por mês.\n");
    expect(g.pins).toHaveLength(0);
    expect(await f.db.select().from(schema.approvals)).toHaveLength(1);
  });

  test("a routine's run asks once, then the document's rule lets it work alone", async () => {
    const { g, way } = await world();
    const alone = async () => {
      const at = await runContext(f);
      const meta = {
        background: true,
        routineBrief: {
          routineId: crypto.randomUUID(),
          routineRunId: crypto.randomUUID(),
          name: "Proposta do mês",
          creatorUserId: f.owner.id,
          deliverTo: { channelId: f.general.id, threadId: null },
          access: "act",
          report: "always",
          trigger: "schedule",
          dueAt: new Date().toISOString(),
        },
      };
      await f.db.update(schema.agentRuns).set({ background: true }).where(eq(schema.agentRuns.id, at.runId));
      await f.db
        .update(schema.messages)
        .set({ meta })
        .where(eq(schema.messages.id, at.triggerMessageId as string));
      return { ...at, background: true };
    };
    const card = asked(await call(way, await alone(), way.edit, change(g, "Proposta", "Orçamento")));
    expect(JSON.stringify(card.origin)).toContain("Proposta do mês");
    await always(card.id);
    answered(await call(way, await alone(), way.edit, change(g, "R$ 10 mil", "R$ 15 mil")));
    expect(g.text(DOC)).toContain("R$ 15 mil");
  });

  test("written in Google but not kept here: said as written, never as a failure to try again", async () => {
    const { g, way, ctx } = await world();
    await f.db.update(schema.agents).set({ approvalsLevel: "never", approvalsLevelOwn: true });
    await f.db.execute(sql`ALTER TABLE google_doc_edits ADD CONSTRAINT refuse_all CHECK (false)`);
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    const out = answered(await call(way, ctx, way.edit, change(g, "R$ 10 mil", "R$ 15 mil")));
    quiet.mockRestore();
    expect(out.output.isError).toBeFalsy();
    expect(out.output.content).toContain("Don't write it again");
    expect(g.text(DOC)).toContain("R$ 15 mil");
  });

  test("the agent's level: one that never asks isn't asked; one that always asks keeps asking", async () => {
    const { g, way, ctx } = await world();
    const level = (approvalsLevel: "never" | "always") =>
      f.db
        .update(schema.agents)
        .set({ approvalsLevel, approvalsLevelOwn: true })
        .where(eq(schema.agents.id, f.agent.id));
    await level("never");
    answered(await call(way, ctx, way.edit, change(g, "R$ 10 mil", "R$ 15 mil")));
    expect(g.text(DOC)).toContain("R$ 15 mil");
    // Kept to undo, with no card.
    expect(await f.db.select().from(schema.googleDocEdits)).toHaveLength(1);
    expect(await f.db.select().from(schema.approvals)).toHaveLength(0);
    await level("always");
    const card = asked(await call(way, ctx, way.edit, change(g, "R$ 15 mil", "R$ 20 mil")));
    expect(card.approveAlways).toBeNull();
  });
});
