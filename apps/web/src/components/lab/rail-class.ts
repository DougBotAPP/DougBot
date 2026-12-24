import type { SidebarView } from "@dougbot/client";
import { cx } from "@dougbot/ui/boot";

/** The rail's column as the person keeps it (docs/adr/doug-0227-sidebar-choices.md), for the rail and what holds its place. */
export const railClass = (view?: Pick<SidebarView, "railLook" | "railSide">) =>
  cx("lab-rail", view?.railLook === "names" && "lab-rail--names", view?.railSide === "left" && "lab-rail--left");
