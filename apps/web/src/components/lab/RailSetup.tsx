import { type SidebarView, useSetSidebarView, useSidebarView } from "@dougbot/client";
import { moveRailPage, RAIL_FIXED, railSplit, withRailPage } from "@dougbot/client/lib/rail-pages";
import { Button, Dialog, DialogBody, DialogFooter, Icon, type IconName, Segmented } from "@dougbot/ui";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { COMPACT_QUERY, useMediaQuery } from "../NavDrawer";

/** A page the rail can hold: its id (`RAIL_PAGES`), name and icon (or a brand's mark). */
export interface RailSetupPage {
  id: string;
  label: string;
  icon: IconName;
  mark?: ReactNode;
}

type Place = "always" | "more";
type Look = NonNullable<SidebarView["railLook"]>;
type Side = NonNullable<SidebarView["railSide"]>;

/**
 * "Personalizar a barra lateral" for the rail (docs/adr/doug-0045-simple-mode.md, addendum 2026-12-08): every page this
 * person has here, each on the bar ("Sempre") or under "…" ("Em Mais"), the bar's in their order; Início always leads.
 * Over them, how the rail looks (docs/adr/doug-0227-sidebar-choices.md), not asked on a phone, whose drawer has no
 * column to change. All of it is the person's own on every device (`SidebarView`); "Restaurar o padrão" goes back to
 * everyone's.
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
  const { t } = useTranslation();
  const view = useSidebarView(orgId);
  const setView = useSetSidebarView(orgId);
  const { bar } = railSplit(pages, view.rail, byDefault);
  const barIds = bar.map((p) => p.id);
  const rows = [...bar, ...pages.filter((p) => !barIds.includes(p.id))].filter((p) => p.id !== RAIL_FIXED);
  const save = (change: (rail: string[] | null | undefined) => string[] | null) =>
    setView((now) => ({ ...now, rail: change(now.rail) }));
  const compact = useMediaQuery(COMPACT_QUERY);
  const look: Look = view.railLook ?? "icons";
  const side: Side = view.railSide ?? "right";
  const changed = Boolean(view.rail) || look !== "icons" || side !== "right";
  const shownOnBar = barIds.filter((id) => id !== RAIL_FIXED);
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (next) return;
        onClose();
        // The rail changed sides, and with it went the button this was opened from: the focus goes to the new one.
        requestAnimationFrame(() => {
          if (document.activeElement === document.body)
            document.querySelector<HTMLElement>("[data-rail-more]")?.focus({ preventScroll: true });
        });
      }}
      title={t("shell.customizeSidebar")}
      closeLabel={t("common.close")}
      width={640}
    >
      <DialogBody>
        {!compact && (
          <div className="sidebar-setup__looks">
            <div className="settings-row">
              <span className="settings-row__text">
                <span className="settings-row__label">{t("shell.sidebarSetup.look")}</span>
              </span>
              <Segmented<Look>
                size="sm"
                label={t("shell.sidebarSetup.look")}
                value={look}
                onValueChange={(railLook) => setView((now) => ({ ...now, railLook }))}
                options={[
                  { value: "icons", label: t("shell.sidebarSetup.looks.icons") },
                  { value: "names", label: t("shell.sidebarSetup.looks.names") },
                ]}
              />
            </div>
            <div className="settings-row">
              <span className="settings-row__text">
                <span className="settings-row__label">{t("shell.sidebarSetup.side")}</span>
              </span>
              <Segmented<Side>
                size="sm"
                label={t("shell.sidebarSetup.side")}
                value={side}
                onValueChange={(railSide) => setView((now) => ({ ...now, railSide }))}
                options={[
                  { value: "right", label: t("shell.sidebarSetup.sides.right") },
                  { value: "left", label: t("shell.sidebarSetup.sides.left") },
                ]}
              />
            </div>
          </div>
        )}
        <ul className="sidebar-setup" data-rail-setup>
          {rows.map((p) => {
            const on = barIds.includes(p.id);
            const at = shownOnBar.indexOf(p.id);
            // An arrow shows only where it moves something: a page under "…" has no place on the bar to change.
            const up = on && at > 0;
            const down = on && at < shownOnBar.length - 1;
            return (
              <li key={p.id} className="sidebar-setup__row" data-page={p.id}>
                <span className="settings-row__icon" aria-hidden="true">
                  {p.mark ?? <Icon name={p.icon} size={16} />}
                </span>
                <span className="sidebar-setup__name">{p.label}</span>
                <Segmented<Place>
                  block
                  size="sm"
                  label={p.label}
                  value={on ? "always" : "more"}
                  onValueChange={(place) => save((rail) => withRailPage(rail, p.id, place === "always", byDefault))}
                  options={[
                    { value: "always", label: t("shell.sidebarSetup.always") },
                    { value: "more", label: t("shell.sidebarSetup.more") },
                  ]}
                />
                <span className="sidebar-setup__moves">
                  <Button
                    size="sm"
                    variant="ghost"
                    iconOnly
                    icon="chevronUp"
                    aria-label={`${t("contextMenu.moveUp")}: ${p.label}`}
                    disabled={!up}
                    data-idle={!up || undefined}
                    onClick={() => save((rail) => moveRailPage(rail, barIds, p.id, -1, byDefault))}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    iconOnly
                    icon="chevronDown"
                    aria-label={`${t("contextMenu.moveDown")}: ${p.label}`}
                    disabled={!down}
                    data-idle={!down || undefined}
                    onClick={() => save((rail) => moveRailPage(rail, barIds, p.id, 1, byDefault))}
                  />
                </span>
              </li>
            );
          })}
        </ul>
      </DialogBody>
      <DialogFooter>
        <Button
          variant="ghost"
          icon="undo"
          disabled={!changed}
          onClick={() => setView((now) => ({ ...now, rail: null, railLook: "icons", railSide: "right" }))}
        >
          {t("shell.sidebarSetup.reset")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
