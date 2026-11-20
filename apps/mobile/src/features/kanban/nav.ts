import { router } from "@/ui/navigation";
import { kanbanCardHref, kanbanHref } from "./logic";

/** Opens a board, a card of it, or the new board's form (docs/adr/doug-0050-boards.md). */
export const openKanban = (boardId: string) => router.push(kanbanHref(boardId));
export const openKanbanCard = (boardId: string, cardId: string) => router.push(kanbanCardHref(boardId, cardId));
export const openNewKanban = () => router.push("/kanban/new");
