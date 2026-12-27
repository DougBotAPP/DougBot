import { appIconNameKey } from "@dougbot/client/lib/app-icons";
import type { AgentAppearance } from "@dougbot/ui";
import { useEffect, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { agentIconPicture } from "@/lib/agent-app-icon";
import { type AppIconPick, appIcon, appIconPicture, onAppIconChange } from "@/lib/app-icon";

/** The picked icon, kept in step with the store (lib/app-icon.ts). */
export const useAppIcon = () => useSyncExternalStore(onAppIconChange, appIcon, appIcon);

/** An agent drawn as the app icon (lib/agent-app-icon.ts), the size of the others; blank while it is drawn. */
export function AgentIconPicture({
  look,
  name,
  className,
}: {
  look: AgentAppearance;
  name?: string;
  className?: string;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const key = `${name ?? ""}|${look.shape ?? ""}|${look.color ?? ""}|${look.eyes ?? ""}|${look.accessory ?? ""}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: redrawn when the look's parts change (`key`)
  useEffect(() => {
    let live = true;
    void agentIconPicture(look, 160, name).then((url) => live && setSrc(url));
    return () => {
      live = false;
    };
  }, [key]);
  const cls = ["app-icon-pic", className].filter(Boolean).join(" ");
  return src ? <img src={src} alt="" className={cls} /> : <span className={cls} aria-hidden="true" />;
}

/** A pick's picture in iOS's shape (the corners round like a home screen's): an icon's, or the agent's. */
export function AppIconPicture({ pick, className }: { pick: AppIconPick; className?: string }) {
  if (typeof pick !== "string")
    return <AgentIconPicture look={pick.agent.look} name={pick.agent.name} className={className} />;
  return <img src={appIconPicture(pick)} alt="" className={["app-icon-pic", className].filter(Boolean).join(" ")} />;
}

/** A pick's name: the icon's, or the agent's. */
export function useAppIconName(pick: AppIconPick) {
  const { t } = useTranslation();
  return typeof pick === "string" ? t(appIconNameKey(pick)) : pick.agent.name;
}
