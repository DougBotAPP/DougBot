import { ForbiddenError, NotFoundError, ValidationError } from "./errors";
import {
  addCardComment,
  type CardInput,
  createBoard,
  createCard,
  createList,
  getBoard,
  type KanbanActor,
  type KanbanBoardView,
  type KanbanDeps,
  listBoards,
  updateCard,
} from "./kanban";
import { stepOutcomeOf } from "./step-outcome";
import type { ToolDefinition, ToolOutput, ToolSource } from "./tools/types";

/**
 * The agents' hands on boards (Quadros, docs/adr/doug-0050-boards.md): every agent of the workspace reads and edits
 * its boards as its members do, built in like the dashboards' tools (no scope) and loaded when a run needs them
 * (`KANBAN_TOOLS`, group `kanban` in `tools/directory.ts`). Nothing here deletes: taking a board, a list or a card
 * away stays with people.
 */

const str = (v: unknown) => (typeof v === "string" ? v : "");
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const refusal = (content: string): ToolOutput => ({ content, isError: true });
const explained = (error: unknown) =>
  error instanceof ValidationError || error instanceof ForbiddenError || error instanceof NotFoundError;
const guard = async (run: () => Promise<ToolOutput>): Promise<ToolOutput> => {
  try {
    return await run();
  } catch (error) {
    if (explained(error)) return refusal(`Not done: ${(error as Error).message}`);
    throw error;
  }
};

/** A board as the agent reads it: lists in order, each card with its id and what is set on it. */
export function boardText(board: KanbanBoardView): string {
  const labels = new Map(board.labels.map((l) => [l.id, l.name]));
  const lines = [`Board "${board.name}" (id ${board.id})${board.description ? `: ${board.description}` : ""}`];
  if (board.labels.length) lines.push(`Labels: ${board.labels.map((l) => `${l.name} (id ${l.id})`).join(", ")}`);
  for (const list of board.lists) {
    lines.push("", `## ${list.name} (list id ${list.id}, ${list.cards.length} cards)`);
    for (const c of list.cards) {
      const bits = [
        c.done ? "done" : "",
        c.due ? `due ${c.due}` : "",
        c.labels.length ? `labels: ${c.labels.map((id) => labels.get(id) ?? id).join(", ")}` : "",
        c.checklist.length ? `checklist ${c.checklist.filter((i) => i.done).length}/${c.checklist.length}` : "",
        c.comments.length ? `${c.comments.length} comments` : "",
      ].filter(Boolean);
      lines.push(`- ${c.title} (card id ${c.id})${bits.length ? ` [${bits.join("; ")}]` : ""}`);
      if (c.description) lines.push(`  ${c.description.replace(/\s+/g, " ").slice(0, 300)}`);
    }
  }
  if (!board.lists.length) lines.push("", "No lists yet.");
  return lines.join("\n");
}

export function createKanbanToolSource(deps: Omit<KanbanDeps, "db">): ToolSource {
  const actorOf = (agentId: string): KanbanActor => ({ type: "agent", agentId });

  const listBoardsTool: ToolDefinition = {
    name: "list_boards",
    description:
      "List the workspace's boards (in Portuguese, quadros: strategic schedules, action boards, content calendars, lists of cards like Trello) with how many cards each has. Read only.",
    scope: "",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    describe: () => ({ title: "See the boards" }),
    execute: (_input, ctx) =>
      guard(async () => {
        const boards = await listBoards(ctx.db, actorOf(ctx.agentId), ctx.orgId);
        if (!boards.length) return { content: "This workspace has no boards yet." };
        return {
          content: boards
            .map((b) => `- ${b.name} (id ${b.id}): ${b.lists} lists, ${b.cards} cards, ${b.done} done`)
            .join("\n"),
        };
      }),
  };

  const readBoard: ToolDefinition = {
    name: "read_board",
    description: "Read one board: its lists in order and every card with its id, due day, labels and checklist.",
    scope: "",
    inputSchema: {
      type: "object",
      properties: { board_id: { type: "string" } },
      required: ["board_id"],
      additionalProperties: false,
    },
    describe: () => ({ title: "Read a board" }),
    execute: (input, ctx) =>
      guard(async () => ({
        content: boardText(await getBoard(ctx.db, actorOf(ctx.agentId), ctx.orgId, str(input.board_id))),
      })),
  };

  const createBoardTool: ToolDefinition = {
    name: "create_board",
    description:
      "Make a board every member of the workspace sees and edits, with its lists in order (a strategic schedule by week: 'Semana 1'…; an action board: 'A fazer', 'Fazendo', 'Feito'). Write names in the language the people here use. Add the cards after with save_board_card.",
    scope: "",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        description: { type: "string" },
        lists: { type: "array", items: { type: "string" } },
        labels: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              color: {
                type: "string",
                enum: ["gray", "red", "orange", "yellow", "green", "teal", "blue", "purple", "pink"],
              },
            },
            required: ["name", "color"],
          },
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
    describe: (input) => ({ title: `Create the board ${str(input.name)}` }),
    execute: (input, ctx) =>
      guard(async () => {
        const labels = Array.isArray(input.labels)
          ? input.labels.flatMap((l) =>
              l && typeof l === "object"
                ? [{ name: str((l as Record<string, unknown>).name), color: str((l as Record<string, unknown>).color) }]
                : [],
            )
          : [];
        const board = await createBoard(withDb(deps, ctx), actorOf(ctx.agentId), ctx.orgId, {
          name: str(input.name),
          description: str(input.description),
          lists: strings(input.lists),
          labels,
        });
        return { content: `Created.\n${boardText(board)}`, data: { boardId: board.id } };
      }),
  };

  const addList: ToolDefinition = {
    name: "add_board_list",
    description: "Add a list to a board, at the end or at `position` (0 first).",
    scope: "",
    inputSchema: {
      type: "object",
      properties: { board_id: { type: "string" }, name: { type: "string" }, position: { type: "integer", minimum: 0 } },
      required: ["board_id", "name"],
      additionalProperties: false,
    },
    describe: (input) => ({ title: `Add the list ${str(input.name)}` }),
    execute: (input, ctx) =>
      guard(async () => {
        const list = await createList(withDb(deps, ctx), actorOf(ctx.agentId), ctx.orgId, str(input.board_id), {
          name: str(input.name),
          ...(typeof input.position === "number" && { position: input.position }),
        });
        return { content: `Added the list "${list.name}" (list id ${list.id}).`, data: { listId: list.id } };
      }),
  };

  const saveCard: ToolDefinition = {
    name: "save_board_card",
    description:
      "Add a card to a board's list, or change one (with card_id): its title, description, due day (YYYY-MM-DD, or null to clear), labels (label ids from read_board), checklist (the whole list, as it should be), done; or move it to another list (list_id) and place (position, 0 first). Only the fields you send change.",
    scope: "",
    inputSchema: {
      type: "object",
      properties: {
        board_id: { type: "string", description: "Needed to add a card." },
        card_id: { type: "string", description: "To change or move an existing card." },
        list_id: { type: "string" },
        title: { type: "string" },
        description: { type: "string" },
        due: { type: ["string", "null"] },
        labels: { type: "array", items: { type: "string" } },
        checklist: {
          type: "array",
          items: {
            type: "object",
            properties: { text: { type: "string" }, done: { type: "boolean" } },
            required: ["text"],
          },
        },
        done: { type: "boolean" },
        position: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
    describe: (input) => ({ title: input.card_id ? "Update a card" : `Add the card ${str(input.title)}` }),
    execute: (input, ctx) =>
      guard(async () => {
        const patch: CardInput = {
          ...(typeof input.title === "string" && { title: input.title }),
          ...(typeof input.description === "string" && { description: input.description }),
          ...((typeof input.due === "string" || input.due === null) && { due: input.due as string | null }),
          ...(Array.isArray(input.labels) && { labels: strings(input.labels) }),
          ...(Array.isArray(input.checklist) && {
            checklist: input.checklist.flatMap((i) =>
              i && typeof i === "object"
                ? [
                    {
                      text: str((i as Record<string, unknown>).text),
                      done: (i as Record<string, unknown>).done === true,
                    },
                  ]
                : [],
            ),
          }),
          ...(typeof input.done === "boolean" && { done: input.done }),
          ...(typeof input.list_id === "string" && { listId: input.list_id }),
          ...(typeof input.position === "number" && { position: input.position }),
        };
        const kd = withDb(deps, ctx);
        if (str(input.card_id)) {
          const card = await updateCard(kd, actorOf(ctx.agentId), ctx.orgId, str(input.card_id), patch);
          // What it did, for the line under the step (`stepOutcome`): a new list or place is a move.
          const moved = patch.listId !== undefined || patch.position !== undefined;
          return {
            content: `Saved the card "${card.title}" (card id ${card.id}).`,
            data: { cardId: card.id, outcome: stepOutcomeOf(moved ? "cards_moved" : "cards_updated", 1) },
          };
        }
        if (!str(input.board_id) || !patch.listId || !patch.title)
          return refusal("To add a card, send board_id, list_id and title (read_board gives the ids).");
        const card = await createCard(kd, actorOf(ctx.agentId), ctx.orgId, str(input.board_id), {
          ...patch,
          title: patch.title,
          listId: patch.listId,
        });
        return {
          content: `Added the card "${card.title}" (card id ${card.id}).`,
          data: { cardId: card.id, outcome: stepOutcomeOf("cards_created", 1) },
        };
      }),
  };

  const comment: ToolDefinition = {
    name: "comment_board_card",
    description: "Write a comment on a board's card, which everyone opening the card reads.",
    scope: "",
    inputSchema: {
      type: "object",
      properties: { card_id: { type: "string" }, text: { type: "string" } },
      required: ["card_id", "text"],
      additionalProperties: false,
    },
    describe: () => ({ title: "Comment on a card" }),
    execute: (input, ctx) =>
      guard(async () => {
        await addCardComment(withDb(deps, ctx), actorOf(ctx.agentId), ctx.orgId, str(input.card_id), str(input.text));
        return { content: "Commented." };
      }),
  };

  const tools = [listBoardsTool, readBoard, createBoardTool, addList, saveCard, comment];
  return { name: "kanban", tools: async () => tools };
}

const withDb = (deps: Omit<KanbanDeps, "db">, ctx: { db: KanbanDeps["db"] }): KanbanDeps => ({ ...deps, db: ctx.db });
