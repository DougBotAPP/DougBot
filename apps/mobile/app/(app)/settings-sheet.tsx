import { SettingsSheet } from "@/features/shell/SettingsSheet";
import { SheetSurface } from "@/ui";

/** Settings from the person's face at the top of every place (rule 4 of the redesign; presentation set in `_layout`). */
export default function SettingsSheetRoute() {
  return (
    <SheetSurface>
      <SettingsSheet />
    </SheetSurface>
  );
}
