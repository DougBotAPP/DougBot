import { type CookingQueue, type MissionEligibleAgent, useBindCookingFolder, useCookingChange } from "@dougbot/client";
import { Button, Dialog, DialogBody, DialogFooter, Field, Input, Select } from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { useWords } from "./words";

type Item = {
  id: string;
  name: string;
  path?: string;
  missions?: { id: string; title: string; state: string; leader?: string }[];
};
export function Directory({
  items,
  current,
  select,
  disabled = false,
  folders = false,
  mission,
}: {
  items: Item[];
  current: string;
  select: (id: string, mission?: string) => void;
  mission?: string;
  disabled?: boolean;
  folders?: boolean;
}) {
  const w = useWords();
  const [query, search] = useState("");
  const label = w(folders ? "filterFolders" : "filterProjects");
  const matches = (value?: string) => value?.toLowerCase().includes(query.trim().toLowerCase());
  const found = items.flatMap((item) => {
    if (matches(item.name) || matches(item.path)) return [item];
    const missions = item.missions?.filter((m) => matches(m.title) || matches(m.leader));
    return missions?.length ? [{ ...item, missions }] : [];
  });
  return (
    <>
      <Input
        aria-label={label}
        placeholder={folders ? label : w("quickFind")}
        value={query}
        onChange={(e) => search(e.target.value)}
      />
      <div className="cook-list cook-directory">
        {!found.length && <span className="cook-note">{w("noResults")}</span>}
        {found.map((item) => (
          <div className="cook-branch" key={item.id}>
            <Button
              variant="ghost"
              disabled={disabled}
              aria-pressed={current === item.id}
              onClick={() => select(item.id)}
            >
              <span className="cook-path">
                {item.name}
                {item.path && item.path !== item.name && <small className="cook-note">{item.path}</small>}
              </span>
            </Button>
            {item.missions?.map((m) => (
              <button
                className="cook-child"
                key={m.id}
                type="button"
                disabled={disabled}
                aria-current={mission === m.id ? "page" : undefined}
                onClick={() => select(item.id, m.id)}
              >
                <span>{m.title}</span>
                <small>{[m.leader, m.state].filter(Boolean).join(" · ")}</small>
              </button>
            ))}
          </div>
        ))}
      </div>
    </>
  );
}
type Common = { queue: CookingQueue; close: () => void };
export function FolderDialog({
  projectId,
  current,
  queue,
  close,
  locked,
}: { projectId: string; current: string; locked: boolean } & Common) {
  const { org } = useOrg(),
    bind = useBindCookingFolder(org.id),
    w = useWords(),
    { t } = useTranslation();
  const [pick, select] = useState(current);
  const pending = bind.isPending;
  const entries = queue.folders ?? [];
  const unavailable = locked || pending || !queue.folders;
  return (
    <Dialog
      open
      title={w("work")}
      description={w("folderExplanation")}
      closeLabel={t("common.close")}
      onOpenChange={(open) => {
        if (!open && !pending) close();
      }}
    >
      <DialogBody>
        {locked && <span role="status">{w("lockFolder")}</span>}
        <Directory
          folders
          items={entries.map((f) => ({ ...f, path: f.ready === false ? w("prepare") : undefined }))}
          current={pick}
          select={select}
          disabled={unavailable}
        />
        {bind.isError && <ErrorState error={bind.error} />}
      </DialogBody>
      <DialogFooter>
        <Button
          disabled={unavailable}
          icon="plus"
          onClick={() => bind.mutate({ projectId, create: true }, { onSuccess: close })}
        >
          {w("newFolder")}
        </Button>
        <Button
          variant="primary"
          disabled={
            unavailable ||
            !entries.some((f) => f.id === pick) ||
            (pick === current && entries.find((f) => f.id === pick)?.ready !== false)
          }
          onClick={() => bind.mutate({ projectId, folderId: pick }, { onSuccess: close })}
        >
          {w("bind")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
export function LimitsDialog({ agents, queue, close }: { agents: MissionEligibleAgent[] } & Common) {
  const { org } = useOrg(),
    change = useCookingChange(org.id),
    w = useWords(),
    { t } = useTranslation();
  const [selected, setAgent] = useState(agents[0]?.agentId ?? "");
  const entry = queue.agentLimits?.find((a) => a.agentId === selected);
  const [value, set] = useState("");
  const current = value || String(entry?.maxProjects ?? 1);
  const pending = change.isPending;
  return (
    <Dialog
      open
      title={w("limits")}
      description={w("limitScope")}
      closeLabel={t("common.close")}
      onOpenChange={(open) => {
        if (!open && !pending) close();
      }}
    >
      <DialogBody>
        {agents.length ? (
          <>
            <Field label={w("owner")}>
              <Select
                disabled={pending}
                options={agents.map((a) => ({ label: a.name, value: a.agentId }))}
                value={selected}
                onValueChange={(id) => {
                  setAgent(id);
                  set("");
                  change.reset();
                }}
              />
            </Field>
            <Field label={w("parallel")}>
              <Select
                disabled={pending}
                value={current}
                onValueChange={set}
                options={Array.from({ length: 16 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))}
              />
            </Field>
            <span className="cook-note">
              {entry ? `${w("openProjects")} · ${entry.activeProjects}/${entry.maxProjects}` : w("unset")}
            </span>
          </>
        ) : (
          <span>{w("noAgent")}</span>
        )}
        {change.isError && <ErrorState error={change.error} />}
      </DialogBody>
      <DialogFooter>
        <Button disabled={pending} onClick={close}>
          {t("common.cancel")}
        </Button>
        <Button
          variant="primary"
          loading={pending}
          disabled={pending || !queue.agentLimits || !agents.some((a) => a.agentId === selected)}
          onClick={() =>
            change.mutate(
              { action: "agentLimit", agentId: selected, maxProjects: Number(current) },
              { onSuccess: close },
            )
          }
        >
          {w("saveLimit")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
