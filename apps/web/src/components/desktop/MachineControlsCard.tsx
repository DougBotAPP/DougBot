import type { Machine } from "@dougbot/client";
import { useTabLinkStatus } from "@dougbot/client";
import { machineControlCapabilities } from "@dougbot/client/lib/machine-capabilities";
import { machineReasonText } from "@dougbot/client/lib/machines";
import { Card, CardHeader, Chip, Icon, List } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { useOrg } from "../org-context";
import "../browser/browser.css";

/**
 * Capability overview for a paired personal computer: clearly distinguishes native local app access (`apps`),
 * visual desktop screen control (`desktopUse`), and personal browser tab access via the Chrome extension side panel
 * (`person_browser_*`), surfacing server-side settings (`PERSON_APPS_ENABLED`), platform limits, and next steps.
 */
export function MachineControlsCard({ machine: m }: { machine: Machine }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const show = m.kind !== "managed" && (m.apps != null || m.os === "windows");
  const tabLink = useTabLinkStatus(org.id, show);
  const caps = machineControlCapabilities(m, tabLink.data);
  if (!caps.show) return null;

  const appsChip =
    caps.localApps.kind === "ready" ? (
      <Chip icon="check" tone="done">
        {t("desktop.use.ready")}
      </Chip>
    ) : caps.localApps.kind === "server_disabled" ? (
      <Chip icon="alert" tone="waiting">
        {t("desktop.controls.apps.serverOffChip")}
      </Chip>
    ) : caps.localApps.kind === "unavailable" ? (
      <Chip icon="alert">{t("desktop.use.unavailable")}</Chip>
    ) : (
      <Chip icon="dash">{t("desktop.controls.apps.unknownChip")}</Chip>
    );

  const appsText =
    caps.localApps.kind === "ready"
      ? t("desktop.controls.apps.ready", { name: m.name })
      : caps.localApps.kind === "server_disabled"
        ? t("desktop.controls.apps.serverOff", { name: m.name })
        : caps.localApps.kind === "unavailable"
          ? (machineReasonText(t, m.apps) ?? t("desktop.controls.apps.unavailable"))
          : t("desktop.controls.apps.unknown", { name: m.name });

  const desktopChip =
    caps.desktopUse.kind === "ready" ? (
      <Chip icon="check" tone="done">
        {t("desktop.use.ready")}
      </Chip>
    ) : caps.desktopUse.kind === "switched_off" ? (
      <Chip icon="dash">{t("desktop.use.off")}</Chip>
    ) : caps.desktopUse.kind === "unknown" ? (
      <Chip icon="dash">{t("desktop.controls.apps.unknownChip")}</Chip>
    ) : (
      <Chip icon="alert">{t("desktop.use.unavailable")}</Chip>
    );

  const desktopText =
    caps.desktopUse.kind === "ready"
      ? t("desktop.controls.desktop.ready", { name: m.name })
      : caps.desktopUse.kind === "switched_off"
        ? t("desktop.controls.desktop.off", { name: m.name })
        : caps.desktopUse.kind === "platform_unsupported"
          ? caps.desktopUse.os === "windows"
            ? t("desktop.controls.desktop.windowsUnsupported")
            : t("desktop.controls.desktop.platformUnsupported")
          : caps.desktopUse.kind === "missing_requirements"
            ? (machineReasonText(t, m.desktopUse, "desktop_use_install") ?? t("desktop.use.unavailable"))
            : t("desktop.controls.desktop.unknown");

  const browserChip =
    caps.personalBrowser.kind === "connected" ? (
      <Chip icon="check" tone="done">
        {t("desktop.controls.personalBrowser.connectedChip")}
      </Chip>
    ) : caps.personalBrowser.kind === "disconnected" ? (
      <Chip icon="alert" tone="waiting">
        {t("desktop.controls.personalBrowser.disconnectedChip")}
      </Chip>
    ) : (
      <Chip icon="globe">{t("desktop.controls.personalBrowser.extensionChip")}</Chip>
    );

  const browserText =
    caps.personalBrowser.kind === "connected"
      ? t("desktop.controls.personalBrowser.connected")
      : caps.personalBrowser.kind === "disconnected"
        ? t("desktop.controls.personalBrowser.disconnected")
        : t("desktop.controls.personalBrowser.guidance");

  return (
    <Card aria-labelledby="sec-machine-controls">
      <CardHeader
        id="sec-machine-controls"
        icon="computer"
        title={t("desktop.controls.title")}
        hint={{ name: t("common.about", { label: t("desktop.controls.title") }), text: t("desktop.controls.about") }}
      />
      {caps.targetedOnDemand && (
        <div className="brw-note ac-iconline">
          <Icon name="computer" size={16} />
          <div style={{ flex: 1, minWidth: 0 }}>{t("desktop.controls.targetedNote", { name: m.name })}</div>
        </div>
      )}
      <List className="machine-list" aria-label={t("desktop.controls.title")}>
        <div className="ac-list__row ac-mediarow ac-mediarow--row" data-capability="apps">
          <span className="ac-mediarow__face">
            <span className="newag__ib">
              <Icon name="layers" size={16} />
            </span>
          </span>
          <span className="ac-mediarow__head">
            <span className="machine-folder__name">{t("desktop.controls.apps.title")}</span>
          </span>
          <span className="ac-mediarow__body small muted">{appsText}</span>
          <span className="ac-mediarow__end ac-mediarow__end--wrap">{appsChip}</span>
        </div>
        <div className="ac-list__row ac-mediarow ac-mediarow--row" data-capability="desktopUse">
          <span className="ac-mediarow__face">
            <span className="newag__ib">
              <Icon name="computer" size={16} />
            </span>
          </span>
          <span className="ac-mediarow__head">
            <span className="machine-folder__name">{t("desktop.controls.desktop.title")}</span>
          </span>
          <span className="ac-mediarow__body small muted">{desktopText}</span>
          <span className="ac-mediarow__end ac-mediarow__end--wrap">{desktopChip}</span>
        </div>
        <div className="ac-list__row ac-mediarow ac-mediarow--row" data-capability="personalBrowser">
          <span className="ac-mediarow__face">
            <span className="newag__ib">
              <Icon name="globe" size={16} />
            </span>
          </span>
          <span className="ac-mediarow__head">
            <span className="machine-folder__name">{t("desktop.controls.personalBrowser.title")}</span>
          </span>
          <span className="ac-mediarow__body small muted">{browserText}</span>
          <span className="ac-mediarow__end ac-mediarow__end--wrap">{browserChip}</span>
        </div>
      </List>
    </Card>
  );
}
