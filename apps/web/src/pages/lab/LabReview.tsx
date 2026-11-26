/*
 * Revisão in the lab's shape (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26): the pieces as a grid, by where
 * they stand (to review, changes asked, approved), each with its picture, its title, who made it, its version and its
 * open notes, and "Espera você" on what waits for a decision. "Mandar para revisão" sends a piece. A piece opens on its
 * own page (`VideoReviewDetailPage`): the player, notes on a second, a stretch or a point, its versions, Aprovar and
 * Pedir ajustes. Production's data and routes (docs/adr/doug-0007-video-review.md).
 */
import type { VideoReviewStatus, VideoReviewSummary } from "@dougbot/client";
import { useVideoReviews } from "@dougbot/client";
import { Button, EmptyState, Icon } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { AgentAvatar, PersonAvatar } from "@/components/AgentAvatar";
import { ErrorState, LoadingLine } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { SendWorkDialog } from "@/components/video-review/SendWork";
import { useReviewWords } from "@/components/video-review/words";
import { StatusChip } from "../VideoReviewPage";
import "./lab-pages.css";

const ORDER: readonly VideoReviewStatus[] = ["in_review", "changes", "approved"];

export function LabReview() {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const api = useApi();
  const w = useReviewWords();
  const reviews = useVideoReviews(org.id);
  const [sending, setSending] = useState(false);
  const all = reviews.data ?? [];

  const card = (r: VideoReviewSummary) => {
    const by = r.agent?.name ?? r.sender?.name ?? null;
    const waits = r.status === "in_review" && r.sender?.id !== me.user.id;
    return (
      <li key={r.id}>
        <Link to="/org/$orgId/review/$reviewId" params={{ orgId: org.id, reviewId: r.id }} className="lab-piece">
          <span className="lab-piece__picture">
            {r.medium === "design" && r.cover ? (
              <img src={api.artifacts.fileUrl(org.id, r.cover)} alt="" loading="lazy" />
            ) : r.medium === "video" && r.artifactId ? (
              <video src={`${api.artifacts.fileUrl(org.id, r.artifactId)}#t=1`} preload="metadata" muted playsInline />
            ) : (
              <Icon name={r.medium === "design" ? "image" : "video"} size={20} />
            )}
            <span className="lab-piece__kind">
              {r.medium === "design" ? t("lab.review.design") : t("lab.review.video")}
            </span>
          </span>
          <span className="lab-piece__words">
            <span className="lab-piece__title">{r.title}</span>
            <span className="lab-piece__meta">
              {r.agent ? (
                <AgentAvatar agentId={r.agent.id} size="xs" name={r.agent.name} />
              ) : r.sender ? (
                <PersonAvatar id={r.sender.id} size="xs" name={r.sender.name} />
              ) : null}
              <span>
                {[by, r.client, w.version(r.version), r.openNotes > 0 ? w.notesOpen(r.openNotes) : ""]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </span>
            <span className="lab-piece__chips">
              {waits && <span className="lab-piece__waits">{t("lab.review.needsYou")}</span>}
              <StatusChip status={r.status} w={w} />
            </span>
          </span>
        </Link>
      </li>
    );
  };

  return (
    <div className="lab-page">
      <header className="lab-page__head">
        <div>
          <h1 className="lab-page__title">{w.title}</h1>
          <p className="lab-page__subtitle">{w.meta}</p>
        </div>
        <Button variant="primary" icon="upload" onClick={() => setSending(true)}>
          {w.team.send}
        </Button>
      </header>
      {sending && <SendWorkDialog onClose={() => setSending(false)} />}
      {reviews.isPending ? (
        <LoadingLine />
      ) : reviews.isError ? (
        <ErrorState error={reviews.error} onRetry={() => void reviews.refetch()} />
      ) : all.length === 0 ? (
        <EmptyState icon="video" title={w.empty}>
          {w.emptyText}
        </EmptyState>
      ) : (
        ORDER.map((status) => {
          const list = all.filter((r) => r.status === status);
          if (list.length === 0) return null;
          return (
            <section key={status} className="lab-page__section" aria-label={w.status[status]}>
              <h2 className="lab-page__section-title">
                {w.status[status]}
                <span className="lab-page__count">{list.length}</span>
              </h2>
              <ul className="lab-pieces">{list.map(card)}</ul>
            </section>
          );
        })
      )}
    </div>
  );
}
