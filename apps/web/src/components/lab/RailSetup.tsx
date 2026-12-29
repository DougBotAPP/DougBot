import type { SidebarView } from "@dougbot/client";
import type { IconName } from "@dougbot/ui";
import { lazy, type ReactNode, Suspense } from "react";

/** A page the rail can hold: its id (`RAIL_PAGES`), name and icon (or a brand's mark). */
export interface RailSetupPage {
  id: string;
  label: string;
  icon: IconName;
  mark?: ReactNode;
}

const loadRailSetup = () => import("./RailSetupBody");
const LazyRailSetupDialogBody = lazy(() => loadRailSetup().then((m) => ({ default: m.RailSetupDialogBody })));
const LazyRailPageChoicesBody = lazy(() => loadRailSetup().then((m) => ({ default: m.RailPageChoicesBody })));

/**
 * "Personalizar a barra lateral" for the rail (docs/adr/doug-0045-simple-mode.md, addendum 2026-12-08): self-split out
 * of the first-screen `sidebar` chunk so dialog UI and mutation helpers load only when opened.
 */
export function RailSetupDialog({
  orgId,
  pages,
  byDefault,
  onClose,
}: {
  orgId: string;
  pages: readonly RailSetupPage[];
  /** The bar before any choice (`railDefault`). */
  byDefault: readonly string[];
  onClose: () => void;
}) {
  return (
    <Suspense fallback={null}>
      <LazyRailSetupDialogBody orgId={orgId} pages={pages} byDefault={byDefault} onClose={onClose} />
    </Suspense>
  );
}

export function RailPageChoices({
  pages,
  byDefault,
  rail,
  save,
}: {
  pages: readonly RailSetupPage[];
  byDefault: readonly string[];
  rail: SidebarView["rail"];
  save: (change: (rail: SidebarView["rail"]) => string[] | null) => void;
}) {
  return (
    <Suspense fallback={null}>
      <LazyRailPageChoicesBody pages={pages} byDefault={byDefault} rail={rail} save={save} />
    </Suspense>
  );
}
