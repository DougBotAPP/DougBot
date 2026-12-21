import { type DevLocalProjects, useDevProjects } from "@dougbot/client";
import { Icon } from "@dougbot/ui";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { CommandBlock } from "@/components/command-block";
import { useOrg } from "@/components/org-context";
import { OpenPrefsButton, useIsThisMac } from "@/components/ThisMac";

/**
 * A project in a folder of the computer (docs/adr/doug-0218-local-folder-and-cli.md), under the request's choices: what
 * the copy leaves out, or how the folder is allowed. Allowing happens on the computer itself, never from the site.
 */
export function DevFolder({
  agent,
  listing,
  path,
}: {
  agent: { id: string; name: string; handle: string };
  listing: DevLocalProjects;
  /** The folder chosen; none: how to allow one. */
  path?: string;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const computer = listing.computer;
  const here = useIsThisMac(org.id, computer?.id ?? "");
  const one = useDevProjects(org.id, path ? agent.id : undefined, path);
  const found = one.data?.projects[0];
  if (!computer) return null;
  if (listing.state === "outdated") return <Note>{t("devArea.local.outdated", { computer: computer.name })}</Note>;
  // Off: said with the computer's name already, and the folder is checked again when it is back.
  if (listing.state !== "ready") return null;
  if (path && (found || one.data?.state !== "ready")) {
    return <Note>{t(found?.loose ? "devArea.local.loose" : "devArea.local.copy", { count: found?.loose ?? 0 })}</Note>;
  }
  const app = computer.os === "darwin" || computer.os === "windows";
  return (
    <section className="dev-folder" aria-labelledby="dev-folder">
      <b id="dev-folder">{t("devArea.local.allowTitle", { name: agent.name })}</b>
      {listing.folders.length > 0 && listing.projects.length === 0 && (
        <p>{t("devArea.local.noGit", { computer: computer.name })}</p>
      )}
      {here ? (
        <>
          <p>{t("devArea.local.allowHere")}</p>
          <OpenPrefsButton tab="folders">{t("devArea.local.allowOpen")}</OpenPrefsButton>
        </>
      ) : app ? (
        <p>{t("devArea.local.allowApp", { computer: computer.name })}</p>
      ) : (
        <>
          <p>{t("devArea.local.allowTerminal", { computer: computer.name })}</p>
          <CommandBlock
            command={`${computer.system ? "sudo " : ""}dougbot-runner folders allow ${t("devArea.local.path")} --agent ${agent.handle}`}
          />
        </>
      )}
    </section>
  );
}

function Note({ children }: { children: ReactNode }) {
  return (
    <p className="dev-home__offline ac-iconline">
      <Icon name="folder" size={14} />
      <span>{children}</span>
    </p>
  );
}
