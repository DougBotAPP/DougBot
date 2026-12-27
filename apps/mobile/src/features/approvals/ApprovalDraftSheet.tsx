import { type Approval, useApprovalsDeciding } from "@dougbot/client";
import {
  approvalDrafts,
  type DraftEntry,
  type DraftProblem,
  draftAddresses,
  draftComparison,
  draftEdits,
  draftEmail,
  draftProblems,
  editableOf,
  isDraftAddress,
  useApprovalDraft,
} from "@dougbot/client/lib/approval-draft";
import { approvalLetter, approvalLetterTo } from "@dougbot/client/lib/approval-words";
import type { TFunction } from "i18next";
import { type ReactNode, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, TextInput, View } from "react-native";
import { Button, Chip, IconButton, Locked, Sheet, Text, useFieldText, useTheme } from "@/ui";
import { useColors, useOrgId } from "../shared/hooks";
import { TextArea } from "../shared/TextArea";
import { ApprovalEmailLetter, EmailFiles } from "./parts";

/** What approving an edited message does: save a draft, post it, or send it. */
function editedKind(approval: Pick<Approval, "tool" | "email">): "save" | "publish" | "send" {
  if (approval.email?.verb === "draft" || /(^|_)draft(_|$)/i.test(approval.tool)) return "save";
  if (/message|send|reply|forward/i.test(approval.tool)) return "send";
  return /post|tweet|publish/i.test(approval.tool) ? "publish" : "send";
}

/** Button state and copy for an approval whose outbound message can be edited before sending. */
export function useMobileDraftButton(approval: Pick<Approval, "id" | "tool" | "email">) {
  const { t } = useTranslation();
  const entry = useApprovalDraft(approval.id);
  const edited = entry ? draftEdits(entry.editable, entry.values) !== undefined : false;
  const blocked = entry ? Object.keys(draftProblems(entry.editable, entry.values)).length > 0 : false;
  const kind = editedKind(approval);
  return {
    edited,
    blocked,
    label: t(`approval.draft.${kind}`),
    slideLabel: kind === "publish" ? t("approval.draft.slidePublish") : t("approval.draft.slideSend"),
  };
}

function recipientsLine(t: TFunction, approval: Approval) {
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

function DraftChanges({ fields }: Pick<ReturnType<typeof draftComparison>, "fields">) {
  const { t } = useTranslation();
  const c = useColors();
  return (
    <View style={styles.form}>
      {fields.map(({ field, sides }) => (
        <View key={field} style={styles.wrap}>
          <Text variant="small" tone="ink" style={styles.bold}>
            {t(`approval.draft.${field}`)}
          </Text>
          {sides.map(({ side, parts }) => (
            <View key={side}>
              <Text variant="footnote" tone="muted">
                {t(side === "before" ? "approval.draft.original" : "approval.draft.yours")}
              </Text>
              <Text variant="small" tone="ink2">
                {parts.length
                  ? parts.map(({ text, marked }, i) =>
                      marked ? (
                        <Text
                          // biome-ignore lint/suspicious/noArrayIndexKey: ordered passages of a read-only text
                          key={i}
                          variant="small"
                          tone={side === "before" ? "muted" : "ink"}
                          style={side === "before" ? styles.removed : [styles.bold, { backgroundColor: c.chosen }]}
                        >
                          {text}
                        </Text>
                      ) : (
                        text
                      ),
                    )
                  : t("approval.draft.empty")}
              </Text>
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}

/**
 * Editable preview + native solid bottom sheet for outbound approvals on mobile.
 * Keeping edits in the shared `approvalDrafts` store ensures Approve / SlideButton automatically submits them.
 */
export function ApprovalDraftPreview({
  approval,
  read,
  disabled = false,
}: {
  approval: Approval;
  read: ReactNode;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const c = useColors();
  const orgId = useOrgId();
  const { scheme } = useTheme();
  const deciding = useApprovalsDeciding(orgId, [approval.id]);
  const [open, setOpen] = useState(false);
  const [compared, setCompared] = useState<string | null>(null);
  const comparing = compared === approval.id;

  const editable = editableOf(approval);
  const entry = useApprovalDraft(approval.id);
  const comparison = useMemo(() => (entry && !open ? draftComparison(entry) : null), [entry, open]);
  if (!editable) return <>{read}</>;

  const edits = entry ? draftEdits(entry.editable, entry.values) : undefined;
  const to = recipientsLine(t, approval);
  const email = approval.email && entry && draftEmail(approval.email, entry);

  const openEditor = () => {
    setCompared(null);
    approvalDrafts.open(approval.id, editable);
    setOpen(true);
  };

  return (
    <View style={styles.wrap}>
      {edits && entry ? (
        <View style={[styles.editedCard, { backgroundColor: c.sunken, borderColor: c.line }]}>
          <View style={styles.editedHead}>
            <Chip icon="pen" label={t("approval.draft.edited")} tone="wait" />
          </View>
          {to && (!email || comparing) && !approval.post ? <Text variant="footnote">{to}</Text> : null}
          {comparing && comparison ? (
            <>
              {email ? <EmailFiles email={email} /> : null}
              <DraftChanges fields={comparison.fields} />
            </>
          ) : email ? (
            <ApprovalEmailLetter email={email} flat />
          ) : (
            <>
              {entry.values.subject ? (
                <Text variant="subhead" tone="ink" style={styles.bold}>
                  {entry.values.subject}
                </Text>
              ) : null}
              <Text variant="small" tone="ink2">
                {entry.values.body}
              </Text>
            </>
          )}
        </View>
      ) : (
        read
      )}

      {comparison && comparison.count > 0 ? (
        <View style={styles.actionsRow}>
          <Button
            variant="secondary"
            size="sm"
            label={t(comparing ? "approval.draft.final" : "approval.draft.compare")}
            disabled={disabled || deciding}
            onPress={() => setCompared(comparing ? null : approval.id)}
          />
          <Text variant="footnote">{t("agentActions.changes", { count: comparison.count })}</Text>
        </View>
      ) : null}
      <View style={styles.actionsRow}>
        <Button
          variant="secondary"
          size="sm"
          icon="pen"
          label={t("approval.draft.edit")}
          disabled={disabled || deciding}
          onPress={openEditor}
        />
        {edits ? (
          <Button
            variant="ghost"
            size="sm"
            label={t("approval.draft.cancel")}
            disabled={disabled || deciding}
            onPress={() => approvalDrafts.discard(approval.id)}
          />
        ) : null}
      </View>

      <Sheet open={open} onClose={() => setOpen(false)} solid>
        {open ? (
          <ApprovalDraftSheetBody
            approvalId={approval.id}
            editable={editable}
            entry={entry}
            deciding={deciding}
            to={to}
            email={email || null}
            scheme={scheme}
            onClose={() => setOpen(false)}
          />
        ) : null}
      </Sheet>
    </View>
  );
}

function ApprovalDraftSheetBody({
  approvalId,
  editable,
  entry,
  deciding,
  to,
  email,
  scheme,
  onClose,
}: {
  approvalId: string;
  editable: NonNullable<ReturnType<typeof editableOf>>;
  entry: DraftEntry | undefined;
  deciding: boolean;
  to: string;
  email: ReturnType<typeof draftEmail> | null;
  scheme: "light" | "dark";
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const c = useColors();
  const singleLineStyle = useFieldText("body");
  const problems = entry ? draftProblems(entry.editable, entry.values) : {};
  const blocked = Object.keys(problems).length > 0;
  const bodyError = problems.body ? problemText(t, problems.body, entry as DraftEntry) : undefined;
  const subjectError = problems.subject ? problemText(t, problems.subject, entry as DraftEntry) : undefined;
  const bccError = problems.bcc ? problemText(t, problems.bcc, entry as DraftEntry) : undefined;
  const set = (patch: Partial<DraftEntry["values"]>) => approvalDrafts.set(approvalId, patch);
  return (
    <>
      <View style={styles.sheetHead}>
        <Text variant="body" style={styles.sheetTitle}>
          {t("approval.draft.edit")}
        </Text>
        <View style={styles.sheetClose}>
          <IconButton icon="x" plate label={t("mobile.common.close")} onPress={onClose} />
        </View>
      </View>

      {entry ? (
        <Locked when={deciding}>
          <View style={styles.form}>
            {to ? (
              <Text variant="footnote" tone="muted">
                {to}
              </Text>
            ) : null}
            {email ? <EmailFiles email={email} /> : null}

            {editable.from && editable.from.options.length > 0 ? (
              <View style={styles.fieldGroup}>
                <Text variant="footnote" tone="muted" style={styles.label}>
                  {t("approval.draft.from")}
                </Text>
                <View style={styles.fromRow}>
                  {editable.from.options.map((addr) => {
                    const active = entry.values.from === addr;
                    return (
                      <Pressable
                        key={addr}
                        accessibilityRole="radio"
                        accessibilityState={{ selected: active }}
                        onPress={() => set({ from: addr })}
                        style={[
                          styles.fromChip,
                          {
                            backgroundColor: active ? c.chosen : c.raised,
                            borderColor: active ? c.greenGlow : c.line,
                          },
                        ]}
                      >
                        <Text variant="footnote" tone="ink" numberOfLines={1}>
                          {addr}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}

            {editable.bcc ? (
              <View style={styles.fieldGroup}>
                <Text variant="footnote" tone="muted" style={styles.label}>
                  {t("approval.draft.bcc")}
                </Text>
                <TextInput
                  value={entry.values.bcc}
                  onChangeText={(bcc) => set({ bcc })}
                  placeholder={t("approval.draft.bccExample")}
                  placeholderTextColor={c.faint}
                  keyboardType="email-address"
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardAppearance={scheme}
                  accessibilityLabel={t("approval.draft.bcc")}
                  style={[
                    styles.input,
                    singleLineStyle,
                    {
                      backgroundColor: c.raised,
                      color: c.ink,
                      borderColor: bccError ? c.danger : c.line,
                    },
                  ]}
                />
                {bccError ? (
                  <Text variant="footnote" tone="danger" accessibilityLiveRegion="polite">
                    {bccError}
                  </Text>
                ) : null}
              </View>
            ) : null}

            {editable.subject ? (
              <View style={styles.fieldGroup}>
                <Text variant="footnote" tone="muted" style={styles.label}>
                  {t("approval.draft.subject")}
                </Text>
                <TextInput
                  value={entry.values.subject}
                  onChangeText={(subject) => set({ subject })}
                  placeholderTextColor={c.faint}
                  keyboardAppearance={scheme}
                  accessibilityLabel={t("approval.draft.subject")}
                  style={[
                    styles.input,
                    singleLineStyle,
                    {
                      backgroundColor: c.raised,
                      color: c.ink,
                      borderColor: subjectError ? c.danger : c.line,
                    },
                  ]}
                />
                {subjectError ? (
                  <Text variant="footnote" tone="danger" accessibilityLiveRegion="polite">
                    {subjectError}
                  </Text>
                ) : null}
              </View>
            ) : null}

            <View style={styles.fieldGroup}>
              <Text variant="footnote" tone="muted" style={styles.label}>
                {t("approval.draft.body")}
              </Text>
              <TextArea
                value={entry.values.body}
                onChangeText={(body) => set({ body })}
                minHeight={132}
                maxHeight={260}
                limit={{ max: editable.body.maxLength }}
                accessibilityLabel={t("approval.draft.body")}
              />
              {bodyError && problems.body === "body_required" ? (
                <Text variant="footnote" tone="danger" accessibilityLiveRegion="polite">
                  {bodyError}
                </Text>
              ) : null}
            </View>

            <View style={styles.sheetFoot}>
              <View style={styles.half}>
                <Button
                  variant="secondary"
                  wide
                  label={t("approval.draft.cancel")}
                  disabled={deciding}
                  onPress={() => {
                    approvalDrafts.discard(approvalId);
                    onClose();
                  }}
                />
              </View>
              <View style={styles.half}>
                <Button
                  variant="primary"
                  wide
                  label={t("mobile.common.done")}
                  disabled={deciding || blocked}
                  onPress={() => {
                    approvalDrafts.save(approvalId);
                    onClose();
                  }}
                />
              </View>
            </View>
          </View>
        </Locked>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 8 },
  editedCard: { gap: 4, padding: 10, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth },
  editedHead: { flexDirection: "row", alignItems: "center" },
  bold: { fontWeight: "600" },
  removed: { textDecorationLine: "line-through" },
  actionsRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  sheetHead: { height: 44, alignItems: "center", justifyContent: "center", marginTop: -8, marginBottom: 8 },
  sheetTitle: { fontWeight: "600" },
  sheetClose: { position: "absolute", right: 0, top: 0, bottom: 0, justifyContent: "center" },
  form: { gap: 16 },
  fieldGroup: { gap: 6 },
  label: { paddingHorizontal: 2 },
  fromRow: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  fromChip: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  input: {
    minHeight: 44,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  sheetFoot: { flexDirection: "row", gap: 8, marginTop: 4 },
  half: { flex: 1 },
});
