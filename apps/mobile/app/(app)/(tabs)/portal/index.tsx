import { PortalScreen } from "@/features/portal/PortalScreen";
import { WideHome } from "@/features/wide/WideHome";
import { usePaneBeside } from "@/ui/pane";

/** Portal (ADR 9001): every client at a glance, as the web sidebar's Portal. */
export default function PortalTab() {
  // The column beside the page holds it already (docs/adr/doug-0237-big-screens.md).
  return usePaneBeside() ? <WideHome /> : <PortalScreen />;
}
