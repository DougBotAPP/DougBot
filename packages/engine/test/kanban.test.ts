import { afterEach, expect, test } from "bun:test";
import {
  addCardComment,
  createBoard,
  createCard,
  createKanbanToolSource,
  createList,
  createOrganization,
  deleteCardComment,
  deleteList,
  ForbiddenError,
  getBoard,
  KANBAN_TOOLS,
  listBoards,
  NotFoundError,
  type ToolContext,
  updateBoard,
  updateCard,
  updateList,
  ValidationError,
} from "../src";
import { addMember, addUser, type Fixture, setup } from "./fixtures";

/** Boards (docs/adr/doug-0050-boards.md). */

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const person = (userId: string) => ({ type: "person" as const, userId });
const names = (board: Awaited<ReturnType<typeof getBoard>>) =>
  board.lists.map((l) => `${l.name}: ${l.cards.map((c) => c.title).join(",")}`);

test("every member makes and edits the same boards; cards move between lists in order", async () => {
  f = await setup({});
  const deps = { db: f.db };
  const ana = person(f.owner.id);
  const bia = person((await addMember(f.db, f.org.id, "member", "bia")).id);
  const board = await createBoard(deps, ana, f.org.id, {
    name: "  Cronograma   de dezembro ",
    lists: ["Semana 1", "Semana 2"],
    labels: [{ name: "Prioridade", color: "red" }],
  });
  expect(board.name).toBe("Cronograma de dezembro");
  const [w1, w2] = board.lists;
  if (!w1 || !w2) throw new Error("lists");
  const label = board.labels[0]?.id ?? "";

  const a = await createCard(deps, bia, f.org.id, board.id, { listId: w1.id, title: "Reunião", labels: [label, "x"] });
  expect(a.labels).toEqual([label]);
  await createCard(deps, ana, f.org.id, board.id, { listId: w1.id, title: "Post" });
  await createCard(deps, ana, f.org.id, board.id, { listId: w1.id, title: "Topo", position: 0 });
  expect(names(await getBoard(f.db, bia, f.org.id, board.id))).toEqual(["Semana 1: Topo,Reunião,Post", "Semana 2: "]);

  // Bia moves Ana's card to the other week; positions stay 0..n-1 on both sides.
  const moved = await updateCard(deps, bia, f.org.id, a.id, { listId: w2.id, due: "2026-12-04", done: true });
  expect(moved).toMatchObject({ listId: w2.id, due: "2026-12-04", done: true, position: 0 });
  const after = await getBoard(f.db, ana, f.org.id, board.id);
  expect(names(after)).toEqual(["Semana 1: Topo,Post", "Semana 2: Reunião"]);
  expect(after.lists[0]?.cards.map((c) => c.position)).toEqual([0, 1]);

  // A list moves first; deleting a list takes its cards.
  await updateList(deps, ana, f.org.id, w2.id, { position: 0, name: "Semana 0" });
  expect(names(await getBoard(f.db, ana, f.org.id, board.id))).toEqual(["Semana 0: Reunião", "Semana 1: Topo,Post"]);
  const extra = await createList(deps, bia, f.org.id, board.id, { name: "Ideias", position: 1 });
  expect((await getBoard(f.db, ana, f.org.id, board.id)).lists.map((l) => l.name)).toEqual([
    "Semana 0",
    "Ideias",
    "Semana 1",
  ]);
  await deleteList(deps, ana, f.org.id, extra.id);

  // A label taken off the board leaves its cards.
  await updateBoard(deps, ana, f.org.id, board.id, { labels: [] });
  expect((await getBoard(f.db, ana, f.org.id, board.id)).lists[0]?.cards[0]?.labels).toEqual([]);

  const summary = await listBoards(f.db, bia, f.org.id);
  expect(summary).toMatchObject([{ id: board.id, lists: 2, cards: 3, done: 1 }]);
});

test("comments: anyone writes, only the author takes one back", async () => {
  f = await setup({});
  const deps = { db: f.db };
  const ana = person(f.owner.id);
  const bia = person((await addMember(f.db, f.org.id, "member", "bia")).id);
  const board = await createBoard(deps, ana, f.org.id, { name: "Ações", lists: ["A fazer"] });
  const card = await createCard(deps, ana, f.org.id, board.id, { listId: board.lists[0]?.id ?? "", title: "Ligar" });
  const said = await addCardComment(deps, bia, f.org.id, card.id, "Feito ontem");
  const comment = said.comments[0];
  expect(comment).toMatchObject({ by: { type: "person", id: bia.userId }, text: "Feito ontem" });
  await expect(deleteCardComment(deps, ana, f.org.id, card.id, comment?.id ?? "")).rejects.toBeInstanceOf(
    ForbiddenError,
  );
  expect((await deleteCardComment(deps, bia, f.org.id, card.id, comment?.id ?? "")).comments).toEqual([]);
  await expect(addCardComment(deps, bia, f.org.id, card.id, "   ")).rejects.toBeInstanceOf(ValidationError);
});

test("another workspace neither sees nor changes a board; bad input is refused", async () => {
  f = await setup({});
  const deps = { db: f.db };
  const ana = person(f.owner.id);
  const board = await createBoard(deps, ana, f.org.id, { name: "Plano", lists: ["Uma"] });
  const list = board.lists[0]?.id ?? "";

  const stranger = await addUser(f.db, "zé");
  await expect(getBoard(f.db, person(stranger.id), f.org.id, board.id)).rejects.toBeInstanceOf(ForbiddenError);
  const { organization: other } = await createOrganization(f.db, stranger.id, { name: "Outra" });
  await expect(getBoard(f.db, person(stranger.id), other.id, board.id)).rejects.toBeInstanceOf(NotFoundError);
  expect(await listBoards(f.db, person(stranger.id), other.id)).toEqual([]);

  await expect(createBoard(deps, ana, f.org.id, { name: "   " })).rejects.toBeInstanceOf(ValidationError);
  await expect(
    createCard(deps, ana, f.org.id, board.id, { listId: list, title: "Data", due: "04/12/2026" }),
  ).rejects.toBeInstanceOf(ValidationError);
  const otherBoard = await createBoard(deps, ana, f.org.id, { name: "Outro", lists: ["X"] });
  await expect(
    createCard(deps, ana, f.org.id, board.id, { listId: otherBoard.lists[0]?.id ?? "", title: "Fora" }),
  ).rejects.toBeInstanceOf(ValidationError);
  // Members and agents not of the workspace don't stay on a card.
  const card = await createCard(deps, ana, f.org.id, board.id, {
    listId: list,
    title: "Com gente",
    members: [
      { type: "person", id: ana.userId },
      { type: "person", id: stranger.id },
    ],
  });
  expect(card.members).toEqual([{ type: "person", id: ana.userId }]);
});

test("an agent of the workspace reads and fills a board with its tools; nothing it has deletes", async () => {
  f = await setup({});
  const source = createKanbanToolSource({});
  const ctx = { db: f.db, orgId: f.org.id, agentId: f.agent.id, runId: "", channelId: f.general.id } as ToolContext;
  const tools = await source.tools(ctx);
  expect(tools.map((t) => t.name).sort()).toEqual([...KANBAN_TOOLS].sort());
  const call = (name: string, input: Record<string, unknown>) => {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new Error(name);
    return tool.execute(input, ctx);
  };
  const made = await call("create_board", {
    name: "Cronograma de dezembro",
    lists: ["Semana 1", "Semana 2"],
    labels: [{ name: "Entrega", color: "green" }],
  });
  const boardId = (made.data as { boardId: string }).boardId;
  const board = await getBoard(f.db, person(f.owner.id), f.org.id, boardId);
  const [w1, w2] = board.lists;
  const added = await call("save_board_card", {
    board_id: boardId,
    list_id: w1?.id,
    title: "Gravar reels",
    due: "2026-12-02",
    labels: [board.labels[0]?.id],
    checklist: [{ text: "Roteiro" }, { text: "Gravação", done: true }],
  });
  const cardId = (added.data as { cardId: string }).cardId;
  // What each call did, as counts for the line under its step (`stepOutcome`): made, moved, changed.
  expect(added.data?.outcome).toEqual({ code: "cards_created", count: 1 });
  const moved = await call("save_board_card", { card_id: cardId, list_id: w2?.id, done: true });
  expect(moved.data?.outcome).toEqual({ code: "cards_moved", count: 1 });
  const renamed = await call("save_board_card", { card_id: cardId, title: "Gravar reels" });
  expect(renamed.data?.outcome).toEqual({ code: "cards_updated", count: 1 });
  await call("comment_board_card", { card_id: cardId, text: "Pronto." });
  const read = await call("read_board", { board_id: boardId });
  expect(read.content).toContain("## Semana 2");
  expect(read.content).toContain(
    `Gravar reels (card id ${cardId}) [done; due 2026-12-02; labels: Entrega; checklist 1/2; 1 comments]`,
  );
  expect((await call("list_boards", {})).content).toContain("Cronograma de dezembro");
  expect((await call("save_board_card", { board_id: boardId, title: "Sem lista" })).isError).toBe(true);
  expect((await call("read_board", { board_id: crypto.randomUUID() })).isError).toBe(true);
});
