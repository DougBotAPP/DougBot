import { type ApprovalPreview, type ApprovalPreviewChange, type ApprovalPreviewText, useApi } from "@dougbot/client";
import { formatWords, slideWords, type Words } from "@dougbot/client/lib/google-doc-words";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";

/**
 * What a call will change, as the server read it when it asked (docs/adr/doug-0233-google-docs-edits.md): for each
 * change the text before and after, the changed words marked and a little of what stands around them. The words are
 * the server's, from the same resolved change it applies: nothing here recomposes them. A picture shows as it goes in,
 * through the approval that is about it. `bare`: a card that already names the document.
 */
export function ApprovalChanges({
  preview,
  approvalId,
  bare = false,
}: {
  preview: ApprovalPreview;
  approvalId: string;
  bare?: boolean;
}) {
  const { t } = useTranslation();
  const tt = t as unknown as (key: string, options?: Record<string, unknown>) => string;
  return (
    <div className="rq-change rq-diff">
      {!bare && (
        <p className="rq-diff__target">
          {preview.target.url ? (
            <a href={preview.target.url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
              {preview.target.title || tt("approval.preview.open")}
            </a>
          ) : (
            preview.target.title
          )}
          {preview.target.account && (
            <span className="rq-diff__account">
              {" · "}
              {tt("approval.preview.account", { account: preview.target.account })}
            </span>
          )}
        </p>
      )}
      {preview.changes.map((change, i) => (
        // The changes come once, in document order, and never move: their place is their key.
        // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list in the server's order.
        <ChangeRows key={i} change={change} approvalId={approvalId} t={tt} />
      ))}
    </div>
  );
}

/** One change: what it does, and its text before and after. */
export function ChangeRows({
  change,
  approvalId,
  t,
}: {
  change: ApprovalPreviewChange;
  /** The approval its picture is read through. Null: only its name shows. */
  approvalId: string | null;
  t: Words;
}) {
  if (change.image) {
    const out = change.kind === "delete";
    // A picture has a line of its own: the one over it and the one under it say where.
    const above = change.before.lead.trim().split("\n").at(-1);
    const below = change.before.tail.trim().split("\n")[0];
    return (
      <div className="rq-diff__change">
        <span className="rq-change__label">{t(`approval.preview.kind.${out ? "pictureOut" : "picture"}`)}</span>
        {above && <p className="rq-diff__text">{above}</p>}
        <DocPicture image={change.image} approvalId={approvalId} mark={out ? "old" : "new"} />
        {below && <p className="rq-diff__text">{below}</p>}
      </div>
    );
  }
  if (change.slide && (change.slide.what !== "text" || change.kind === "format")) {
    // A slide or an element put in or taken out, or looks: there is one text to show, or none.
    const out = change.kind === "delete";
    const look = change.slide.what === "text" ? t("approval.googleDoc.slides.what.look") : null;
    const part = out ? change.before : change.after;
    return (
      <div className="rq-diff__change">
        <span className="rq-change__label">{[slideWords(change, t), look].filter(Boolean).join(" · ")}</span>
        {part.text && <Excerpt part={part} mark={out ? "old" : change.kind === "insert" ? "new" : "style"} t={t} />}
        {change.slide.picture && (
          <div className="rq-slide-picture">
            <img
              src={`data:image/png;base64,${change.slide.picture.png}`}
              alt={slideWords(change, t) ?? ""}
              decoding="async"
            />
            <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
              <polygon
                points={change.slide.picture.corners.map((corner) => corner.join(",")).join(" ")}
                data-removed={out || undefined}
                vectorEffect="non-scaling-stroke"
              />
            </svg>
          </div>
        )}
        <Links change={change} />
      </div>
    );
  }
  const styled = change.kind === "format" || change.kind === "restore";
  const label = [slideWords(change, t), t(`approval.preview.kind.${change.kind}`), formatWords(change, t)]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="rq-diff__change">
      <span className="rq-change__label">{label}</span>
      {styled ? (
        <Excerpt part={change.after} mark="style" t={t} />
      ) : (
        <>
          <span className="rq-diff__side">{t("approval.preview.before")}</span>
          <Excerpt part={change.before} mark="old" t={t} />
          <span className="rq-diff__side">{t("approval.preview.after")}</span>
          <Excerpt part={change.after} mark="new" t={t} />
        </>
      )}
      <Links change={change} />
    </div>
  );
}

/** The addresses a change of a presentation writes, whole and never pressable: they are what is being decided. */
const Links = ({ change }: { change: ApprovalPreviewChange }) =>
  change.slide?.links?.map((link) => (
    <p key={link} className="rq-diff__text">
      → {link}
    </p>
  ));

/**
 * A Drive picture an edit of a Google Doc puts in or takes out, whole and small, its name under it. Where it can't be
 * read (its file is gone, or nobody may see that approval any more) its name stays.
 */
export function DocPicture({
  image,
  approvalId,
  mark,
}: {
  image: { artifactId: string; name: string; width: number; height: number };
  approvalId: string | null;
  mark: "old" | "new" | "pending" | "changed";
}) {
  const api = useApi();
  const { org } = useOrg();
  const [failed, setFailed] = useState(false);
  const src = approvalId ? api.approvals.googleDocPictureUrl?.(org.id, approvalId, image.artifactId) : undefined;
  // Spans, so that it stands inside a paragraph of the document too.
  return (
    <span className="rq-picture" data-mark={mark}>
      {src && !failed && (
        <img
          className="rq-picture__img"
          src={src}
          alt={image.name}
          width={Math.round(image.width)}
          height={Math.round(image.height)}
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
        />
      )}
      <span className="rq-picture__name">{image.name}</span>
    </span>
  );
}

function Excerpt({
  part,
  mark,
  t,
}: {
  part: ApprovalPreviewText;
  mark: "old" | "new" | "style";
  t: (key: string) => string;
}) {
  return (
    <p className="rq-diff__text">
      {part.lead}
      {part.text ? (
        <mark className="rq-diff__mark" data-mark={mark}>
          {part.text}
        </mark>
      ) : (
        <span className="rq-diff__none"> {t("approval.preview.nothing")} </span>
      )}
      {part.tail}
    </p>
  );
}
