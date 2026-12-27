import { useDecideDougCentral, useDelegateDougCentral } from "@dougbot/client";
import {
  type DougCentralDecision,
  type DougCentralRoute,
  type DougCentralWorkspace,
  delegateItems,
  sendOutcome,
  talkableWorkspaces,
} from "@dougbot/client/lib/doug-central";
import {
  type DougCentralTarget,
  delegateGroups,
  dougCentralClientId,
  dougPulse,
} from "@dougbot/client/lib/doug-central-view";
import { type ReactNode, useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { Button, haptics, Icon, type IconName, PressScale, Sheet, Text, useTheme, useToast } from "@/ui";
import { useErrorToast } from "../shared/hooks";
import { TextArea } from "../shared/TextArea";
import { DougFace, DougId } from "./DougMark";
import { codeText, dougName, pulseText } from "./words";

/** The most Dougs one send reaches (the server's own cap). */
export const MAX_DISPATCH = 20;

/**
 * What a sheet shows while it slides out: the last thing it was opened with. Unmounted on close, a sheet lost its
 * slide; kept, it shows what it showed until it is gone.
 */
export function useKept<T>(value: T | null): T | null {
  const last = useRef<T | null>(value);
  if (value !== null) last.current = value;
  return value ?? last.current;
}

/**
 * Doug Central's sheets (docs/adr/doug-0212-doug-central.md, addendum of the phone): the kit's bottom sheet, solid for
 * what asks for a decision, glass for a picker; on a tablet a centered card, never stretched from edge to edge (the
 * kit's `Sheet`, from 768 points wide).
 */
export function CentralSheet({
  open,
  onClose,
  onGone,
  solid = false,
  children,
}: {
  open: boolean;
  onClose: () => void;
  onGone?: () => void;
  solid?: boolean;
  children?: ReactNode;
}) {
  return (
    <Sheet open={open} onClose={onClose} onGone={onGone} solid={solid}>
      {children}
    </Sheet>
  );
}

export function SheetTitle({ title, subtitle }: { title: string; subtitle?: string | null }) {
  return (
    <View style={styles.title}>
      <Text variant="title2" accessibilityRole="header">
        {title}
      </Text>
      {subtitle ? (
        <Text variant="footnote" tone="muted">
          {subtitle}
        </Text>
      ) : null}
    </View>
  );
}

/** A quiet line with its icon: what a sheet promises (isolation, a draft to review). */
export function Notice({ icon, text, tone }: { icon: IconName; text: string; tone?: "danger" | "amber" }) {
  const { colors } = useTheme();
  const color = tone === "danger" ? colors.danger : tone === "amber" ? colors.amber : colors.muted;
  return (
    <View style={styles.notice} accessibilityRole={tone === "danger" ? "alert" : undefined}>
      <Icon name={icon} size={16} color={color} />
      <Text variant="footnote" style={[styles.noticeText, { color: tone ? color : colors.ink2 }]}>
        {text}
      </Text>
    </View>
  );
}

/** A sheet's foot: Cancelar and the one action, side by side, each a finger's 44. */
function Foot({ children }: { children: ReactNode }) {
  return <View style={styles.foot}>{children}</View>;
}

/** The decision a sheet is about: its Doug, its title, its workspace and kind. */
function Subject({ d, w }: { d: DougCentralDecision; w: DougCentralWorkspace | undefined }) {
  const { t } = useTranslation();
  return (
    <View style={styles.subject}>
      <DougFace color={w?.color} size={28} />
      <View style={styles.subjectText}>
        <Text variant="callout" style={styles.strong} numberOfLines={3}>
          {d.title}
        </Text>
        <Text variant="caption" tone="muted" numberOfLines={1}>
          {[w?.name, t(`dougCentral.triage.kinds.${d.kind}`)].filter(Boolean).join(" · ")}
        </Text>
      </View>
    </View>
  );
}

export type DecideKind = "approve" | "adjust" | "refuse";

/**
 * Aprovar (a sensitive one, or one with a draft to review, asks once more: ADR 0173), Pedir ajuste (words required) or
 * Recusar (words optional), each to the decision's own workspace, never to another.
 */
export function DecideSheet({
  sheet,
  workspaces,
  onClose,
}: {
  sheet: { kind: DecideKind; decision: DougCentralDecision } | null;
  workspaces: DougCentralWorkspace[];
  onClose: () => void;
}) {
  const open = sheet !== null;
  const [rendered, setRendered] = useState(open);
  if (open && !rendered) setRendered(true);
  const shown = useKept(sheet);
  const handleGone = useCallback(() => setRendered(false), []);
  if (!shown && !rendered) return null;
  return (
    <CentralSheet open={open} onClose={onClose} onGone={handleGone} solid>
      {rendered && shown ? <DecideSheetBody shown={shown} workspaces={workspaces} onClose={onClose} /> : null}
    </CentralSheet>
  );
}

function DecideSheetBody({
  shown,
  workspaces,
  onClose,
}: {
  shown: { kind: DecideKind; decision: DougCentralDecision };
  workspaces: DougCentralWorkspace[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const decide = useDecideDougCentral();
  const toast = useToast();
  const failed = useErrorToast();
  const [reason, setReason] = useState("");
  const close = () => {
    onClose();
    setReason("");
  };
  const d = shown.decision;
  const w = workspaces.find((x) => x.orgId === d.orgId);
  const kind = shown.kind;
  const ready = kind !== "adjust" || reason.trim().length > 0;
  const submit = () => {
    if (!ready || decide.isPending) return;
    haptics.light();
    decide.mutate(
      {
        orgId: d.orgId,
        kind: d.kind,
        targetId: d.targetId,
        decision: kind,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      },
      {
        onSuccess: () => {
          haptics.success();
          toast({ title: t(`dougCentral.triage.done.${kind}`) });
        },
        onError: failed,
      },
    );
    close();
  };
  const title =
    kind === "approve"
      ? t("dougCentral.confirm.approveTitle")
      : kind === "adjust"
        ? t("dougCentral.confirm.adjustTitle")
        : t("dougCentral.confirm.refuseTitle");
  return (
    <View style={styles.body}>
      <SheetTitle title={title} />
      <Subject d={d} w={w} />
      {kind === "approve" ? (
        <View style={styles.notes}>
          <Notice icon="shield" text={t("dougCentral.confirm.approveBody", { workspace: w?.name ?? "" })} />
          {d.review ? <Notice icon="eye" text={t("dougCentral.confirm.approveReview")} /> : null}
        </View>
      ) : (
        <View style={styles.field}>
          <Text variant="footnote" tone="muted">
            {kind === "adjust" ? t("dougCentral.confirm.adjustLabel") : t("dougCentral.confirm.refuseLabel")}
          </Text>
          <TextArea
            value={reason}
            onChangeText={setReason}
            placeholder={kind === "adjust" ? t("dougCentral.confirm.adjustPlaceholder") : undefined}
            accessibilityLabel={
              kind === "adjust" ? t("dougCentral.confirm.adjustLabel") : t("dougCentral.confirm.refuseLabel")
            }
            autoFocus={kind === "adjust"}
          />
        </View>
      )}
      <Foot>
        <View style={styles.half}>
          <Button variant="secondary" wide label={t("dougCentral.confirm.cancel")} onPress={close} />
        </View>
        <View style={styles.half}>
          <Button
            variant="primary"
            wide
            disabled={!ready}
            loading={decide.isPending}
            label={
              kind === "approve"
                ? t("dougCentral.confirm.approveConfirm")
                : kind === "adjust"
                  ? t("dougCentral.confirm.adjustSend")
                  : t("dougCentral.confirm.refuseConfirm")
            }
            onPress={submit}
          />
        </View>
      </Foot>
    </View>
  );
}

/**
 * Delegar ao Doug, one decision or a batch: each workspace's Doug gets one message naming only its own decisions, and
 * the person's words with it. Delegating is not approving (`delegated_not_a_yes`): the Doug works it out and asks again
 * where it must. The same `clientId` for every try of one sheet, so a retry never sends twice.
 */
export function DelegateSheet({
  decisions,
  workspaces,
  onClose,
  onDone,
}: {
  decisions: DougCentralDecision[] | null;
  workspaces: DougCentralWorkspace[];
  onClose: () => void;
  onDone: () => void;
}) {
  const open = decisions !== null;
  const [rendered, setRendered] = useState(open);
  if (open && !rendered) setRendered(true);
  const shown = useKept(decisions);
  const handleGone = useCallback(() => setRendered(false), []);
  return (
    <CentralSheet open={open} onClose={onClose} onGone={handleGone} solid>
      {rendered && shown ? (
        <DelegateSheetBody
          decisions={decisions}
          list={shown}
          workspaces={workspaces}
          onClose={onClose}
          onDone={onDone}
        />
      ) : null}
    </CentralSheet>
  );
}

function DelegateSheetBody({
  decisions,
  list,
  workspaces,
  onClose,
  onDone,
}: {
  decisions: DougCentralDecision[] | null;
  list: DougCentralDecision[];
  workspaces: DougCentralWorkspace[];
  onClose: () => void;
  onDone: () => void;
}) {
  const { t, i18n } = useTranslation();
  const delegate = useDelegateDougCentral();
  const toast = useToast();
  const failed = useErrorToast();
  const [words, setWords] = useState("");
  // One id per opening of the sheet: a second press of Delegar (a slow answer) is the same send.
  const clientId = useMemo(() => (decisions ? dougCentralClientId() : ""), [decisions]);
  const groups = delegateGroups(list, workspaces);
  const items = delegateItems(list);
  const close = () => {
    onClose();
    setWords("");
  };
  const submit = () => {
    if (items.length === 0 || delegate.isPending) return;
    haptics.light();
    delegate.mutate(
      { items, clientId, ...(words.trim() ? { instruction: words.trim() } : {}) },
      {
        onSuccess: (results) => {
          const { sent, failed: lost } = sendOutcome(results);
          if (sent.length > 0) {
            haptics.success();
            toast({ title: t("dougCentral.triage.done.delegate") });
          }
          for (const f of lost) {
            const name = workspaces.find((w) => w.orgId === f.orgId)?.name ?? "";
            toast({ title: `${name}: ${codeText(t, f.code, i18n.language)}`, icon: "x", lines: 2 });
          }
          onDone();
          close();
        },
        onError: failed,
      },
    );
  };
  const one = list.length === 1 ? list[0] : undefined;
  return (
    <View style={styles.body}>
      <SheetTitle title={t("dougCentral.confirm.delegateTitle")} />
      {one ? (
        <Subject d={one} w={workspaces.find((w) => w.orgId === one.orgId)} />
      ) : (
        <View style={styles.groups}>
          {groups.map((g) => (
            <View key={g.orgId} style={styles.group}>
              <DougFace color={g.color} size={22} />
              <Text variant="callout" numberOfLines={1} style={styles.groupName}>
                {g.name}
              </Text>
              <Text variant="footnote" tone="muted">
                {t("dougCentral.confirm.delegateEach", { count: g.count })}
              </Text>
            </View>
          ))}
        </View>
      )}
      <View style={styles.field}>
        <Text variant="footnote" tone="muted">
          {t("dougCentral.confirm.delegateLabel")}
        </Text>
        <TextArea
          value={words}
          onChangeText={setWords}
          placeholder={t("dougCentral.confirm.delegatePlaceholder")}
          accessibilityLabel={t("dougCentral.confirm.delegateLabel")}
        />
      </View>
      <Notice icon="lock" text={t("dougCentral.confirm.delegateNote")} />
      <Foot>
        <View style={styles.half}>
          <Button variant="secondary" wide label={t("dougCentral.confirm.cancel")} onPress={close} />
        </View>
        <View style={styles.half}>
          <Button
            variant="primary"
            wide
            disabled={items.length === 0}
            loading={delegate.isPending}
            label={t("dougCentral.confirm.delegateSend")}
            onPress={submit}
          />
        </View>
      </Foot>
    </View>
  );
}

/** A send waiting for the person's yes: Automático's suggestion, or several Dougs, or all. */
export interface PendingSend {
  body: string;
  clientId: string;
  route: DougCentralRoute | null;
  picked: string[];
}

/**
 * Before a message goes to more than one Doug, or where Automático suggested: who gets it and why, each one's own
 * isolated copy (no Doug reads another workspace), and the person confirms. Nothing is sent before.
 */
export function ConfirmSendSheet({
  pending,
  workspaces,
  sending,
  onChange,
  onCancel,
  onConfirm,
}: {
  pending: PendingSend | null;
  workspaces: DougCentralWorkspace[];
  sending: boolean;
  onChange: (picked: string[]) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const open = pending !== null;
  const [rendered, setRendered] = useState(open);
  if (open && !rendered) setRendered(true);
  const shown = useKept(pending);
  const handleGone = useCallback(() => setRendered(false), []);
  if (!shown && !rendered) return null;
  return (
    <CentralSheet open={open} onClose={onCancel} onGone={handleGone} solid>
      {rendered && shown ? (
        <ConfirmSendBody
          shown={shown}
          workspaces={workspaces}
          sending={sending}
          onChange={onChange}
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      ) : null}
    </CentralSheet>
  );
}

function ConfirmSendBody({
  shown,
  workspaces,
  sending,
  onChange,
  onCancel,
  onConfirm,
}: {
  shown: PendingSend;
  workspaces: DougCentralWorkspace[];
  sending: boolean;
  onChange: (picked: string[]) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const picked = new Set(shown.picked);
  const reasons = new Map(shown.route?.candidates.map((c) => [c.orgId, c.reasons]) ?? []);
  const tooMany = picked.size > MAX_DISPATCH;
  const suggested = shown.route && shown.route.mode !== "none";
  const toggle = (orgId: string) => {
    haptics.selection();
    onChange(picked.has(orgId) ? shown.picked.filter((id) => id !== orgId) : [...shown.picked, orgId]);
  };
  return (
    <View style={styles.body}>
      <SheetTitle title={suggested ? t("dougCentral.composer.suggested") : t("dougCentral.composer.confirmTitle")} />
      <Text variant="callout" style={[styles.quote, { borderLeftColor: colors.line }]} numberOfLines={6}>
        {shown.body}
      </Text>
      {shown.route?.mode === "none" ? (
        <Text variant="footnote" tone="muted">
          {t("dougCentral.composer.noSuggestion")}
        </Text>
      ) : null}
      <View style={styles.picks}>
        {workspaces.map((w) => {
          const can = w.canTalk && w.state === "ok";
          const on = picked.has(w.orgId);
          const why = reasons.get(w.orgId) ?? [];
          const note = !can
            ? t("dougCentral.composer.cantTalk")
            : why.length > 0 && on
              ? why.map((r) => t(`dougCentral.composer.reasons.${r}`)).join(" · ")
              : null;
          return (
            <PressScale
              key={w.orgId}
              onPress={() => toggle(w.orgId)}
              disabled={!can}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: on, disabled: !can }}
              accessibilityLabel={`${dougName(w, t("dougCentral.dougFallback"))}, ${w.name}`}
              accessibilityHint={note ?? undefined}
              style={[styles.pick, !can ? styles.off : null]}
              contentStyle={styles.pickIn}
            >
              <Icon name={on ? "checkc" : "circle"} size={22} color={on ? colors.greenText : colors.faint} />
              <View style={styles.pickText}>
                <DougId
                  color={w.color}
                  name={dougName(w, t("dougCentral.dougFallback"))}
                  workspace={w.name}
                  size={24}
                />
                {note ? (
                  <Text variant="caption" tone="muted" numberOfLines={2} style={styles.pickNote}>
                    {note}
                  </Text>
                ) : null}
              </View>
            </PressScale>
          );
        })}
      </View>
      <Notice icon="lock" text={t("dougCentral.composer.isolation")} />
      {tooMany ? (
        <Notice icon="info" tone="amber" text={t("dougCentral.composer.tooMany", { count: MAX_DISPATCH })} />
      ) : null}
      <Foot>
        <View style={styles.half}>
          <Button variant="secondary" wide label={t("dougCentral.confirm.cancel")} onPress={onCancel} />
        </View>
        <View style={styles.half}>
          <Button
            variant="primary"
            wide
            disabled={picked.size === 0 || tooMany}
            loading={sending}
            label={
              picked.size === 0
                ? t("dougCentral.composer.pickOne")
                : t("dougCentral.composer.confirmSend", { count: picked.size })
            }
            onPress={() => {
              if (picked.size > 0 && !tooMany && !sending) onConfirm();
            }}
          />
        </View>
      </Foot>
    </View>
  );
}

/** Who the global command speaks to: Automático, one Doug, several or all (the web's menu, as a sheet). */
export function TargetSheet({
  open,
  target,
  workspaces,
  onPick,
  onClose,
}: {
  open: boolean;
  target: DougCentralTarget;
  workspaces: DougCentralWorkspace[];
  onPick: (target: DougCentralTarget) => void;
  onClose: () => void;
}) {
  const [rendered, setRendered] = useState(open);
  if (open && !rendered) setRendered(true);
  const handleGone = useCallback(() => setRendered(false), []);
  return (
    <CentralSheet open={open} onClose={onClose} onGone={handleGone}>
      {rendered ? <TargetSheetBody target={target} workspaces={workspaces} onPick={onPick} onClose={onClose} /> : null}
    </CentralSheet>
  );
}

function TargetSheetBody({
  target,
  workspaces,
  onPick,
  onClose,
}: {
  target: DougCentralTarget;
  workspaces: DougCentralWorkspace[];
  onPick: (target: DougCentralTarget) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const talkable = talkableWorkspaces(workspaces);
  const pick = (next: DougCentralTarget) => {
    haptics.selection();
    onPick(next);
    onClose();
  };
  return (
    <View style={styles.body}>
      <SheetTitle title={t("dougCentral.composer.routeLabel")} />
      <View style={styles.choices}>
        <Choice
          icon="sparkle"
          label={t("dougCentral.composer.auto")}
          hint={t("dougCentral.composer.autoHint")}
          on={target.mode === "auto"}
          onPress={() => pick({ mode: "auto" })}
        />
        {workspaces.map((w) => {
          const can = w.canTalk && w.state === "ok";
          return (
            <Choice
              key={w.orgId}
              face={w.color}
              label={w.name}
              hint={can ? dougName(w, t("dougCentral.dougFallback")) : t("dougCentral.composer.cantTalk")}
              on={target.mode === "one" && target.orgId === w.orgId}
              disabled={!can}
              onPress={() => pick({ mode: "one", orgId: w.orgId })}
            />
          );
        })}
        <Choice
          icon="grid"
          label={t("dougCentral.composer.several")}
          on={target.mode === "several"}
          disabled={talkable.length < 2}
          onPress={() => pick({ mode: "several", orgIds: [] })}
        />
        <Choice
          icon="members"
          label={t("dougCentral.composer.all")}
          on={target.mode === "all"}
          disabled={talkable.length < 2}
          onPress={() => pick({ mode: "all" })}
        />
      </View>
    </View>
  );
}

/**
 * The header's "Doug Central ▾": every workspace whose Doug is here, to enter it (the app's own switch, closing Doug
 * Central first), with what each has for the person.
 */
export function WorkspacesPickSheet({
  open,
  workspaces,
  onEnter,
  onClose,
}: {
  open: boolean;
  workspaces: DougCentralWorkspace[];
  onEnter: (orgId: string) => void;
  onClose: () => void;
}) {
  const [rendered, setRendered] = useState(open);
  if (open && !rendered) setRendered(true);
  const handleGone = useCallback(() => setRendered(false), []);
  return (
    <CentralSheet open={open} onClose={onClose} onGone={handleGone}>
      {rendered ? <WorkspacesPickBody workspaces={workspaces} onEnter={onEnter} onClose={onClose} /> : null}
    </CentralSheet>
  );
}

function WorkspacesPickBody({
  workspaces,
  onEnter,
  onClose,
}: {
  workspaces: DougCentralWorkspace[];
  onEnter: (orgId: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.body}>
      <SheetTitle title={t("dougCentral.switcher.enter")} subtitle={t("dougCentral.switcher.note")} />
      <View style={styles.choices}>
        {workspaces.map((w) => (
          <Choice
            key={w.orgId}
            face={w.color}
            label={t("dougCentral.roster.enter", { workspace: w.name })}
            hint={pulseText(t, dougPulse(w))}
            on={false}
            trailing="out"
            onPress={() => {
              onClose();
              onEnter(w.orgId);
            }}
          />
        ))}
      </View>
    </View>
  );
}

function Choice({
  icon,
  face,
  label,
  hint,
  on,
  disabled = false,
  trailing,
  onPress,
}: {
  icon?: IconName;
  face?: unknown;
  label: string;
  hint?: string;
  on: boolean;
  disabled?: boolean;
  trailing?: IconName;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  return (
    <PressScale
      onPress={onPress}
      disabled={disabled}
      accessibilityRole={trailing ? "button" : "radio"}
      accessibilityState={trailing ? { disabled } : { selected: on, disabled }}
      accessibilityLabel={hint ? `${label}, ${hint}` : label}
      style={[styles.choice, disabled ? styles.off : null]}
      contentStyle={styles.choiceIn}
    >
      {face !== undefined ? (
        <DougFace color={face} size={24} />
      ) : icon ? (
        <View style={styles.choiceIcon}>
          <Icon name={icon} size={20} color={colors.ink2} />
        </View>
      ) : null}
      <View style={styles.choiceText}>
        <Text variant="callout" numberOfLines={1}>
          {label}
        </Text>
        {hint ? (
          <Text variant="caption" tone="muted" numberOfLines={1}>
            {hint}
          </Text>
        ) : null}
      </View>
      {trailing ? (
        <Icon name={trailing} size={16} color={colors.faint} />
      ) : on ? (
        <Icon name="check" size={18} color={colors.greenText} />
      ) : null}
    </PressScale>
  );
}

const styles = StyleSheet.create({
  body: { gap: 16, paddingTop: 4 },
  title: { gap: 4 },
  notice: { flexDirection: "row", gap: 8, alignItems: "flex-start" },
  noticeText: { flex: 1 },
  foot: { flexDirection: "row", gap: 10, marginTop: 4 },
  half: { flex: 1 },
  subject: { flexDirection: "row", gap: 12, alignItems: "flex-start" },
  subjectText: { flex: 1, minWidth: 0, gap: 2 },
  strong: { fontWeight: "600" },
  notes: { gap: 10 },
  field: { gap: 6 },
  groups: { gap: 10 },
  group: { flexDirection: "row", alignItems: "center", gap: 10 },
  groupName: { flex: 1 },
  quote: { borderLeftWidth: 3, paddingLeft: 12 },
  picks: { gap: 2 },
  pick: { minHeight: 52, borderRadius: 12 },
  pickIn: { flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 8 },
  pickText: { flex: 1, minWidth: 0 },
  pickNote: { marginTop: 2, marginLeft: 32 },
  off: { opacity: 0.45 },
  choices: { gap: 2 },
  choice: { minHeight: 52, borderRadius: 12 },
  choiceIn: { flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 8 },
  choiceIcon: { width: 24, alignItems: "center" },
  choiceText: { flex: 1, minWidth: 0 },
});
