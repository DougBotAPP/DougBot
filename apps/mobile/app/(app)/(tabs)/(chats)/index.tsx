import { ChatsScreen } from "@/features/chats/ChatsScreen";
import { WideHome } from "@/features/wide/WideHome";
import { usePaneHome } from "@/ui/pane";

/** Conversas (the home: `/`). */
export default function ChatsTab() {
  // The column beside the page holds it already, on show or put away (docs/adr/doug-0237-big-screens.md).
  return usePaneHome() ? <WideHome /> : <ChatsScreen />;
}
