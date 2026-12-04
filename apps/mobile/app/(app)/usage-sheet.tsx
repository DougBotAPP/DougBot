import { UsageSheet } from "@/features/usage/UsageSheet";
import { SheetSurface } from "@/ui";

/** The usage ring's sheet, from the ring at the top of every place (presentation set in `_layout`). */
export default function UsageSheetRoute() {
  return (
    <SheetSurface>
      <UsageSheet />
    </SheetSurface>
  );
}
