import type { Approval } from "@dougbot/client";
import {
  approvalDrafts,
  type DraftValues,
  draftEdits,
  draftProblems,
  editableOf,
  useApprovalDraft,
} from "@dougbot/client/lib/approval-draft";
import { draftContext } from "@dougbot/client/lib/approval-words";
import { Button } from "@dougbot/ui";
import type { TFunction } from "i18next";
import { lazy, type ReactNode, Suspense, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOverflows } from "@/hooks/useOverflows";
import { useReveal } from "@/hooks/useReveal";
import "./approval-draft.css";

const LazyApprovalDraftEditor = lazy(() =>
  import("./ApprovalDraftEditor").then((m) => ({ default: m.ApprovalDraftEditor })),
);

/**
 * An outbound message edited where it is read, before approving it (docs/adr/doug-0131-editable-approval-drafts.md).
 * `read` is the message as the card draws it. The editor/diff subtree loads lazily only when someone clicks "Editar".
 */
export function ApprovalDraftBlock({
  approval,
  read,
  saved,
}: {
  approval: Approval;
  read: ReactNode;
  /** A saved edit's words where the card draws its message its own way (a post's card); else as an email's cover. */
  saved?: (values: DraftValues) => ReactNode;
}) {
  const { t } = useTranslation();
  const editable = editableOf(approval);
  const entry = useApprovalDraft(approval.id);
  if (!editable) return <>{read}</>;
  return (
    <div className="rq-draft" data-editing={entry && !entry.saved ? "" : undefined}>
      {entry ? (
        <Suspense fallback={read}>
          <LazyApprovalDraftEditor approval={approval} entry={entry} saved={saved} />
        </Suspense>
      ) : (
        <>
          {read}
          <div className="rq-draft__tool">
            <Button size="sm" icon="edit" onClick={() => approvalDrafts.open(approval.id, editable)}>
              {t("approval.draft.edit")}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

/**
 * A message's words on its card: under "Editar" they fold to a few lines (`.rq-draft`), and where this width cuts them
 * "Ver mais" opens them in place, for good, so the whole text is read before it is approved. Elsewhere the card's
 * cover clips them and its "Ver …" shows them whole.
 */
export function MailWords({ text }: { text: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLParagraphElement>(null);
  const cut = useOverflows(box, !open);
  const reveal = useReveal(box, open);
  return (
    <>
      <p ref={box} className="rq-mail__body" data-folded={open ? undefined : ""}>
        {text}
      </p>
      {cut && !open && (
        <button
          type="button"
          className="ac-link rq-mail__more"
          onClick={() => {
            reveal();
            setOpen(true);
          }}
        >
          {t("channel.long.more")}
        </button>
      )}
    </>
  );
}

/**
 * The line an editable message's card keeps beside its words, which the preview and the fields don't say: where a
 * connected app's one goes, or that a WhatsApp send carries a file. An email says its own.
 */
export function draftLine(t: TFunction, locale: string, approval: Approval) {
  if (approval.tool === "whatsapp_send" && !approval.connector) {
    const file = approval.params.file;
    return typeof file === "string" && file.trim() ? t("approval.draft.withFile") : "";
  }
  return draftContext(approval, locale);
}

/** Where what is typed for a request stands, for the buttons that approve it. */
export function useDraftButton(approval: Pick<Approval, "id">) {
  const entry = useApprovalDraft(approval.id);
  return {
    edited: entry ? draftEdits(entry.editable, entry.values) !== undefined : false,
    blocked: entry ? Object.keys(draftProblems(entry.editable, entry.values)).length > 0 : false,
  };
}

/** What approving an edited message does: save a draft, post it, or send it. */
function editedKind(approval: Pick<Approval, "tool" | "email">): "save" | "publish" | "send" {
  if (approval.email?.verb === "draft" || /(^|_)draft(_|$)/i.test(approval.tool)) return "save";
  if (/message|send|reply|forward/i.test(approval.tool)) return "send";
  return /post|tweet|publish/i.test(approval.tool) ? "publish" : "send";
}

/** The yes of an edited message, in the button's words and, for high risk, in the hold/slide prompt's. */
export function editedWords(t: TFunction, approval: Pick<Approval, "tool" | "email">) {
  const kind = editedKind(approval);
  return {
    label: t(`approval.draft.${kind}`),
    hold: kind === "publish" ? t("approval.draft.holdPublish") : t("approval.draft.holdSend"),
    slide: kind === "publish" ? t("approval.draft.slidePublish") : t("approval.draft.slideSend"),
  };
}
