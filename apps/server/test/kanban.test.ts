import { afterEach, expect, test } from "bun:test";
import { browser, createTestServer, joinByInvitation, signUp, type TestServer } from "./harness";

/** Boards over HTTP (docs/adr/doug-0050-boards.md): every member edits; another workspace's people never reach one. */

let t: TestServer;
afterEach(() => t?.close());

async function workspace(b: ReturnType<typeof browser>, name: string) {
  const res = await b("/api/app/organizations", { json: { name } });
  return ((await res.json()) as { organization: { id: string } }).organization.id;
}

test("a member makes a board, another moves its card and comments; a stranger gets nothing", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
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
