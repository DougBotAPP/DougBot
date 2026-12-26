import { type MarketplaceOperationView, useInstallMarketplaceOperation } from "@dougbot/client";
import { Alert, Button, Card, Chip } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { useOperationInstalled } from "./hooks";
import { Tags } from "./parts";
import { categoryName, useMarketplaceError, useMarketplaceWords } from "./words";

/** The members' faces, for the card and the dialog. */
export const operationFaces = (op: MarketplaceOperationView) =>
  op.members.map((m) => ({ name: m.title, handle: m.key, role: m.role, appearance: m.appearance ?? undefined }));

/**
 * An operation on the Marketplace (docs/adr/doug-0114-marketplace-bots-skills.md, addendum 2026-12-07): a whole team for
 * one project. A sector can be installed from the card or customized in the details.
 */
export function OperationCard({
  operation,
  canInstall,
  onInstall,
}: {
  operation: MarketplaceOperationView;
  canInstall: boolean;
  onInstall: () => void;
}) {
  const w = useMarketplaceWords();
  const routines = operation.members.reduce((n, m) => n + m.routines.length, 0);
  return (
    <Card as="article" className="mp-card mp-op" aria-label={operation.name}>
      <div className="mp-card__head ac-actline">
        <b className="mp-card__name">{operation.name}</b>
        <span className="mp-chips">
          <Chip>{categoryName(w, operation.category)}</Chip>
          <Chip>{w.visibility.curated}</Chip>
        </span>
      </div>
      <ul className="mp-op__faces" aria-label={w.operation.who}>
        {operationFaces(operation).map((face) => (
          <li key={face.handle}>
            <AgentAvatar agent={face} size="sm" name={face.name} />
          </li>
        ))}
      </ul>
      <p className="mp-card__about">{operation.summary}</p>
      <p className="mp-card__meta">
        {[
          w.operation.team(operation.members.length),
          operation.guide ? w.operation.paused(routines) : w.operation.routines(routines),
        ].join(" · ")}
      </p>
      <Tags tags={operation.tags} />
      {operation.guide ? (
        <SectorActions operation={operation} canInstall={canInstall} onDetails={onInstall} />
      ) : (
        <div className="mp-card__acts ac-acts">
          <Button variant="primary" size="sm" aria-label={w.operation.installNamed(operation.name)} onClick={onInstall}>
            {canInstall ? w.operation.install : w.details}
          </Button>
        </div>
      )}
    </Card>
  );
}

function SectorActions({
  operation,
  canInstall,
  onDetails,
}: {
  operation: MarketplaceOperationView;
  canInstall: boolean;
  onDetails: () => void;
}) {
  const { i18n } = useTranslation();
  const { org } = useOrg();
  const w = useMarketplaceWords();
  const say = useMarketplaceError();
  const install = useInstallMarketplaceOperation(org.id);
  const { installed, openLead } = useOperationInstalled();
  const leadId = operation.installedLeadId ?? install.data?.agents.find((a) => a.lead)?.id;
  return (
    <>
      {install.isError && <Alert>{say(install.error)}</Alert>}
      <div className="mp-card__acts ac-acts">
        {leadId ? (
          <Button size="sm" variant="primary" onClick={() => openLead(leadId)}>
            {w.operation.openLead}
          </Button>
        ) : (
          canInstall && (
            <Button
              size="sm"
              variant="primary"
              aria-label={w.operation.installNamed(operation.name)}
              loading={install.isPending}
              disabled={install.isPending}
              onClick={() =>
                install.mutate(
                  { itemId: operation.id, input: { project: operation.name, startNow: false, locale: i18n.language } },
                  { onSuccess: installed },
                )
              }
            >
              {w.operation.install}
            </Button>
          )
        )}
        <Button size="sm" disabled={install.isPending} onClick={onDetails}>
          {w.details}
        </Button>
      </div>
    </>
  );
}
