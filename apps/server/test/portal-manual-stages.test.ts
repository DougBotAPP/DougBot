import { afterEach, expect, test } from "bun:test";
import { createFakeApprovalPortal } from "@dougbot/adapters";
import { type Browser, browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(async () => {
  const current = t;
  t = undefined as unknown as TestServer;
  await current?.close();
});

async function start() {
  const portal = createFakeApprovalPortal();
  t = await createTestServer({ approvalPortal: portal, env: { ALLOW_SIGNUP: "true" } });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const editor = await joinByInvitation(t, owner, orgId, "editor@example.com");
  const api = (b: Browser, path: string, init?: Parameters<Browser>[1]) =>
    b(`/api/app/organizations/${orgId}${path}`, init);
  const card = await portal.createCard("aurora", { title: "Folder institucional" });
  const financeList = await portal.createList("aurora", "Financeiro", "finance");
  const financeCard = await portal.createCard("aurora", { title: "Boleto mensal", list: financeList.id });
  return { portal, owner, editor, api, orgId, card, financeCard };
}

test("POST /portal/cards/{cardId}/stage moves cards across stages, records external approval channel and history, and shows delivered cards in board.cards.posted", async () => {
  const { owner, api, card } = await start();

  // Move to approval.
  const r1 = await api(owner, `/portal/cards/${card.id}/stage`, {
    json: { client: "aurora", stage: "approval" },
  });
  expect(r1.status).toBe(200);
  expect((await r1.json()) as { stage: string }).toMatchObject({ stage: "approval" });

  // Record external approval via WhatsApp with note.
  const r2 = await api(owner, `/portal/cards/${card.id}/stage`, {
    json: {
      client: "aurora",
      stage: "approved",
      approvalChannel: "whatsapp",
      note: "Aprovado por áudio no WhatsApp",
    },
  });
  expect(r2.status).toBe(200);
  const approvedBody = (await r2.json()) as {
    stage: string;
    workflow: { approvalChannel: string; approvalNote: string; approvedByName: string | null };
  };
  expect(approvedBody.stage).toBe("approved");
  expect(approvedBody.workflow.approvalChannel).toBe("whatsapp");
  expect(approvedBody.workflow.approvalNote).toBe("Aprovado por áudio no WhatsApp");

  // Board and plan expose the manual stage and approval metadata.
  const board = (await (await api(owner, "/portal/clients/aurora")).json()) as {
    portalPolicy: string;
    cards: { approved: { id: string; approvalChannel: string; manualStage: boolean }[]; posted: { id: string }[] };
  };
  expect(board.portalPolicy).toBe("optional");
  expect(board.cards.approved.map((c) => c.id)).toEqual([card.id]);
  expect(board.cards.approved[0]).toMatchObject({ approvalChannel: "whatsapp", manualStage: true });

  // Mark delivered manually (`posted`).
  const r3 = await api(owner, `/portal/cards/${card.id}/stage`, {
    json: { client: "aurora", stage: "posted" },
  });
  expect(r3.status).toBe(200);
  const boardPosted = (await (await api(owner, "/portal/clients/aurora")).json()) as {
    cards: { approved: { id: string }[]; posted: { id: string; deliveredAt: string | null }[] };
  };
  expect(boardPosted.cards.approved).toEqual([]);
  expect(boardPosted.cards.posted.map((c) => c.id)).toEqual([card.id]);
  expect(boardPosted.cards.posted[0]?.deliveredAt).toBeTruthy();

  // History endpoint returns chronological transitions with user name, channel, and note.
  const histRes = await api(owner, `/portal/cards/${card.id}/history`);
  expect(histRes.status).toBe(200);
  const hist = (await histRes.json()) as {
    events: {
      kind: string;
      fromStage: string | null;
      toStage: string | null;
      channel: string | null;
      note: string | null;
      byName: string | null;
    }[];
  };
  expect(hist.events.map((e) => `${e.kind}:${e.fromStage}->${e.toStage}`)).toEqual([
    "stage_changed:todo->approval",
    "external_approved:approval->approved",
    "delivered:approved->posted",
  ]);
  expect(hist.events[1]).toMatchObject({
    channel: "whatsapp",
    note: "Aprovado por áudio no WhatsApp",
  });
  expect(hist.events[1]?.byName).toBeTruthy();
});

test("PUT /portal/clients/{client}/portal-policy toggles required mode and returns 400 portal.portal_required on off-portal moves past doing", async () => {
  const { owner, api, card } = await start();

  const setRes = await api(owner, "/portal/clients/aurora/portal-policy", {
    method: "PUT",
    json: { portalPolicy: "required" },
  });
  expect(setRes.status).toBe(200);
  expect(await setRes.json()).toEqual({ portalPolicy: "required" });

  // Exposed on overview, board, plan, and client-settings.
  const overview = (await (await api(owner, "/portal")).json()) as {
    clients: { client: string; portalPolicy: string }[];
  };
  expect(overview.clients.find((c) => c.client === "aurora")?.portalPolicy).toBe("required");
  const settings = (await (await api(owner, "/portal/client-settings")).json()) as {
    settings: { client: string; portalPolicy: string }[];
  };
  expect(settings.settings.find((s) => s.client === "aurora")?.portalPolicy).toBe("required");

  // Moving to doing succeeds, moving to approval returns 400 portal.portal_required.
  const okDoing = await api(owner, `/portal/cards/${card.id}/stage`, { json: { stage: "doing" } });
  expect(okDoing.status).toBe(200);

  const blocked = await api(owner, `/portal/cards/${card.id}/stage`, {
    json: { stage: "approved", approvalChannel: "whatsapp" },
  });
  expect(blocked.status).toBe(400);
  expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe("portal.portal_required");
});

test("respects withoutFinance privacy on stage move and card history endpoints", async () => {
  const { editor, api, financeCard } = await start();

  const moveRes = await api(editor, `/portal/cards/${financeCard.id}/stage`, {
    json: { stage: "approved" },
  });
  expect(moveRes.status).toBe(404);

  const histRes = await api(editor, `/portal/cards/${financeCard.id}/history`);
  expect(histRes.status).toBe(404);
});
