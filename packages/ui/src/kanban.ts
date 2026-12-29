/** Boards & Flexible CRM (Quadros, docs/adr/doug-0050-boards.md, docs/adr/doug-0088-flexible-crm-boards.md). */

export type KanbanColor = "gray" | "red" | "orange" | "yellow" | "green" | "teal" | "blue" | "purple" | "pink";

export type KanbanBoardKind = "board" | "crm";
export type KanbanAudienceMode = "everyone" | "people" | "owner";
export type KanbanStageKind = "open" | "won" | "lost";
export type KanbanLinkKind = "whatsapp" | "issue" | "artifact" | "mail" | "calendar" | "url";
export type KanbanFieldType =
  | "currency"
  | "number"
  | "text"
  | "select"
  | "multi_select"
  | "date"
  | "datetime"
  | "email"
  | "phone"
  | "url"
  | "checkbox"
  | "person"
  | "contact";

export interface KanbanFieldOption {
  id: string;
  label: string;
  color?: string;
}

export interface KanbanFieldDef {
  id: string;
  name: string;
  type: KanbanFieldType;
  options?: KanbanFieldOption[];
  currency?: string;
  required?: boolean;
  showOnCard?: boolean;
}

export interface KanbanFieldInput {
  id?: string;
  name: string;
  type: KanbanFieldType;
  options?: { id?: string; label: string; color?: string }[];
  currency?: string;
  required?: boolean;
  showOnCard?: boolean;
}

export interface KanbanViewDef {
  id: string;
  name: string;
  kind: "board" | "table" | "calendar";
  filters?: Record<string, unknown>;
  sort?: { field: string; dir: "asc" | "desc" };
  columns?: string[];
}

export interface KanbanBoardAudience {
  mode: KanbanAudienceMode;
  userIds: string[];
  roleIds: string[];
}

export interface KanbanCardLink {
  kind: KanbanLinkKind;
  id: string;
  label?: string;
}

export type KanbanCardValues = Record<string, string | number | boolean | string[] | null>;

export interface KanbanAuthor {
  type: "person" | "agent";
  id: string;
}

export interface KanbanLabel {
  id: string;
  name: string;
  color: KanbanColor | string;
}

export interface KanbanCheckItem {
  id: string;
  text: string;
  done: boolean;
}

export interface KanbanComment {
  id: string;
  by: KanbanAuthor;
  text: string;
  /** Epoch milliseconds. */
  at: number;
}

export interface KanbanCardContactSummary {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  companyId: string | null;
  companyName: string | null;
}

export interface KanbanCardCompanySummary {
  id: string;
  name: string;
  domain: string | null;
}

export interface KanbanCard {
  id: string;
  boardId: string;
  listId: string;
  title: string;
  description: string;
  position: number;
  /** `YYYY-MM-DD`. */
  due: string | null;
  /** Ids of the board's labels. */
  labels: string[];
  members: KanbanAuthor[];
  checklist: KanbanCheckItem[];
  comments: KanbanComment[];
  done: boolean;
  values?: KanbanCardValues;
  stageEnteredAt?: string;
  archivedAt?: string | null;
  contactId?: string | null;
  companyId?: string | null;
  links?: KanbanCardLink[];
  contact?: KanbanCardContactSummary | null;
  company?: KanbanCardCompanySummary | null;
  createdBy: KanbanAuthor;
  createdAt: string;
  updatedAt: string;
}

export interface KanbanList {
  /** Includes archived siblings even when cards only contains active ones. */
  cardCount?: number;
  id: string;
  name: string;
  position: number;
  stageKind?: KanbanStageKind | null;
  wipLimit?: number | null;
  staleAfterHours?: number | null;
  cards: KanbanCard[];
}

export interface KanbanFieldAggregation {
  fieldId: string;
  fieldName: string;
  type: "currency" | "number";
  currency?: string;
  sum: number;
  avg: number | null;
  count: number;
}

export interface KanbanListAggregation {
  listId: string;
  count: number;
  doneCount: number;
  staleCount: number;
  wipExceeded: boolean;
  fields: Record<string, { sum: number; avg: number | null; count: number }>;
}

export interface KanbanBoardAggregations {
  totalCards: number;
  archivedCount: number;
  staleCount: number;
  byList: Record<string, KanbanListAggregation>;
  byStageKind: {
    open: { count: number; fields: Record<string, number> };
    won: { count: number; fields: Record<string, number> };
    lost: { count: number; fields: Record<string, number> };
  };
  fields: KanbanFieldAggregation[];
}

export interface KanbanBoard extends Omit<KanbanBoardSummary, "lists" | "cards" | "done"> {
  labels: KanbanLabel[];
  aggregations?: KanbanBoardAggregations;
  lists: KanbanList[];
}

export interface KanbanBoardSummary {
  id: string;
  name: string;
  description: string;
  kind?: KanbanBoardKind;
  fields?: KanbanFieldDef[];
  views?: KanbanViewDef[];
  audience?: KanbanBoardAudience;
  canManageAccess?: boolean;
  lists: number;
  cards: number;
  done: number;
  createdBy: KanbanAuthor;
  createdAt: string;
  updatedAt: string;
}

export interface KanbanCardActivity {
  id: string;
  boardId: string;
  cardId: string;
  actorType: "person" | "agent" | "system";
  actorId: string;
  kind: string;
  diff: Record<string, unknown>;
  createdAt: string;
}

export interface KanbanLabelInput {
  id?: string;
  name: string;
  color: KanbanColor;
}

export interface CreateKanbanListInput {
  name: string;
  position?: number;
  stageKind?: KanbanStageKind | null;
  wipLimit?: number | null;
  staleAfterHours?: number | null;
}
export type CreateKanbanBoardListInput = string | Omit<CreateKanbanListInput, "position">;
export type KanbanListPatch = Partial<CreateKanbanListInput>;

export interface CreateKanbanBoardInput {
  name: string;
  description?: string;
  kind?: KanbanBoardKind;
  /** The lists it starts with, in order. */
  lists?: CreateKanbanBoardListInput[];
  labels?: KanbanLabelInput[];
  fields?: KanbanFieldInput[];
  views?: KanbanViewDef[];
  audience?: { mode: KanbanAudienceMode; userIds?: string[]; roleIds?: string[] };
}

export type UpdateKanbanBoardInput = Partial<Omit<CreateKanbanBoardInput, "lists">>;

export interface KanbanCardPatch {
  title?: string;
  description?: string;
  due?: string | null;
  labels?: string[];
  members?: KanbanAuthor[];
  checklist?: { id?: string; text: string; done?: boolean }[];
  done?: boolean;
  /** Moves it to this list of the same board. */
  listId?: string;
  /** Its place in its (new) list, 0 first; absent on a move: the end. */
  position?: number;
  values?: KanbanCardValues;
  contactId?: string | null;
  companyId?: string | null;
  links?: KanbanCardLink[];
  archived?: boolean;
}

export interface CreateKanbanCardInput extends KanbanCardPatch {
  title: string;
  listId: string;
}

export interface SearchKanbanCardsQuery {
  q?: string;
  listId?: string;
  label?: string;
  memberId?: string;
  done?: boolean;
  archived?: boolean;
  staleOnly?: boolean;
  contactId?: string;
  companyId?: string;
  fieldFilters?: Record<string, string>;
  sortBy?: string;
  sortDir?: "asc" | "desc";
  limit?: number;
  offset?: number;
}

type CardAge = { done: boolean; archivedAt?: Date | string | null; stageEnteredAt?: Date | string };
type Stage = Pick<KanbanList, "stageKind" | "staleAfterHours">;

export function isCardStale(card: CardAge, list: Stage, nowMs = Date.now()): boolean {
  const hours = list.staleAfterHours;
  if (!hours || hours <= 0 || !card.stageEnteredAt || card.done || card.archivedAt) return false;
  if (list.stageKind === "won" || list.stageKind === "lost") return false;
  const entered = card.stageEnteredAt;
  return nowMs - (typeof entered === "string" ? Date.parse(entered) : entered.getTime()) > hours * 3600000;
}

/** All field ids are data, including constructor and __proto__. */
export const kanbanField = (values: KanbanCardValues | undefined, key: string) =>
  values && Object.hasOwn(values, key) ? values[key] : undefined;

export function kanbanFieldMatch(values: KanbanCardValues | undefined, filters: [string, string][]) {
  return filters.every(([key, want]) => {
    const v = kanbanField(values, key);
    return Array.isArray(v) ? v.includes(want) : v != null && String(v).toLowerCase() === want.toLowerCase();
  });
}

export function compareKanbanValue(a: unknown, b: unknown, dir: number) {
  if (a == null || b == null) return Number(a == null) - Number(b == null);
  // Keep old numeric values in a separate group after a field changes type.
  // Mixing numeric and lexical comparisons gives a cycle: 2 < 10 < "11" < 2.
  if (typeof a === "number") return typeof b === "number" ? (a - b) * dir : -dir;
  return typeof b === "number" ? dir : String(a).localeCompare(String(b)) * dir;
}

export function kanbanPage({ offset = 0, limit = 50 }: Pick<SearchKanbanCardsQuery, "offset" | "limit">) {
  return {
    offset: Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(offset))),
    limit: Math.max(1, Math.min(200, Math.floor(limit))),
  };
}

export function kanbanOrder(
  lists: readonly KanbanList[],
  { sortBy = "position", sortDir }: Pick<SearchKanbanCardsQuery, "sortBy" | "sortDir">,
) {
  const dir = sortDir === "desc" ? -1 : 1;
  const field = sortBy.startsWith("field:") ? sortBy.slice(6) : null;
  const positions = new Map(lists.map((l) => [l.id, l.position]));
  return (a: KanbanCard, b: KanbanCard) => {
    if (field !== null) return compareKanbanValue(kanbanField(a.values, field), kanbanField(b.values, field), dir);
    if (sortBy === "due" || sortBy === "title") return compareKanbanValue(a[sortBy], b[sortBy], dir);
    if (sortBy === "updatedAt" || sortBy === "createdAt" || sortBy === "stageEnteredAt") {
      const x = a[sortBy],
        y = b[sortBy];
      return compareKanbanValue(x ? Date.parse(x) : null, y ? Date.parse(y) : null, dir);
    }
    return ((positions.get(a.listId) ?? 0) - (positions.get(b.listId) ?? 0) || a.position - b.position) * dir;
  };
}

export function computeBoardAggregations(
  fields: readonly KanbanFieldDef[],
  lists: readonly (Stage & Pick<KanbanList, "id" | "wipLimit">)[],
  cards: readonly (CardAge & Pick<KanbanCard, "values" | "listId">)[],
  nowMs = Date.now(),
): KanbanBoardAggregations {
  const metrics: KanbanFieldAggregation[] = [];
  for (const { id: fieldId, name: fieldName, type, currency } of fields) {
    if (type !== "number" && type !== "currency") continue;
    metrics.push({ fieldId, fieldName, type, ...(currency ? { currency } : {}), sum: 0, count: 0, avg: null });
  }
  const byStageKind: KanbanBoardAggregations["byStageKind"] = {
    open: { count: 0, fields: Object.create(null) },
    won: { count: 0, fields: Object.create(null) },
    lost: { count: 0, fields: Object.create(null) },
  };
  const byList: Record<string, KanbanListAggregation> = Object.create(null);
  const stages = new Map(lists.map((l) => [l.id, l]));
  for (const { id } of lists)
    byList[id] = {
      listId: id,
      count: 0,
      staleCount: 0,
      doneCount: 0,
      wipExceeded: false,
      fields: Object.fromEntries(metrics.map((f) => [f.fieldId, { sum: 0, count: 0, avg: null }])),
    };
  let archivedCount = 0,
    staleCount = 0;
  for (const card of cards) {
    if (card.archivedAt) {
      archivedCount++;
      continue;
    }
    const stage = stages.get(card.listId),
      bucket = byList[card.listId];
    if (!stage || !bucket) continue;
    bucket.count++;
    if (card.done) bucket.doneCount++;
    if (isCardStale(card, stage, nowMs)) {
      bucket.staleCount++;
      staleCount++;
    }
    bucket.wipExceeded = !!stage.wipLimit && stage.wipLimit > 0 && bucket.count > stage.wipLimit;
    const group = byStageKind[stage.stageKind ?? (card.done ? "won" : "open")];
    group.count++;
    for (const metric of metrics) {
      const key = metric.fieldId,
        value = kanbanField(card.values, key);
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      const local = bucket.fields[key];
      if (local) {
        local.sum += value;
        local.count++;
        local.avg = local.sum / local.count;
      }
      metric.sum += value;
      metric.count++;
      group.fields[key] = (group.fields[key] ?? 0) + value;
    }
  }
  for (const metric of metrics) if (metric.count) metric.avg = metric.sum / metric.count;
  return { totalCards: cards.length - archivedCount, archivedCount, staleCount, byList, byStageKind, fields: metrics };
}
