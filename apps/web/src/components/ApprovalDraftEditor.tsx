import { type Approval, useApprovalsDeciding } from "@dougbot/client";
import {
  approvalDrafts,
  type DraftEntry,
  type DraftProblem,
  type DraftValues,
  draftAddresses,
  draftComparison,
  draftEmail,
  draftProblems,
  isDraftAddress,
} from "@dougbot/client/lib/approval-draft";
import { approvalLetter, approvalLetterTo } from "@dougbot/client/lib/approval-words";
import { Button, Field, FormStack, Icon, Input, Locked, Select, Textarea } from "@dougbot/ui";
import type { TFunction } from "i18next";
import { Fragment, type ReactNode, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { EmailFiles } from "@/components/EmailFiles";
import { EmailLetter } from "@/components/EmailLetter";
import { useOrg } from "@/components/org-context";
import { useTextLimit } from "@/hooks/useTextLimit";
import { MailWords } from "./ApprovalDraft";

/** Who it goes to, which editing never changes. */
function recipients(t: TFunction, approval: Approval) {
  const email = approval.email;
  if (email) {
    const to = [...email.to, ...email.cc].join(", ");
    return to ? t("approval.email.toList", { to }) : "";
  }
  const letter = approvalLetter(approval);
  if (letter) return approvalLetterTo(t, letter);
  const phone = approval.params.phone;
  return typeof phone === "string" && phone.trim() ? t("approval.email.toList", { to: phone.trim() }) : "";
}

function problemText(t: TFunction, problem: DraftProblem | undefined, entry: DraftEntry) {
  if (!problem) return undefined;
  const { editable, values } = entry;
  switch (problem) {
    case "body_required":
      return t("errors.approval.bodyRequired");
    case "body_long":
      return t("errors.approval.textTooLong", { max: editable.body.maxLength });
    case "subject_required":
      return t("errors.approval.subjectRequired");
    case "subject_long":
      return t("errors.approval.textTooLong", { max: editable.subject?.maxLength ?? 0 });
    case "bcc_many":
      return t("errors.approval.bccTooMany", { max: editable.bcc?.max ?? 0 });
    case "bcc_invalid":
      return t("errors.approval.bccInvalid", {
        value: draftAddresses(values.bcc).find((a) => !isDraftAddress(a)) ?? "",
      });
  }
}

/** Lazy editor & saved-diff view for `ApprovalDraftBlock`, loaded only when a user edits a draft. */
export function ApprovalDraftEditor({
  approval,
  entry,
  saved,
}: {
  approval: Approval;
  entry: DraftEntry;
  saved?: (values: DraftValues) => ReactNode;
}) {
  if (!entry.saved) return <DraftForm approval={approval} entry={entry} />;
  return <SavedDraft key={approval.id} approval={approval} entry={entry} shown={saved} />;
}

/** The comparison is local to this preview. It never replaces the words kept in the draft. */
function SavedDraft({
  approval,
  entry,
  shown,
}: {
  approval: Approval;
  entry: DraftEntry;
  shown?: (values: DraftValues) => ReactNode;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const deciding = useApprovalsDeciding(org.id, [approval.id]);
  const [comparing, setComparing] = useState(false);
  const { fields, count } = useMemo(() => draftComparison(entry), [entry]);
  const email = approval.email && draftEmail(approval.email, entry);
  const to = recipients(t, approval);
  return (
    <>
      <div className="rq-draft__saved">
        <span className="rq-draft__edited ac-iconline">
          <Icon name="edit" size={14} />
          <span>{t("approval.draft.edited")}</span>
        </span>
        {comparing ? (
          <>
            {to && !shown && <span className="rq-mail__to">{to}</span>}
            {email && <EmailFiles email={email} />}
            <DraftChanges fields={fields} />
          </>
        ) : shown ? (
          shown(entry.values)
        ) : email ? (
          <EmailLetter email={email} />
        ) : (
          <>
            {entry.editable.subject && entry.values.subject && (
              <b className="rq-mail__subject">{entry.values.subject}</b>
            )}
            {to && <span className="rq-mail__to">{to}</span>}
            <MailWords text={entry.values.body} />
          </>
        )}
      </div>
      <div className="rq-draft__tool">
        <Button size="sm" disabled={deciding} aria-expanded={comparing} onClick={() => setComparing(!comparing)}>
          {t(comparing ? "approval.draft.final" : "approval.draft.compare")}
        </Button>
        <span className="small muted">{t("agentActions.changes", { count })}</span>
      </div>
      <div className="rq-draft__tool">
        <Button
          size="sm"
          icon="edit"
          disabled={deciding}
          onClick={() => approvalDrafts.open(approval.id, entry.editable)}
        >
          {t("approval.draft.edit")}
        </Button>
        <Button size="sm" variant="ghost" disabled={deciding} onClick={() => approvalDrafts.discard(approval.id)}>
          {t("approval.draft.cancel")}
        </Button>
      </div>
    </>
  );
}

function DraftChanges({ fields }: Pick<ReturnType<typeof draftComparison>, "fields">) {
  const { t } = useTranslation();
  return (
    <div className="rq-draft__changes">
      {fields.map(({ field, sides }) => (
        <div key={field}>
          <strong>{t(`approval.draft.${field}`)}</strong>
          <dl>
            {sides.map(({ side, parts }) => {
              const Mark = side === "before" ? "del" : "ins";
              return (
                <Fragment key={side}>
                  <dt>{t(side === "before" ? "approval.draft.original" : "approval.draft.yours")}</dt>
                  <dd>
                    {parts.length
                      ? parts.map(({ text, marked }, i) =>
                          // biome-ignore lint/suspicious/noArrayIndexKey: ordered passages of a read-only text
                          marked ? <Mark key={i}>{text}</Mark> : text,
                        )
                      : t("approval.draft.empty")}
                  </dd>
                </Fragment>
              );
            })}
          </dl>
        </div>
      ))}
    </div>
  );
}

function DraftForm({ approval, entry }: { approval: Approval; entry: DraftEntry }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const deciding = useApprovalsDeciding(org.id, [approval.id]);
  const { editable, values } = entry;
  const problems = draftProblems(editable, values);
  const limit = useTextLimit(editable.body.maxLength);
  const to = recipients(t, approval);
  const set = (patch: Partial<DraftEntry["values"]>) => approvalDrafts.set(approval.id, patch);
  return (
    // Escape here is the field's own: it never answers the card.
    <div className="rq-draft__form" data-esc-own="">
      <Locked when={deciding}>
        <FormStack>
          {to && (
            <p className="rq-draft__to">
              {/* A long address breaks before its "@", and inside a part only when that alone doesn't fit. */}
              {to.split(/(?=@)/).map((part, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one line, in place
                <Fragment key={i}>
                  {i > 0 && <wbr />}
                  {part}
                </Fragment>
              ))}
            </p>
          )}
          {approval.email && <EmailFiles email={draftEmail(approval.email, entry)} />}
          {editable.from && (
            <Field label={t("approval.draft.from")}>
              <Select
                value={values.from}
                onValueChange={(from) => set({ from })}
                options={editable.from.options.map((address) => ({ value: address, label: address }))}
              />
            </Field>
          )}
          {editable.bcc && (
            <Field
              label={t("approval.draft.bcc")}
              example={t("approval.draft.bccExample")}
              error={problemText(t, problems.bcc, entry)}
            >
              <Input
                value={values.bcc}
                inputMode="email"
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => set({ bcc: e.target.value })}
              />
            </Field>
          )}
          {editable.subject && (
            <Field label={t("approval.draft.subject")} error={problemText(t, problems.subject, entry)}>
              <Input value={values.subject} onChange={(e) => set({ subject: e.target.value })} />
            </Field>
          )}
          <Field
            label={t("approval.draft.body")}
            error={problems.body === "body_required" ? problemText(t, problems.body, entry) : undefined}
          >
            <Textarea
              className="rq-draft__text"
              rows={5}
              autoGrow
              limit={limit}
              value={values.body}
              onChange={(e) => set({ body: e.target.value })}
            />
          </Field>
        </FormStack>
        <div className="rq-draft__tool">
          <Button
            size="sm"
            icon="check"
            disabled={Object.keys(problems).length > 0}
            onClick={() => approvalDrafts.save(approval.id)}
          >
            {t("common.save")}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => approvalDrafts.discard(approval.id)}>
            {t("approval.draft.cancel")}
          </Button>
        </div>
      </Locked>
    </div>
  );
}
