import { addDays, ymd } from "@dougbot/ui/calendar-days";
import { addToGroup } from "@dougbot/ui/groups";
import type {
  KanbanBoard,
  KanbanBoardKind,
  KanbanCard,
  KanbanCardPatch,
  KanbanColor,
  KanbanFieldDef,
  KanbanFieldInput,
  KanbanList,
  KanbanStageKind,
} from "./types";

/**
 * Pure rules of boards & flexible CRM (docs/adr/doug-0050-boards.md, doug-0088).
 */

export type KanbanTemplateId = "schedule" | "actions" | "content" | "sales_crm" | "onboarding" | "support" | "blank";

export interface KanbanTemplateListMeta {
  stageKind?: KanbanStageKind;
  staleAfterHours?: number;
  wipLimit?: number;
}

export interface KanbanTemplateField {
  key: string;
  id: string;
  type: KanbanFieldDef["type"];
  currency?: string;
  showOnCard?: boolean;
  optionKeys?: { id: string; key: string; color?: KanbanColor }[];
}

export interface KanbanTemplate {
  id: KanbanTemplateId;
  kind?: KanbanBoardKind;
  /** Keys of its lists, in order. */
  lists: readonly string[];
  /** Stage metadata for CRM/workflow templates. */
  listMeta?: Record<string, KanbanTemplateListMeta>;
  /** Keys of its labels and their colors. */
  labels: readonly { key: string; color: KanbanColor }[];
  /** Custom fields preconfigured for CRM/workflow templates. */
  fields?: readonly KanbanTemplateField[];
}

export const KANBAN_TEMPLATES: readonly KanbanTemplate[] = [
  {
    id: "sales_crm",
    kind: "crm",
    lists: ["lead", "qualification", "proposal", "negotiation", "won", "lost"],
    listMeta: {
      lead: { stageKind: "open", staleAfterHours: 72 },
      qualification: { stageKind: "open", staleAfterHours: 96 },
      proposal: { stageKind: "open", staleAfterHours: 120 },
      negotiation: { stageKind: "open", staleAfterHours: 120 },
      won: { stageKind: "won" },
      lost: { stageKind: "lost" },
    },
    labels: [
      { key: "inbound", color: "blue" },
      { key: "outbound", color: "purple" },
      { key: "urgent", color: "red" },
    ],
    fields: [
      { key: "value", id: "value", type: "currency", currency: "BRL", showOnCard: true },
      {
        key: "source",
        id: "source",
        type: "select",
        showOnCard: true,
        optionKeys: [
          { id: "whatsapp", key: "whatsapp", color: "green" },
          { id: "referral", key: "referral", color: "blue" },
          { id: "website", key: "website", color: "purple" },
          { id: "outbound", key: "outbound", color: "orange" },
        ],
      },
      { key: "next_step", id: "next_step", type: "text" },
      {
        key: "temperature",
        id: "temperature",
        type: "select",
        showOnCard: true,
        optionKeys: [
          { id: "hot", key: "hot", color: "red" },
          { id: "warm", key: "warm", color: "yellow" },
          { id: "cold", key: "cold", color: "blue" },
        ],
      },
    ],
  },
  {
    id: "onboarding",
    kind: "crm",
    lists: ["new_client", "kickoff", "implementation", "go_live", "paused"],
    listMeta: {
      new_client: { stageKind: "open", staleAfterHours: 48 },
      kickoff: { stageKind: "open", staleAfterHours: 72 },
      implementation: { stageKind: "open", staleAfterHours: 168 },
      go_live: { stageKind: "won" },
      paused: { stageKind: "lost" },
    },
    labels: [
      { key: "vip", color: "purple" },
      { key: "blocked", color: "red" },
    ],
    fields: [
      {
        key: "plan",
        id: "plan",
        type: "select",
        showOnCard: true,
        optionKeys: [
          { id: "starter", key: "starter", color: "gray" },
          { id: "pro", key: "pro", color: "blue" },
          { id: "enterprise", key: "enterprise", color: "purple" },
        ],
      },
      { key: "mrr", id: "mrr", type: "currency", currency: "BRL", showOnCard: true },
      { key: "target_date", id: "target_date", type: "date", showOnCard: true },
    ],
  },
  {
    id: "support",
    kind: "crm",
    lists: ["triage", "in_progress", "waiting_customer", "resolved", "closed"],
    listMeta: {
      triage: { stageKind: "open", staleAfterHours: 24 },
      in_progress: { stageKind: "open", staleAfterHours: 48 },
      waiting_customer: { stageKind: "open", staleAfterHours: 96 },
      resolved: { stageKind: "won" },
      closed: { stageKind: "lost" },
    },
    labels: [
      { key: "bug", color: "red" },
      { key: "question", color: "blue" },
      { key: "request", color: "teal" },
    ],
    fields: [
      {
        key: "priority",
        id: "priority",
        type: "select",
        showOnCard: true,
        optionKeys: [
          { id: "low", key: "low", color: "gray" },
          { id: "medium", key: "medium", color: "yellow" },
          { id: "high", key: "high", color: "red" },
        ],
      },
      {
        key: "channel",
        id: "channel",
        type: "select",
        optionKeys: [
          { id: "whatsapp", key: "whatsapp", color: "green" },
          { id: "email", key: "email", color: "blue" },
          { id: "app", key: "app", color: "purple" },
        ],
      },
      { key: "sla", id: "sla", type: "datetime", showOnCard: true },
    ],
  },
  {
    id: "schedule",
    lists: ["week1", "week2", "week3", "week4"],
    labels: [
      { key: "priority", color: "red" },
      { key: "meeting", color: "blue" },
      { key: "delivery", color: "green" },
    ],
  },
  {
    id: "actions",
    lists: ["todo", "doing", "done"],
    labels: [
      { key: "urgent", color: "red" },
      { key: "waiting", color: "yellow" },
    ],
  },
  {
    id: "content",
    lists: ["ideas", "making", "approval", "scheduled", "posted"],
    labels: [
      { key: "reel", color: "purple" },
      { key: "carousel", color: "blue" },
      { key: "story", color: "orange" },
    ],
  },
  { id: "blank", lists: [], labels: [] },
];

/** Build translated `CreateKanbanBoardInput` payload from a template. Keeps legacy templates concise. */
export function buildBoardFromTemplate(template: KanbanTemplate, name: string, t: (key: string) => string) {
  const baseLists = template.lists.map((k) => t(`kanban.templates.${template.id}.lists.${k}`));
  const labels = template.labels.map((l) => ({
    name: t(`kanban.templates.${template.id}.labels.${l.key}`),
    color: l.color,
  }));

  if (!template.kind && !template.fields?.length && !template.listMeta) {
    return { name, lists: baseLists, labels };
  }

  const lists = template.lists.map((k, idx) => {
    const label = baseLists[idx] ?? k;
    const meta = template.listMeta?.[k];
    return meta ? { name: label, ...meta } : label;
  });

  const fields: KanbanFieldInput[] | undefined = template.fields?.map((f) => ({
    id: f.id,
    name: t(`kanban.templates.${template.id}.fields.${f.key}`),
    type: f.type,
    ...(f.currency ? { currency: f.currency } : {}),
    ...(f.showOnCard ? { showOnCard: true } : {}),
    ...(f.optionKeys
      ? {
          options: f.optionKeys.map((o) => ({
            id: o.id,
            label: t(`kanban.templates.${template.id}.options.${o.key}`),
            ...(o.color ? { color: o.color } : {}),
          })),
        }
      : {}),
  }));

  return {
    name,
    kind: template.kind,
    lists,
    labels,
    ...(fields && fields.length > 0 ? { fields } : {}),
  };
}

export { isCardStale } from "@dougbot/ui/kanban";

export function formatFieldValue(field: KanbanFieldDef, value: unknown, locale = "pt-BR"): string {
  if (value === null || value === undefined || value === "") return "";
  switch (field.type) {
    case "currency": {
      if (typeof value !== "number" || !Number.isFinite(value)) return String(value);
      try {
        return new Intl.NumberFormat(locale, {
          style: "currency",
          currency: field.currency || "BRL",
          maximumFractionDigits: 2,
        }).format(value);
      } catch {
        return `${field.currency || "BRL"} ${value.toFixed(2)}`;
      }
    }
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) return String(value);
      return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value);
    }
    case "select": {
      const opt = field.options?.find((o) => o.id === value);
      return opt ? opt.label : String(value);
    }
    case "multi_select": {
      if (!Array.isArray(value)) return String(value);
      const map = new Map(field.options?.map((o) => [o.id, o.label]) ?? []);
      return value.map((v) => map.get(String(v)) ?? String(v)).join(", ");
    }
    case "checkbox":
      return value === true ? "✓" : "—";
    case "datetime": {
      const d = new Date(String(value));
      return Number.isNaN(d.getTime())
        ? String(value)
        : d.toLocaleString(locale, { dateStyle: "short", timeStyle: "short" });
    }
    case "date": {
      const s = String(value);
      const parts = s.split("-");
      return parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : s;
    }
    default:
      return String(value);
  }
}

const renumber = <T extends { position: number }>(items: T[]) =>
  items.map((item, position) => (item.position === position ? item : { ...item, position }));

// Server positions include hidden archives. Old servers only expose the last visible rank.
const sizeOf = (list: KanbanList) => list.cardCount ?? (list.cards.at(-1)?.position ?? -1) + 1;

function withoutSlot(list: KanbanList, at: number) {
  const cards = list.cards.slice();
  cards.splice(at, 1);
  for (let i = at; i < cards.length; i++) {
    const card = cards[i];
    if (card) cards[i] = { ...card, position: card.position - 1 };
  }
  return { ...list, cards, cardCount: sizeOf(list) - 1 };
}

/** When the card is already here, shift only the siblings it crosses. */
export function insertCardIn(list: KanbanList, card: KanbanCard, position?: number, from?: number) {
  const count = sizeOf(list) - Number(from !== undefined);
  const gap = Math.max(0, Math.min(count, Math.floor(position ?? count) || 0));
  const cards = list.cards.slice();
  let i = from ?? cards.length;
  if (from === undefined) cards.push(card);
  const step = from !== undefined && gap > card.position ? 1 : -1;
  for (let sibling = cards[i + step]; sibling; sibling = cards[i + step]) {
    if (step > 0 ? sibling.position > gap : sibling.position < gap) break;
    cards[i] = { ...sibling, position: sibling.position - step };
    i += step;
  }
  cards[i] = card.position === gap ? card : { ...card, position: gap };
  return { ...list, cards, cardCount: count + 1 };
}

export function deleteCardIn(board: KanbanBoard, cardId: string): KanbanBoard {
  const slot = cardSlot(board, cardId);
  if (!slot) return board;
  const lists = board.lists.slice();
  lists[lists.indexOf(slot.from)] = withoutSlot(slot.from, slot.at);
  return { ...board, lists };
}

/** Explicit move to a list position, appending when omitted. */
export function moveCardIn(board: KanbanBoard, cardId: string, listId: string, position?: number): KanbanBoard {
  return patchCardIn(board, cardId, { listId, position: position ?? Infinity });
}

/** The board with one list moved to `index`. */
export function moveListIn(board: KanbanBoard, listId: string, index: number): KanbanBoard {
  const list = board.lists.find((l) => l.id === listId);
  if (!list) return board;
  const rest = board.lists.filter((l) => l.id !== listId);
  const at = Math.max(0, Math.min(rest.length, index));
  return { ...board, lists: renumber([...rest.slice(0, at), list, ...rest.slice(at)]) };
}

/** Apply an edit and its optional move in one pass. Only the affected lists need new arrays. */
export function patchCardIn(board: KanbanBoard, cardId: string, patch: KanbanCardPatch): KanbanBoard {
  const { listId, position, checklist, values, archived, ...rest } = patch;
  const slot = cardSlot(board, cardId);
  if (!slot) return board;
  const { from, at, card } = slot;
  const to = listId === undefined || from.id === listId ? from : board.lists.find((l) => l.id === listId);
  // A stale menu can name a deleted destination. Leave the cache intact until the server answers.
  if (!to) return board;
  const moving = from !== to || position !== undefined;
  const lists = board.lists.slice();
  const index = lists.indexOf(from);

  if (archived && !moving) {
    const cards = from.cards.slice();
    cards.splice(at, 1);
    lists[index] = { ...from, cards, cardCount: sizeOf(from) };
  } else {
    const updated = {
      ...card,
      ...rest,
      ...(from !== to && { listId: to.id, stageEnteredAt: new Date().toISOString() }),
      ...(values !== undefined && { values: { ...card.values, ...values } }),
      ...(archived === false && { archivedAt: null }),
      ...(checklist && {
        checklist: checklist.map((i, n) => ({ id: i.id ?? `new-${n}`, text: i.text, done: i.done === true })),
      }),
    };
    if (moving) {
      if (from !== to) lists[index] = withoutSlot(from, at);
      const next = insertCardIn(to, updated, position, from === to ? at : undefined);
      if (archived) next.cards = next.cards.filter((c) => c.id !== cardId);
      lists[from === to ? index : lists.indexOf(to)] = next;
    } else {
      const cards = from.cards.slice();
      cards[at] = updated;
      lists[index] = { ...from, cards };
    }
  }
  return { ...board, lists };
}

function cardSlot(board: KanbanBoard, cardId: string) {
  for (const from of board.lists) {
    for (let at = 0; at < from.cards.length; at++) {
      const card = from.cards[at];
      if (card?.id === cardId) return { from, at, card };
    }
  }
}

/** A card wherever it is on the board. */
export function cardOf(board: KanbanBoard | undefined, cardId: string): KanbanCard | undefined {
  return board && cardSlot(board, cardId)?.card;
}

/** "3/5" of a checklist, or null when it has none. */
export function checklistCount(card: Pick<KanbanCard, "checklist">): { done: number; total: number } | null {
  if (!card.checklist.length) return null;
  return { done: card.checklist.filter((i) => i.done).length, total: card.checklist.length };
}

/** Preserve board order within each day, counting undated cards in the same pass. */
export function kanbanCalendar(board: Pick<KanbanBoard, "lists">) {
  const days = new Map<string, KanbanCard[]>();
  let undated = 0;
  for (const list of board.lists)
    for (const card of list.cards) {
      if (!card.due) {
        undated++;
        continue;
      }
      addToGroup(days, card.due, card);
    }
  return { days, undated };
}

/** Whether a due day is past (`late`), today or tomorrow (`soon`), in the viewer's own day. */
export function dueState(due: string | null, done: boolean, now = new Date()): "late" | "soon" | "later" | null {
  if (!due) return null;
  if (done) return "later";
  const today = ymd(now);
  if (due < today) return "late";
  return due === today || due === ymd(addDays(now, 1)) ? "soon" : "later";
}
