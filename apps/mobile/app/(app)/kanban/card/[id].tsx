import { Redirect, useLocalSearchParams } from "expo-router";
import { CardScreen } from "@/features/kanban/CardScreen";
import { isSafeId } from "@/features/shared/logic";

/** One card of a board: `/kanban/card/<id>?board=<board>`. */
export default function KanbanCardRoute() {
  const { id, board } = useLocalSearchParams<{ id: string; board?: string }>();
  if (!isSafeId(id) || !isSafeId(board)) return <Redirect href="/kanban" />;
  return <CardScreen key={id} boardId={board} cardId={id} />;
}
