import type { MarketplaceOperationView } from "@dougbot/client";
import { useCatalog, useInstallMarketplaceOperation } from "@dougbot/client";
import { handleExample } from "@dougbot/client/lib/marketplace-view";
import {
  Alert,
  Button,
  Checkbox,
  Chip,
  Dialog,
  DialogBody,
  DialogFooter,
  Field,
  FoldRow,
  GroupHeading,
  Input,
  List,
} from "@dougbot/ui";
import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { ConnectorIcon } from "@/components/connector-icon";
import { useOrg } from "@/components/org-context";
import { proposedRoutineWhen } from "@/lib/recurrence";
import { useOperationInstalled } from "./hooks";
import { operationFaces } from "./OperationCard";
import { useMarketplaceError, useMarketplaceWords } from "./words";

/**
 * Installing an operation (docs/adr/doug-0114-marketplace-bots-skills.md, addendum 2026-12-07): who comes and what
 * each does on its own, the project's name, and whether the routines start now.
 */
export function OperationDialog({
  operation,
  canInstall,
  onClose,
}: {
  operation: MarketplaceOperationView;
  canInstall: boolean;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const w = useMarketplaceWords();
  const say = useMarketplaceError();
  const { installed, openLead } = useOperationInstalled();
  const install = useInstallMarketplaceOperation(org.id);
  const catalog = useCatalog();
  // Only what this server knows, by name and logo: an id never reaches a person.
  const apps = useMemo(() => {
    const connectors = catalog.data?.connectors;
    if (!connectors || operation.connectors.length === 0) return [];
    const byId = new Map<string, (typeof connectors)[number]>();
    for (const c of connectors) if (!byId.has(c.id)) byId.set(c.id, c);
    return operation.connectors.flatMap((cid) => byId.get(cid) ?? []);
  }, [catalog.data?.connectors, operation.connectors]);
  const id = useId();
  const initialProject = operation.guide ? operation.name : "";
  const [project, setProject] = useState(initialProject);
  const existingLead = project.trim() === initialProject ? operation.installedLeadId : undefined;
  const [startNow, setStartNow] = useState(false);
  const faces = useMemo(() => operationFaces(operation), [operation]);
  const lead = useMemo(() => operation.members.find((m) => m.lead) ?? operation.members[0], [operation.members]);
  const close = () => {
    if (!install.isPending) onClose();
  };
  const submit = () => {
    const name = project.trim();
    if (!name || install.isPending) return;
    if (existingLead) {
      onClose();
      openLead(existingLead);
      return;
    }
    install.mutate(
      { itemId: operation.id, input: { project: name, startNow, locale: i18n.language } },
      {
        onSuccess: (res) => {
          installed(res);
          onClose();
        },
      },
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && close()}
      title={operation.guide ? operation.name : w.operation.title(operation.name)}
      subtitle={operation.summary}
      closeLabel={w.close}
      width={680}
      unsaved={project.trim() !== initialProject}
    >
      <DialogBody className="mp-detail">
        <p className="mp-facts__about">{operation.description}</p>
        <section aria-labelledby={`${id}-who`}>
          <GroupHeading id={`${id}-who`} title={w.operation.who} level={3} count={operation.members.length} />
          <List aria-label={w.operation.who}>
            {operation.members.map((m, i) => (
              <FoldRow
                key={m.key}
                face={<AgentAvatar agent={faces[i] ?? { name: m.title }} size="sm" name={m.title} />}
                title={
                  <span className="mp-op__member">
                    <b>{m.title}</b>
                    {m.lead && <Chip tone="done">{w.operation.lead}</Chip>}
                  </span>
                }
              >
                <p className="mp-facts__about">{m.summary}</p>
                {m.skills.length > 0 && (
                  <p className="mp-card__meta">
                    {w.bot.skills}: {m.skills.map((s) => s.name).join(", ")}
                  </p>
                )}
                {m.routines.map((r) => (
                  <p key={r.name} className="mp-card__meta">
                    {r.name} · {/* Installed routines run in the installer's zone, so the hour stands alone. */}
                    {proposedRoutineWhen(
                      t,
                      i18n.language,
                      { rule: r.rule, cron: r.cron, schedule: r.cron },
                      undefined,
                      false,
                    )}
                  </p>
                ))}
              </FoldRow>
            ))}
          </List>
          {lead && <p className="mp-card__meta">{w.operation.reportsTo}</p>}
        </section>
        {operation.guide &&
          (["indicators", "examples", "checklist"] as const).map((part) => (
            <section key={part} aria-labelledby={`${id}-${part}`}>
              <GroupHeading id={`${id}-${part}`} title={w.operation[part]} level={3} />
              <ul className="mp-op__guide mp-facts__about">
                {operation.guide?.[part].map((line, i) => (
                  <li key={line}>
                    {part === "checklist" ? (
                      <IntegrationCheck
                        storageKey={`mp-check:${org.id}:${me.user.id}:${operation.id}:${i}`}
                        line={line}
                      />
                    ) : (
                      line
                    )}
                  </li>
                ))}
              </ul>
            </section>
          ))}
        {apps.length > 0 && (
          <section aria-labelledby={`${id}-apps`}>
            <GroupHeading id={`${id}-apps`} title={w.operation.connectors} level={3} />
            <ul className="mp-op__apps">
              {apps.map((app) => (
                <li key={app.id} className="ac-iconline">
                  <ConnectorIcon def={app} label={app.label} />
                  <span>{app.label}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
        {canInstall ? (
          <div className="mp-custom">
            <Field label={w.operation.project} example={operation.guide ? undefined : w.operation.projectExample}>
              <Input
                value={project}
                maxLength={40}
                autoFocus={!operation.guide}
                onChange={(e) => setProject(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") submit();
                }}
              />
            </Field>
            {project.trim() && lead && (
              <p className="mp-card__meta">
                {w.operation.handles} <span className="mp-op__handle">@{handleExample(project, lead.key)}</span>.
              </p>
            )}
            {operation.guide ? (
              <p className="mp-card__meta">{w.operation.reviewFirst}</p>
            ) : (
              <>
                <span className="mp-check">
                  <Checkbox id={`${id}-start`} checked={startNow} onCheckedChange={setStartNow} />
                  <label htmlFor={`${id}-start`}>{w.operation.startNow}</label>
                </span>
                {!startNow && <p className="mp-card__meta">{w.operation.startLater}</p>}
              </>
            )}
          </div>
        ) : (
          <Alert tone="neutral" icon="info">
            {w.operation.noInstall}
          </Alert>
        )}
        {install.isError && <Alert>{say(install.error)}</Alert>}
      </DialogBody>
      <DialogFooter bar>
        <Button disabled={install.isPending} onClick={close}>
          {w.cancel}
        </Button>
        {canInstall && (
          <Button
            variant="primary"
            loading={install.isPending}
            disabled={!project.trim() || install.isPending}
            onClick={submit}
          >
            {existingLead ? w.operation.openLead : w.operation.install}
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  );
}

function readChecklistItem(storageKey: string, line: string): boolean {
  try {
    if (localStorage.length === 0) return false;
    return localStorage.getItem(storageKey) === line;
  } catch {
    return false;
  }
}

function writeChecklistItem(storageKey: string, line: string, on: boolean): void {
  try {
    const current = localStorage.length === 0 ? null : localStorage.getItem(storageKey);
    if (on) {
      if (current === line) return;
      localStorage.setItem(storageKey, line);
    } else {
      if (current === null) return;
      localStorage.removeItem(storageKey);
    }
  } catch {
    /* Storage unavailable, keep the current dialog usable. */
  }
}

/** A personal checklist on this device. Checking an item never grants access to the app. */
function IntegrationCheck({ storageKey, line }: { storageKey: string; line: string }) {
  const id = useId();
  const [checked, setChecked] = useState(() => readChecklistItem(storageKey, line));
  const toggle = (on: boolean) => {
    if (on === checked) return;
    setChecked(on);
    writeChecklistItem(storageKey, line, on);
  };
  return (
    <span className="mp-check">
      <Checkbox id={id} checked={checked} onCheckedChange={toggle} />
      <label htmlFor={id}>{line}</label>
    </span>
  );
}
