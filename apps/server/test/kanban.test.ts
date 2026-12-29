import { afterEach, expect, test } from "bun:test";
import { browser, joinByInvitation, serverEach, signUp } from "./harness";

/** Boards over HTTP (docs/adr/doug-0050-boards.md): every member edits; another workspace's people never reach one. */

const createTestServer = serverEach(afterEach);

async function workspace(b: ReturnType<typeof browser>, name: string) {
  const res = await b("/api/app/organizations", { json: { name } });
  return ((await res.json()) as { organization: { id: string } }).organization.id;
}

test("a member makes a board, another moves its card and comments; a stranger gets nothing", async () => {
  const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const orgId = await workspace(owner, "Acme");
  const base = `/api/app/organizations/${orgId}`;

  const made = await owner(`${base}/kanban`, { json: { name: "Ações", lists: ["A fazer", "Feito"] } });
  expect(made.status).toBe(201);
  const board = (await made.json()) as { id: string; lists: { id: string; name: string }[] };
  const [todo, done] = board.lists;
  const card = (await (
    await owner(`${base}/kanban/${board.id}/cards`, { json: { listId: todo?.id, title: "Ligar pro cliente" } })
  ).json()) as { id: string };

  const member = await joinByInvitation(t, owner, orgId, "bia@example.com");
  const moved = await member(`${base}/kanban-cards/${card.id}`, {
    method: "PATCH",
    json: { listId: done?.id, position: 0, done: true },
  });
  expect(moved.status).toBe(200);
  expect(await moved.json()).toMatchObject({ listId: done?.id, done: true });
  expect((await member(`${base}/kanban-cards/${card.id}/comments`, { json: { text: "Feito" } })).status).toBe(201);

  const list = (await (await member(`${base}/kanban`)).json()) as { boards: { cards: number; done: number }[] };
  expect(list.boards).toMatchObject([{ cards: 1, done: 1 }]);

  const stranger = browser(t);
  await signUp(stranger, "ze@example.com");
  expect((await stranger(`${base}/kanban/${board.id}`)).status).toBe(403);
  expect((await stranger(`${base}/kanban`, { json: { name: "Invasão" } })).status).toBe(403);
  const other = await workspace(stranger, "Outra");
  expect((await stranger(`/api/app/organizations/${other}/kanban/${board.id}`)).status).toBe(404);

  expect((await owner(`${base}/kanban/${board.id}`, { method: "DELETE" })).status).toBe(204);
  expect((await member(`${base}/kanban/${board.id}`)).status).toBe(404);
});

test("CRM boards support custom fields, search, activity log, CSV round-trip, and owner-only ACL", async () => {
  const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const orgId = await workspace(owner, "SalesCo");
  const base = `/api/app/organizations/${orgId}`;
  const member = await joinByInvitation(t, owner, orgId, "bia@example.com");

  const made = await owner(`${base}/kanban`, {
    json: {
      name: "Funil Q4",
      kind: "crm",
      lists: [
        { name: "Lead", stageKind: "open", wipLimit: 2, staleAfterHours: 24 },
        { name: "Ganho", stageKind: "won" },
      ],
      fields: [
        { id: "valor", name: "Valor", type: "currency", currency: "BRL", showOnCard: true },
        { id: "nota", name: "Nota", type: "text" },
      ],
    },
  });
  expect(made.status).toBe(201);
  const board = (await made.json()) as {
    id: string;
    kind: string;
    lists: { id: string; name: string }[];
    fields: { id: string; name: string }[];
  };
  expect(board.kind).toBe("crm");
  expect(board.fields).toHaveLength(2);
  const [leadList, wonList] = board.lists;

  const c1Res = await owner(`${base}/kanban/${board.id}/cards`, {
    json: { listId: leadList!.id, title: "=SUM(A1)", values: { valor: 5000, nota: "Alfa" } },
  });
  expect(c1Res.status).toBe(201);
  const c1 = (await c1Res.json()) as { id: string };

  const c2Res = await owner(`${base}/kanban/${board.id}/cards`, {
    json: { listId: leadList!.id, title: "Empresa Beta", values: { valor: 12000, nota: "Prioridade" } },
  });
  expect(c2Res.status).toBe(201);
  const c2 = (await c2Res.json()) as { id: string };

  const moved = await owner(`${base}/kanban-cards/${c2.id}`, {
    method: "PATCH",
    json: { listId: wonList!.id, done: true },
  });
  expect(moved.status).toBe(200);

  const searchRes = await owner(`${base}/kanban/${board.id}/cards?q=Beta&sortBy=field:valor&sortDir=desc`);
  expect(searchRes.status).toBe(200);
  expect(await searchRes.json()).toMatchObject({
    total: 1,
    hasMore: false,
    cards: [{ id: c2.id, title: "Empresa Beta", values: { valor: 12000 } }],
  });

  for (const term of ["%", "_", "\\"]) {
    const response = await owner(`${base}/kanban/${board.id}/cards?q=${encodeURIComponent(term)}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ cards: [], total: 0, hasMore: false });
  }
  const actRes = await owner(`${base}/kanban-cards/${c2.id}/activity`);
  expect(actRes.status).toBe(200);
  const actBody = (await actRes.json()) as { items: { kind: string }[]; total: number };
  expect(actBody.items.map((a) => a.kind)).toEqual(expect.arrayContaining(["created", "moved"]));

  const csvRes = await owner(`${base}/kanban/${board.id}/export.csv`);
  expect(csvRes.status).toBe(200);
  expect(csvRes.headers.get("content-type")).toContain("text/csv");
  expect(await csvRes.text()).toContain("'=SUM(A1)");

  const importRes = await owner(`${base}/kanban/${board.id}/import-csv`, {
    json: { csv: "title,list,Valor\nEmpresa Gama,Lead,8000\n" },
  });
  expect(importRes.status).toBe(200);
  expect(await importRes.json()).toEqual({ created: 1, errors: [] });

  // Restrict to owner only -> member gets 403 and no longer sees board in list.
  const restricted = await owner(`${base}/kanban/${board.id}`, {
    method: "PATCH",
    json: { audience: { mode: "owner" } },
  });
  expect(restricted.status).toBe(200);
  expect((await member(`${base}/kanban/${board.id}`)).status).toBe(403);
  const memberList = (await (await member(`${base}/kanban`)).json()) as { boards: { id: string }[] };
  expect(memberList.boards.map((b) => b.id)).not.toContain(board.id);
});
