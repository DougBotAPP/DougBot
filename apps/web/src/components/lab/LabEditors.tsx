import { useOrg } from "../org-context";
import { useRailPages } from "./LabShell";
import { ColumnGrip, EditablePages, LayoutEditor, LayoutNotice } from "./LayoutEditor";
import { RailSetupDialog } from "./RailSetup";

export { ColumnGrip, EditablePages, LayoutNotice };

/**
 * "Personalizar a barra lateral", opened by `openRailSetup`: outside the rail (org.$orgId.tsx), so what it changes about
 * the rail never closes it.
 */
export function RailSetup({ onClose }: { onClose: () => void }) {
  const { org } = useOrg();
  const { pages, byDefault } = useRailPages();
  return <RailSetupDialog orgId={org.id} pages={pages} byDefault={byDefault} onClose={onClose} />;
}

export function LayoutPanel() {
  const { pages, byDefault } = useRailPages();
  return <LayoutEditor pages={pages} byDefault={byDefault} />;
}
