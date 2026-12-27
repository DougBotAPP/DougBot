import { APP_ICONS, appIconNameKey } from "@dougbot/client/lib/app-icons";
import { Dialog, DialogBody } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { AgentIconPicture, AppIconPicture, useAppIcon, useAppIconName } from "@/components/app-icon-view";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { useFollowPickedAgent } from "@/hooks/useFollowPickedAgent";
import { type AppIconPick, pickedAgent, setAppIcon } from "@/lib/app-icon";
import { desktopPlatform } from "@/lib/desktop";
import { lookOf } from "@/lib/look";
import { useToast } from "@/lib/toast";

export { AppIconPicture, useAppIcon, useAppIconName, useFollowPickedAgent };

/**
 * Settings › Account › This device › App icon (ADR 0179): the icons, one line each with its picture, then the open
 * workspace's agents side by side, each drawn as the icon it makes; a pick applies at once (the tab's icon, or the
 * desktop app's Dock), like the theme.
 */
export function AppIconDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const { org } = useOrg();
  const agents = useDirectory(org.id).agents;
  const current = useAppIcon();
  const picked = pickedAgent(current);
  const platform = desktopPlatform();
  const hint = !platform ? t("appIcon.hintWeb") : platform === "mac" ? t("appIcon.hintMac") : t("appIcon.hintDesktop");
  const pick = (next: AppIconPick) => {
    if (typeof next === "string" ? next === current : picked?.orgId === org.id && picked.id === next.agent.id) return;
    void setAppIcon(next).catch(() => toast.show(t("appIcon.failed")));
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={t("appIcon.title")}
      description={hint}
      closeLabel={t("common.close")}
      width={440}
    >
      <DialogBody>
        <div role="radiogroup" aria-label={t("appIcon.title")}>
          <div className="app-icons">
            {APP_ICONS.map((id) => (
              // biome-ignore lint/a11y/useSemanticElements: a choice button in a radio group
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={current === id}
                className="app-icons__item"
                onClick={() => pick(id)}
              >
                <span className="ac-radio" data-state={current === id ? "checked" : "unchecked"} aria-hidden="true">
                  {current === id && <span className="ac-radio__dot" />}
                </span>
                <AppIconPicture pick={id} />
                <span className="app-icons__name">{t(appIconNameKey(id))}</span>
              </button>
            ))}
          </div>
          {agents.length > 0 && (
            <>
              <p className="ac-eyebrow app-icons__group">{t("appIcon.agentsOf", { org: org.name })}</p>
              <div className="app-icons__agents">
                {agents.map((agent) => {
                  const on = picked?.orgId === org.id && picked.id === agent.id;
                  const look = lookOf(agent) ?? {};
                  return (
                    // biome-ignore lint/a11y/useSemanticElements: a choice button in a radio group
                    <button
                      key={agent.id}
                      type="button"
                      role="radio"
                      aria-checked={on}
                      className="app-icons__agent"
                      onClick={() => pick({ agent: { orgId: org.id, id: agent.id, name: agent.name, look } })}
                    >
                      <AgentIconPicture look={look} name={agent.name} />
                      <span className="app-icons__agent-name">{agent.name}</span>
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </DialogBody>
    </Dialog>
  );
}
