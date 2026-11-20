import { Redirect, useLocalSearchParams } from "expo-router";
import { BoardScreen } from "@/features/kanban/BoardScreen";
import { isSafeId } from "@/features/shared/logic";

/** One board (`/kanban/<id>`), from Quadros. */
export default function KanbanBoardRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  if (!isSafeId(id)) return <Redirect href="/kanban" />;
  return <BoardScreen key={id} id={id} />;
}
