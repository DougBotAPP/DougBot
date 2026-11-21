import type { PortalPipelineEntry } from "@dougbot/client";
import { useApi, usePortalOverview, usePortalPipeline } from "@dougbot/client";
import { changeRequestQuote, clientChangeRequests, matchesQuery } from "@dougbot/client/lib/decisions";
import { errorText } from "@dougbot/client/lib/errors";
import { relativeTime } from "@dougbot/client/lib/format";
import { portalClientColors, portalClientLogos, portalClientName } from "@dougbot/client/lib/portal";
import { shownName } from "@dougbot/client/lib/shown-name";
import { Button, Icon } from "@dougbot/ui";
import { Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/lib/toast";
import { useOrg } from "../org-context";
import { useHiddenTools, usePortalOn } from "../SidebarSetup";
import { ClientMark } from "./client-color";
import { type PortalWho, usePortalPeople } from "./members";
// The client's mark is drawn by the portal's styles; the rows by Decisões' own.
import "@/pages/portal.css";
import "@/pages/decisions.css";

/** A card's id as the portal's address takes it (`?card=`): a post with no card opens its client's board. */
const CARD_ID = /^c-[0-9a-f]{6,32}$/;

/**
 * Decisões' "Pedidos de alteração dos clientes" (docs/adr/doug-0055-redesign-vidro.md §9): one row per piece of work a
 * client sent back with words, read from the portal's pipeline (no store of its own). The row says what they asked,
 * on which client and piece and when; its button hands it to whoever holds the work (the card's first member), as a
 * message in their conversation with the client's words quoted, and a click on the rest opens the card on its board.
 * Nothing here where the workspace has no portal, nobody asked, or `query` finds none.
 */
export function ClientChanges({ query = "" }: { query?: string }) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const portal = usePortalOn();
  const hidden = useHiddenTools();
  const on = portal && !hidden.includes("portal");
  const overview = usePortalOverview(org.id, on).data?.clients;
  const pipeline = usePortalPipeline(org.id, on);
  const people = usePortalPeople();
  const logos = portalClientLogos(overview);
  const colors = portalClientColors(overview);
  const typeWord = (e: PortalPipelineEntry) => t(`portal.types.${e.type}`).toLocaleLowerCase(i18n.language);
  const requests = clientChangeRequests(pipeline.data?.entries).filter((e) =>
    matchesQuery(query, [e.note, e.title, portalClientName(e.client), typeWord(e)]),
  );
  if (!on || requests.length === 0) return null;
  return (
    <section className="dc-section" aria-labelledby="dc-changes">
      <h2 className="vd-label dc-section__label" id="dc-changes">
        {t("decisionsPage.changes.title")}
      </h2>
      <ul className="dc-grid">
        {requests.map((e) => {
          const lead = e.members[0] ? people.who(e.members[0]) : null;
          return (
            <ChangeRow
              key={`${e.client}/${e.id}`}
              entry={e}
              logo={logos.get(e.client)}
              color={colors.get(e.client)}
              meta={[
                portalClientName(e.client),
                typeWord(e),
                e.noteAt ? relativeTime(t, i18n.language, e.noteAt) : null,
              ]
                .filter(Boolean)
                .join(" · ")}
              // Handed on to whoever holds it; one's own work, or nobody's, opens on its board instead.
              to={lead && lead.id !== me.user.id ? lead : null}
            />
          );
        })}
      </ul>
    </section>
  );
}

function ChangeRow({
  entry,
  logo,
  color,
  meta,
  to,
}: {
  entry: PortalPipelineEntry;
  logo: string | undefined;
  color: Parameters<typeof ClientMark>[0]["color"];
  meta: string;
  to: PortalWho | null;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const toast = useToast();
  const navigate = useNavigate();
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const name = to ? shownName(to.name) : "";
  const note = entry.note?.trim() ?? "";
  const search = { client: entry.client, ...(CARD_ID.test(entry.id) ? { card: entry.id } : {}) };
  const pass = async () => {
    if (!to || state !== "idle") return;
    setState("sending");
    try {
      const body = t("decisionsPage.changes.message", {
        client: portalClientName(entry.client),
        title: entry.title,
        quote: changeRequestQuote(note),
      });
      const { channelId } = await api.dms.open(org.id, to.type === "agent" ? { agentId: to.id } : { userId: to.id });
      await api.chat.post(org.id, channelId, { body });
      setState("sent");
      toast.show(t("decisionsPage.changes.passed", { name }), "success", {
        label: t("decisionsPage.changes.openConversation"),
        run: () =>
          void (to.type === "agent"
            ? navigate({ to: "/org/$orgId/dm/agent/$agentId", params: { orgId: org.id, agentId: to.id } })
            : navigate({ to: "/org/$orgId/dm/person/$userId", params: { orgId: org.id, userId: to.id } })),
      });
    } catch (error) {
      setState("idle");
      toast.show(errorText(t, error), "error");
    }
  };
  return (
    <li className="dc-row vd-card">
      <Link
        to="/org/$orgId/portal"
        params={{ orgId: org.id }}
        search={search}
        className="dc-row__main"
        title={t("decisionsPage.changes.openTip")}
      >
        <span className="dc-row__mark">
          <ClientMark client={entry.client} logo={logo} color={color} size={32} />
        </span>
        <span className="dc-row__text">
          <b className="dc-row__title">{t("decisionsPage.changes.quote", { note })}</b>
          <small className="dc-row__meta">{meta}</small>
        </span>
      </Link>
      {to ? (
        <Button
          size="sm"
          className="dc-row__act"
          loading={state === "sending"}
          disabled={state === "sent"}
          icon={state === "sent" ? "check" : undefined}
          onClick={() => void pass()}
        >
          {state === "sent" ? t("decisionsPage.changes.sent", { name }) : t("decisionsPage.changes.pass", { name })}
        </Button>
      ) : (
        <Link to="/org/$orgId/portal" params={{ orgId: org.id }} search={search} className="vd-btn dc-row__act">
          {t("decisionsPage.open")}
          <Icon name="chevronRight" size={14} />
        </Link>
      )}
    </li>
  );
}
