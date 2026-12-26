import { useGoogleDocsAvailable } from "@dougbot/client";
import { type GoogleFileKind, googleFileLinksIn, type OpenGoogleFile } from "@dougbot/client/lib/google-docs-links";
import { Button, Icon, type IconName } from "@dougbot/ui";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { showsDoc, useGoogleDocPanel } from "@/components/google-doc/google-doc-panel";
import { useEditorHere } from "@/components/google-doc/useEditorHere";
import "@/components/google-doc/google-doc-card.css";

const ICONS: Record<GoogleFileKind, IconName> = { document: "file", spreadsheets: "table", presentation: "slides" };

/**
 * The Google Docs, Sheets and Slides a message links to, offered to open beside the conversation before any edit
 * (docs/adr/doug-0233-google-docs-edits.md): only where a conversation holds the panel, and where it has something to
 * show: Google's own editor in a browser on a computer, which needs only the person's Google account there, or our
 * reading of a document, for who has a Google Docs account here. Anywhere else the link in the words is all there is.
 * Nor for the file already open beside: every message that names it would offer it again. Closed, they offer it.
 */
export function GoogleDocCards({ orgId, body }: { orgId: string; body: string }) {
  const links = useMemo(() => googleFileLinksIn(body), [body]);
  const panel = useGoogleDocPanel();
  if (links.length === 0 || !panel) return null;
  return <GoogleDocCardsWithPanel orgId={orgId} links={links} panel={panel} />;
}

function GoogleDocCardsWithPanel({
  orgId,
  links,
  panel,
}: {
  orgId: string;
  links: ReturnType<typeof googleFileLinksIn>;
  panel: NonNullable<ReturnType<typeof useGoogleDocPanel>>;
}) {
  const editor = useEditorHere();
  const documents = links.some((l) => l.kind === "document");
  if (!editor && documents) return <GoogleDocCardsWithRead orgId={orgId} links={links} panel={panel} />;
  return <GoogleDocCardsView links={links} panel={panel} editor={editor} reads={false} />;
}

function GoogleDocCardsWithRead({
  orgId,
  links,
  panel,
}: {
  orgId: string;
  links: ReturnType<typeof googleFileLinksIn>;
  panel: NonNullable<ReturnType<typeof useGoogleDocPanel>>;
}) {
  const reads = useGoogleDocsAvailable(orgId, true).data === true;
  return <GoogleDocCardsView links={links} panel={panel} editor={false} reads={reads} />;
}

function GoogleDocCardsView({
  links,
  panel,
  editor,
  reads,
}: {
  links: ReturnType<typeof googleFileLinksIn>;
  panel: NonNullable<ReturnType<typeof useGoogleDocPanel>>;
  editor: boolean;
  reads: boolean;
}) {
  const { t } = useTranslation();
  const shownHere = links.filter(
    (l) => (editor || (reads && l.kind === "document")) && !showsDoc(panel, { url: l.url }),
  );
  if (shownHere.length === 0) return null;
  return (
    <div className="gdoc-cards">
      {shownHere.map((link) => (
        <div key={link.documentId} className="gdoc-card">
          <div className="gdoc-card__head ac-actline">
            <span className="ac-iconline">
              <span className="gdoc-card__icon" data-kind={link.kind} aria-hidden="true">
                <Icon name={ICONS[link.kind]} size={16} />
              </span>
              <b>{t(`approval.googleDoc.kind.${link.kind}`)}</b>
            </span>
            <Button size="sm" onClick={() => panel.open({ url: link.url })}>
              {t("approval.googleDoc.link.open")}
            </Button>
          </div>
          <span className="small muted">{t("approval.googleDoc.link.hint")}</span>
        </div>
      ))}
    </div>
  );
}

/** Discreet bar over the composer showing which Google file is currently active in the side panel. */
export function GoogleFileOpenBar({
  file,
  onDrop,
}: {
  file: { kind: GoogleFileKind; title: string };
  onDrop: () => void;
}) {
  const { t } = useTranslation();
  const tt = t as unknown as (key: string, options?: Record<string, unknown>) => string;
  return (
    <div className="gdoc-open-chip" data-kind={file.kind} role="note">
      <span className="gdoc-open-chip__icon" data-kind={file.kind} aria-hidden="true">
        <Icon name={ICONS[file.kind]} size={14} />
      </span>
      <span className="gdoc-open-chip__label">{tt("approval.googleDoc.tabs.openBeside")}</span>
      <span className="gdoc-open-chip__title" title={file.title}>
        {file.title}
      </span>
      <button
        type="button"
        className="gdoc-open-chip__close"
        aria-label={tt("approval.googleDoc.tabs.openBesideDrop")}
        onClick={onDrop}
      >
        <Icon name="close" size={14} />
      </button>
    </div>
  );
}

/** Compact pill inside a sent message referencing the Google file that was open beside the conversation. */
export function GoogleFileRefLine({ file }: { file: OpenGoogleFile }) {
  const { t } = useTranslation();
  const tt = t as unknown as (key: string, options?: Record<string, unknown>) => string;
  const panel = useGoogleDocPanel();
  const label = file.title || tt(`approval.googleDoc.kind.${file.kind}`);
  if (!panel) {
    return (
      <a className="gdoc-msg-ctx" href={file.url} target="_blank" rel="noreferrer">
        <span className="gdoc-msg-ctx__icon" data-kind={file.kind} aria-hidden="true">
          <Icon name={ICONS[file.kind]} size={14} />
        </span>
        <span className="gdoc-msg-ctx__name">{label}</span>
      </a>
    );
  }
  return (
    <button
      type="button"
      className="gdoc-msg-ctx"
      aria-label={tt("approval.googleDoc.tabs.openBesideOpen", { title: label })}
      onClick={() => panel.open({ url: file.url, ...(file.title ? { title: file.title } : {}) })}
    >
      <span className="gdoc-msg-ctx__icon" data-kind={file.kind} aria-hidden="true">
        <Icon name={ICONS[file.kind]} size={14} />
      </span>
      <span className="gdoc-msg-ctx__name">{label}</span>
    </button>
  );
}
