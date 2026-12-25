import { ToolsScreen } from "@/features/shell/ToolsScreen";
import { WideHome } from "@/features/wide/WideHome";
import { usePane } from "@/ui/pane";

/** Ferramentas (`/tools`). */
export default function ToolsTab() {
  // The column beside the page holds it already (docs/adr/doug-0237-big-screens.md).
  return usePane().beside ? <WideHome /> : <ToolsScreen />;
}
