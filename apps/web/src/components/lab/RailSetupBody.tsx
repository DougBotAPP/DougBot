import { type SidebarView, useSetSidebarView, useSidebarView, useWhatsApp } from "@dougbot/client";
import { moveRailPage, RAIL_FIXED, railSplit, withRailPage } from "@dougbot/client/lib/rail-pages";
import { whatsappMine } from "@dougbot/client/lib/whatsapp-shown";
import { Button, Dialog, DialogBody, DialogFooter, Icon, Segmented, Switch } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { COMPACT_QUERY, useMediaQuery, useNavDrawer } from "../NavDrawer";
import { useHiddenTools } from "../sidebar-setup-hooks";
import type { RailSetupPage } from "./RailSetup";

type Place = "always" | "more";
type Look = NonNullable<SidebarView["railLook"]>;
type Side = NonNullable<SidebarView["railSide"]>;

/** Lazy body of `RailSetupDialog` kept out of the first-screen `sidebar` chunk. */
export function RailSetupDialogBody({
  orgId,
  pages,
  byDefault,
  onClose,
}: {
  orgId: string;
  pages: readonly RailSetupPage[];
  byDefault: readonly string[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const view = useSidebarView(orgId);
  const setView = useSetSidebarView(orgId);
  const save = (change: (rail: string[] | null | undefined) => string[] | null) =>
    setView((now) => ({ ...now, rail: change(now.rail) }));
  const compact = useMediaQuery(COMPACT_QUERY);
  const look: Look = view.railLook ?? "icons";
  const side: Side = view.railSide ?? "right";
  const changed = Boolean(view.rail) || look !== "icons" || side !== "right" || Boolean(view.whatsapp);
  // Asked only of who has a number to show there, and never in a phone's browser, which has no sidebar.
  const hiddenTools = useHiddenTools();
  const whatsapp = useWhatsApp(orgId).data;
  const phone = Boolean(useNavDrawer()?.mobileWeb);
  const hasNumber = !phone && !hiddenTools.includes("whatsapp") && whatsappMine(whatsapp).length > 0;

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
        {(!compact || hasNumber) && (
          <div className="sidebar-setup__looks">
            {!compact && (
              <>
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
              </>
            )}
            {hasNumber && (
              <div className="settings-row">
                <span className="settings-row__text">
                  <label className="settings-row__label" htmlFor="rail-setup-whatsapp">
                    {t("shell.sidebarSetup.whatsapp")}
                  </label>
                  <span className="settings-row__status">{t("shell.sidebarSetup.whatsappHint")}</span>
                </span>
                <Switch
                  id="rail-setup-whatsapp"
                  checked={Boolean(view.whatsapp)}
                  onCheckedChange={(whatsapp) => setView((now) => ({ ...now, whatsapp }))}
                />
              </div>
            )}
          </div>
        )}
        <RailPageChoicesBody pages={pages} byDefault={byDefault} rail={view.rail} save={save} />
      </DialogBody>
      <DialogFooter>
        <Button
          variant="ghost"
          icon="undo"
          disabled={!changed}
          onClick={() =>
            setView((now) => ({ ...now, rail: null, railLook: "icons", railSide: "right", whatsapp: false }))
          }
        >
          {t("shell.sidebarSetup.reset")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

export function RailPageChoicesBody({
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
  const { t } = useTranslation();
  const { bar } = railSplit(pages, rail, byDefault);
  const barIds = bar.map((p) => p.id);
  const barIdSet = new Set(barIds);
  const rows = [...bar, ...pages.filter((p) => !barIdSet.has(p.id))].filter((p) => p.id !== RAIL_FIXED);
  const shownOnBar = barIds.filter((id) => id !== RAIL_FIXED);
  const shownIndex = new Map(shownOnBar.map((id, idx) => [id, idx] as const));
  return (
    <ul className="sidebar-setup" data-rail-setup>
      {rows.map((p) => {
        const on = barIdSet.has(p.id);
        const at = shownIndex.get(p.id) ?? -1;
        // An arrow shows only where it moves something: a page under "…" has no place on the bar to change.
        const up = on && at > 0;
        const down = on && at >= 0 && at < shownOnBar.length - 1;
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
  );
}
