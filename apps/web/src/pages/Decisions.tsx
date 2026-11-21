import type { Proposal } from "@dougbot/client";
import { ApiError, useApi, useDecideProposal, useProposals } from "@dougbot/client";
import { DECISION_FILTERS, type DecisionFilter, matchesQuery } from "@dougbot/client/lib/decisions";
import { errorText } from "@dougbot/client/lib/errors";
import { relativeTime } from "@dougbot/client/lib/format";
import { isOpen, proposalTitle, proposalWhy, proposerOf, sortProposals } from "@dougbot/client/lib/proposals";
import { shownName } from "@dougbot/client/lib/shown-name";
import { Button, Icon, type IconName, SearchField } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { useToast } from "@/lib/toast";
import "./decisions.css";

/**
 * Decisões' head (docs/adr/doug-0055-redesign-vidro.md §9): the title, the chips that sort what waits by what it asks
 * (Tudo with its count, Aprovar, Conectar, Gastos), the two pages that keep each kind's history (Pedidos de
 * autorização and Propostas de melhoria, as chips that go there) and a small search at the right that filters every
 * row on the page by its words. `tools`: anything the page adds at the end (the keys' menu).
 */
export function DecisionsHead({
  title,
  filter,
  onFilter,
  total,
  query,
  onQuery,
  tools,
}: {
  title: string;
  filter: DecisionFilter;
  onFilter: (filter: DecisionFilter) => void;
  /** How many wait, all kinds together: on Tudo. */
  total: number;
  query: string;
  onQuery: (query: string) => void;
  tools?: ReactNode;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  return (
    <header className="dc-head">
      <h1 className="dc-head__title">{title}</h1>
      {/* biome-ignore lint/a11y/useSemanticElements: a row of toggle buttons, not form fields */}
      <div className="dc-chips" role="group" aria-label={t("decisionsPage.filters")}>
        {DECISION_FILTERS.map((f) => (
          <button key={f} type="button" className="dc-chip" aria-pressed={filter === f} onClick={() => onFilter(f)}>
            {f === "all" && total > 0
              ? t("decisionsPage.filter.allCount", { count: total })
              : t(`decisionsPage.filter.${f}`)}
          </button>
        ))}
        <span className="dc-chips__sep" aria-hidden="true" />
        {/* Each kind's own page, with what was decided before: an address of their own, still open by link. */}
        <Link to="/org/$orgId/approvals" params={{ orgId: org.id }} className="dc-chip dc-chip--go">
          {t("decisionsPage.requests")}
          <Icon name="arrowRight" size={14} />
        </Link>
        <Link to="/org/$orgId/proposals" params={{ orgId: org.id }} className="dc-chip dc-chip--go">
          {t("decisionsPage.proposals")}
          <Icon name="arrowRight" size={14} />
        </Link>
      </div>
      <div className="dc-head__end">
        <SearchField
          size="sm"
          className="dc-search"
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          onClear={() => onQuery("")}
          clearLabel={t("decisionsPage.clearSearch")}
          placeholder={t("decisionsPage.search")}
          aria-label={t("decisionsPage.search")}
        />
        {tools}
      </div>
    </header>
  );
}

/** A row's lead: the piece's own picture when it has one, else an icon on a glass tile (`children`: a face). */
export function DecisionLead({
  picture,
  icon,
  children,
}: {
  picture?: string | null;
  icon: IconName;
  children?: ReactNode;
}) {
  const [broken, setBroken] = useState<string | null>(null);
  if (picture && broken !== picture)
    return (
      <span className="dc-row__lead dc-row__lead--pic">
        <img src={picture} alt="" loading="lazy" onError={() => setBroken(picture)} />
      </span>
    );
  return (
    <span className="dc-row__lead" aria-hidden={children ? undefined : true}>
      {children ?? <Icon name={icon} size={18} />}
    </span>
  );
}

/**
 * The approval's own picture, when what it sends carries one (docs/adr/doug-0055-redesign-vidro.md §9): a post's
 * cover, else its first file for the kinds that are pictures. A video, or anything else, has none; a file that turns
 * out not to be a picture falls back to the icon (`DecisionLead`).
 */
export function approvalPictureId(params: Record<string, unknown> | undefined): string | null {
  if (!params) return null;
  const id = (v: unknown) => (typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v) ? v : null);
  const cover = id(params.cover_artifact_id);
  if (cover) return cover;
  const files = Array.isArray(params.artifact_ids) ? params.artifact_ids : [];
  if (params.type !== "reel" && files.length > 0) return id(files[0]);
  return id(params.artifact_id);
}

export function usePictureUrl(artifactId: string | null) {
  const api = useApi();
  const { org } = useOrg();
  return artifactId ? api.artifacts.pictureUrl(org.id, artifactId, { size: "tile" }) : null;
}

/**
 * Decisões' "Ideias do time" (docs/adr/doug-0055-redesign-vidro.md §9): what the agents propose to change that this
 * person decides, one row each with Aceitar, read from the proposals (no store of its own). A click on the rest opens
 * it on Propostas de melhoria, with its whole change, where it can be edited or refused.
 */
export function TeamIdeas({ query = "" }: { query?: string }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const proposals = useProposals(org.id);
  const agentName = (id: string) => shownName(dir.agentById.get(id)?.name ?? t("channel.unknownAgent"));
  const list = sortProposals((proposals.data ?? []).filter((p) => isOpen(p) && p.canDecide)).filter((p) =>
    matchesQuery(query, [proposalTitle(t, p, org, agentName), agentName(proposerOf(p)), p.why]),
  );
  if (list.length === 0) return null;
  return (
    <section className="dc-section" aria-labelledby="dc-ideas">
      <div className="dc-section__head">
        <h2 className="vd-label dc-section__label" id="dc-ideas">
          {t("decisionsPage.ideas.title")}
        </h2>
        <Link to="/org/$orgId/proposals" params={{ orgId: org.id }} className="dc-section__more">
          {t("decisionsPage.ideas.all")}
        </Link>
      </div>
      <ul className="dc-grid">
        {list.map((p) => (
          <IdeaRow
            key={p.id}
            p={p}
            title={proposalTitle(t, p, org, agentName)}
            who={agentName(proposerOf(p))}
            meta={[agentName(proposerOf(p)), proposalWhy(t, p), relativeTime(t, i18n.language, p.createdAt)]
              .filter(Boolean)
              .join(" · ")}
          />
        ))}
      </ul>
    </section>
  );
}

function IdeaRow({ p, title, who, meta }: { p: Proposal; title: string; who: string; meta: string }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const decide = useDecideProposal(org.id);
  const toast = useToast();
  const proposer = proposerOf(p);
  const accept = () =>
    decide.mutate(
      { id: p.id, decision: "accept" },
      {
        onSuccess: () => toast.show(t("decisionsPage.ideas.accepted")),
        onError: (error) =>
          toast.show(
            error instanceof ApiError && error.status === 409
              ? t("proposals.staleError")
              : errorText(t, error, i18n.language),
            "error",
          ),
      },
    );
  return (
    <li className="dc-row vd-card">
      <Link
        to="/org/$orgId/proposals"
        params={{ orgId: org.id }}
        search={p.agentId ? { agent: p.agentId } : {}}
        className="dc-row__main"
        title={t("decisionsPage.ideas.openTip")}
      >
        <DecisionLead icon="bulb">
          {proposer ? <AgentAvatar agentId={proposer} name={who} size="lg" /> : undefined}
        </DecisionLead>
        <span className="dc-row__text">
          <b className="dc-row__title">{title}</b>
          <small className="dc-row__meta">{meta}</small>
        </span>
      </Link>
      <Button size="sm" className="dc-row__act" loading={decide.isPending} onClick={accept}>
        {t("decisionsPage.ideas.accept")}
      </Button>
    </li>
  );
}
