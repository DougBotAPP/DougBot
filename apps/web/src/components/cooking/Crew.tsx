import type { CookingCrewSetting } from "@dougbot/client";
import { Button, Checkbox, Dialog, DialogBody, DialogFooter } from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { SettingSummary } from "./Specialists";
import { type Role, roles, useWords } from "./words";

export type CrewChoice = Role[] | "auto";
export function CrewDialog({
  value,
  save,
  close,
}: {
  value: CrewChoice;
  save: (crew: CrewChoice) => void;
  close: () => void;
}) {
  const w = useWords(),
    { t } = useTranslation();
  const [choice, set] = useState(value);
  const auto = choice === "auto";
  const chosen = auto ? [] : choice;
  return (
    <Dialog
      open
      title={w("crewTitle")}
      description={w("crewHelp")}
      closeLabel={t("common.close")}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogBody>
        <div className="cook-row">
          <Button size="sm" aria-pressed={auto} variant={auto ? "primary" : "default"} onClick={() => set("auto")}>
            {w("auto")}
          </Button>
          <Button size="sm" onClick={() => set(["qa", "review"])}>
            {w("suggest")}
          </Button>
          <Button
            size="sm"
            aria-pressed={!auto && !chosen.length}
            variant={!auto && !chosen.length ? "primary" : "default"}
            onClick={() => set([])}
          >
            {w("solo")}
          </Button>
        </div>
        <div className="cook-specialties">
          {(Object.keys(roles) as Role[]).map((role) => {
            const checked = chosen.includes(role);
            return (
              <label key={role} htmlFor={`crew-${role}`}>
                <Checkbox
                  id={`crew-${role}`}
                  checked={checked}
                  disabled={!checked && chosen.length >= 3}
                  onCheckedChange={() =>
                    set((prev) =>
                      prev === "auto"
                        ? [role]
                        : prev.includes(role)
                          ? prev.filter((v) => v !== role)
                          : prev.length < 3
                            ? [...prev, role]
                            : prev,
                    )
                  }
                />
                <span>
                  {roles[role]} · {w(role === "review" ? "reviewer" : role)}
                </span>
              </label>
            );
          })}
        </div>
        <span aria-live="polite">
          {auto ? w("autoRules") : `${chosen.length}/3 · ${w("manualCost")}`} {w("crewRules")}
        </span>
      </DialogBody>
      <DialogFooter>
        <Button onClick={close}>{t("common.cancel")}</Button>
        <Button variant="primary" onClick={() => save(choice)}>
          {w("useCrew")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

export function CrewSummary({
  settings,
  crew,
  consulted = [],
  autoCrew,
}: {
  settings?: CookingCrewSetting[];
  crew: Role[];
  consulted?: Role[];
  autoCrew?: boolean;
}) {
  const w = useWords();
  const visible = autoCrew ? consulted : crew;
  return (
    <div className="cook-section">
      <strong>{w("crewTitle")}</strong>
      {settings && <SettingSummary settings={settings} />}
      {autoCrew && <span>{w("autoRules")}</span>}
      {crew.length || autoCrew ? (
        <>
          {visible.length > 0 && (
            <ul>
              {visible.map((role) => (
                <li key={role}>
                  {roles[role]} · {w(role === "review" ? "reviewer" : role)}
                  {consulted.includes(role) && ` · ${w("consulted")}`}
                </li>
              ))}
            </ul>
          )}
          <span className="cook-note">
            {!autoCrew && w("manualCost")} {w("crewRules")}
          </span>
        </>
      ) : (
        w("solo")
      )}
    </div>
  );
}

export function QuickStart({ storageKey }: { storageKey: string }) {
  const w = useWords();
  const [hidden, hide] = useState(() => {
    try {
      return localStorage.getItem(storageKey) === "1";
    } catch {
      return false;
    }
  });
  if (hidden) return null;
  return (
    <div className="cook-tip">
      <span>{w("quick")}</span>
      <Button
        iconOnly
        icon="close"
        size="sm"
        variant="ghost"
        aria-label={w("hideQuick")}
        onClick={() => {
          hide(true);
          try {
            localStorage.setItem(storageKey, "1");
          } catch {
            /* Storage is optional. */
          }
        }}
      />
    </div>
  );
}

export function Guide({
  close,
  projects,
  team,
  folder,
  crew,
}: {
  close: () => void;
  projects: () => void;
  team?: () => void;
  folder?: () => void;
  crew?: () => void;
}) {
  const w = useWords(),
    { t } = useTranslation();
  return (
    <Dialog
      open
      title={w("guide")}
      description={w("quick")}
      onOpenChange={(v) => {
        if (!v) close();
      }}
      closeLabel={t("common.close")}
    >
      <DialogBody>
        <strong>{w("projects")}</strong>
        <span>{w("folderExplanation")}</span>
        <div className="cook-row">
          <Button icon="list" size="sm" onClick={projects}>
            {w("projects")}
          </Button>
          {folder && (
            <Button icon="drive" size="sm" onClick={folder}>
              {w("work")}
            </Button>
          )}
        </div>
        <strong>{w("leader")}</strong>
        <span>{w("guideLimits")}</span>
        {team && (
          <div>
            <Button size="sm" icon="members" onClick={team}>
              {w("team")}
            </Button>
          </div>
        )}
        {crew && (
          <>
            <strong>{w("crewTitle")}</strong>
            <span>{w("crewRules")}</span>
            <div>
              <Button size="sm" icon="sparkle" onClick={crew}>
                {w("crew")}
              </Button>
            </div>
          </>
        )}
        <strong>{w("proposal")}</strong>
        <span>{w("guideApproval")}</span>
      </DialogBody>
      <DialogFooter>
        <Button variant="primary" onClick={close}>
          {t("common.close")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
