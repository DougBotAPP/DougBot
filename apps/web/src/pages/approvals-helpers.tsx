import type { Agent, Approval, ConnectorDef } from "@dougbot/client";
import { useCatalog, useCustomServers, useDecideApproval, useDecideApprovals } from "@dougbot/client";
import { APPROVAL_REASON_MAX, approveAllScope } from "@dougbot/client/lib/approval-card";
import { useApprovalDraftsState } from "@dougbot/client/lib/approval-draft";
import { approvalAction, approvalRisk } from "@dougbot/client/lib/approval-kind";
import { approvalCode, approvalReadsOnly, approvalValues } from "@dougbot/client/lib/approval-words";
import { fromServer, itemName } from "@dougbot/client/lib/connected";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import { connectorName } from "@dougbot/client/lib/scopes";
import { simpleScreens } from "@dougbot/client/lib/simple-mode";
import {
  Button,
  Chip,
  cx,
  Dialog,
  DialogBody,
  DialogFooter,
  Field,
  Icon,
  LimitLine,
  Locked,
  limitShown,
  modKey,
  overLimit,
  Textarea,
  Tip,
} from "@dougbot/ui";
import type { TFunction } from "i18next";
import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { editedWords, useDraftButton } from "@/components/ApprovalDraft";
import { ConnectorIcon } from "@/components/connector-icon";
import { EmailLetter } from "@/components/EmailLetter";
import { useOrg } from "@/components/org-context";
import { prepareBurst } from "@/components/Sky";
import { useTextLimit } from "@/hooks/useTextLimit";
import { inlineWords } from "@/lib/markdown";
import { useToast } from "@/lib/toast";
import "./approvals.css";

/** "github · acme" with the brand icon, or the app's own tool. */
export type ApprovalVia = {
  kind: "mail" | "connector" | "own";
  name: string;
  account: string | null;
  def: ConnectorDef | null;
  /** A server connected by address: its own icon. */
  image?: string | null;
};

/** What an approval goes through: a mailbox, a server connected by address, a catalog connector, or the app itself. */
export function useApprovalVia(approval: Approval): ApprovalVia {
  return useApprovalVias([approval])(approval);
}

/**
 * What each request goes through, as `useApprovalVia` says it, for a list read at once (a digest's rows): the servers
 * connected by address are asked for only when one of the requests goes through one.
 */
export function useApprovalVias(list: readonly Pick<Approval, "connector">[]): (approval: Approval) => ApprovalVia {
  const { t } = useTranslation();
  const { org } = useOrg();
  const catalog = useCatalog();
  const servers = useCustomServers(
    org.id,
    list.some((a) => a.connector?.startsWith("custom:")),
  );
  return (approval) => {
    // An email goes through a mailbox, not a catalog connector ("email" has no entry): the box and its provider.
    if (approval.email)
      return { kind: "mail", name: approval.email.mailbox, account: approval.email.provider, def: null };
    if (!approval.connector) return { kind: "own", name: t("approvals.panel.builtIn"), account: null, def: null };
    // A server connected by address (`custom:{connectionId}`): its own name, and its preset's icon when it has one.
    const customId = approval.connector.startsWith("custom:") ? approval.connector.slice("custom:".length) : null;
    const server = customId ? servers.data?.find((s) => s.id === customId) : undefined;
    const custom = server ? fromServer(server, catalog.data?.connectors ?? []) : null;
    const def = custom ? custom.def : (catalog.data?.connectors.find((c) => c.id === approval.connector) ?? null);
    const name = custom
      ? itemName(t, custom)
      : customId
        ? t("approvals.panel.orgConnector")
        : connectorName(t, def ?? { id: approval.connector, label: approval.connector });
    return { kind: "connector", name, account: approval.connectorAccount ?? null, def, image: custom?.image };
  };
}

export function ViaGlyph({ via }: { via: ApprovalVia }) {
  if (via.kind === "connector") return <ConnectorIcon def={via.def} image={via.image} label={via.name} />;
  return (
    <span className="ap-conn__own" aria-hidden="true">
      <Icon name={via.kind === "mail" ? "mail" : "shield"} size={14} />
    </span>
  );
}

export function ConnectorLine({ approval }: { approval: Approval }) {
  const via = useApprovalVia(approval);
  return (
    <span className="ap-conn">
      <ViaGlyph via={via} />
      <b>{via.name}</b>
      {via.account && <span className="ap-conn__account">· {via.account}</span>}
    </span>
  );
}

/** Only the logo, its name in a tooltip and for screen readers (the approval sentence in Notificações). */
export function ConnectorMark({ approval }: { approval: Approval }) {
  const via = useApprovalVia(approval);
  const label = via.account ? `${via.name} · ${via.account}` : via.name;
  return (
    // Focusable so a keyboard reaches the name in its tip.
    <Tip
      className="ap-conn-mark"
      role="img"
      aria-label={label}
      tabIndex={0}
      tip={label}
      look="ap-conn-mark__tip"
      align="center"
      delay={0}
    >
      <ViaGlyph via={via} />
    </Tip>
  );
}

/** A value longer than this (a message, a command with its flags) takes a row of its own in the details, whole. */
const LONG_VALUE = 80;

/** The fields a request's values are labelled by in the reader's words (`approvals.fields`). */
const FIELDS = ["type", "title", "client", "caption", "date", "channel"] as const;
const isField = (key: string): key is (typeof FIELDS)[number] => (FIELDS as readonly string[]).includes(key);

export function ExactAction({
  approval,
  max,
  without,
  bare,
}: {
  approval: Approval;
  max?: number;
  /** A value shown on its own above (the text a request writes): left out of the rows, kept in the technical details. */
  without?: string;
  /** Without the connector line and "Só lê" (the review's facts say both). */
  bare?: boolean;
}) {
  const { t } = useTranslation();
  const simple = simpleScreens(useOrg().org);
  if (approval.email) return <EmailLetter email={approval.email} full={!max} />;
  const full = max === undefined;
  const label = (key: string) => {
    const k = key.replace(/_id$/, "");
    return isField(k) ? t(`approvals.fields.${k}`) : undefined;
  };
  const opts = full ? { long: true, code: false, label, ids: !simple } : { max, code: false, label, ids: !simple };
  const omitted = without
    ? approvalValues(
        { ...approval, params: { [without]: approval.params?.[without] } },
        { ...opts, max: undefined },
      )[0]?.[0]
    : undefined;
  const values = approvalValues(approval, opts).filter(([k]) => k !== omitted);
  const code = full ? approvalCode(approval) : [];
  const rows =
    approval.tool === "run_code"
      ? values.flatMap(([label, value]): [string, string][] =>
          label === "Language" ? [] : [[label === "Keys" ? t("approvals.valueKeys") : label, value]],
        )
      : values;
  return (
    <div className="ap-exact">
      {!bare && (
        <div className="ap-exact__via">
          <ConnectorLine approval={approval} />
          {approvalReadsOnly(approval) && <Chip icon="eye">{t("approvals.readsOnly")}</Chip>}
        </div>
      )}
      {rows.length > 0 &&
        (full ? (
          <dl className="ap-exact__rows">
            {rows.map(([label, value]) => (
              <div key={label} data-long={value.length > LONG_VALUE || undefined}>
                <dt>{label}</dt>
                <dd>{inlineWords(value)}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <div className="ap-exact__facts">
            {rows.map(([label, value]) => (
              <Chip key={label}>
                {label}: {value}
              </Chip>
            ))}
          </div>
        ))}
      {full && !simple && (
        <details className="ap-exact__tech">
          <summary>{t("approvals.technical")}</summary>
          {code.map(([label, text]) => (
            <pre key={label}>{text}</pre>
          ))}
          <pre>{`${approval.tool}\n${JSON.stringify(approval.params ?? {}, null, 2)}`}</pre>
        </details>
      )}
    </div>
  );
}

/** Approve: one click, or a hold for high risk (let go early and nothing happens). */
export function ApproveButton({
  approval,
  block,
  tip,
  once,
  label,
  hold,
}: {
  approval: Approval;
  block?: boolean;
  tip?: string;
  /** The quiet button beside "Aprovar sempre" where that one leads: "Só desta vez". */
  once?: boolean;
  /** Its words where a card says them its own way (the conversation's "Pode postar"). */
  label?: string;
  /** Its words while it must be held, where a card says them its own way ("Segure para enviar"). */
  hold?: string;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const decide = useDecideApproval(org.id);
  const draft = useDraftButton(approval);
  const edited = draft.edited ? editedWords(t, approval) : null;
  return (
    <HoldToApprove
      label={edited?.label ?? label ?? (once ? t("approval.once") : t(`approval.approve.${approvalAction(approval)}`))}
      holdLabel={edited?.hold ?? hold}
      blocked={draft.blocked}
      quiet={once}
      high={approvalRisk(approval) === "high"}
      block={block}
      id={approval.id}
      tip={tip}
      pending={decide.isPending}
      onGo={(el) => {
        const burst = prepareBurst(el);
        decide.mutate({ id: approval.id, decision: "approve" }, { onSuccess: burst });
      }}
    />
  );
}

/**
 * The approve button itself: one click, or held for `high` risk; `id` lets A focus it. `tip`: what approving does, in
 * its tip (the bar under a request holds only its buttons).
 */
export function HoldToApprove({
  label,
  high,
  block,
  id,
  tip,
  pending,
  onGo,
  quiet,
  blocked,
  holdLabel,
}: {
  label: string;
  blocked?: boolean;
  holdLabel?: string;
  quiet?: boolean;
  high: boolean;
  block?: boolean;
  id: string;
  tip?: string;
  pending: boolean;
  onGo: (el: HTMLElement) => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const [holding, setHolding] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const held = useRef(false);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const tipped = (button: ReactElement) =>
    tip ? (
      <Tip tip={tip} look="ac-hint__bubble ac-glass" align="center" button>
        {button}
      </Tip>
    ) : (
      button
    );
  if (!high)
    return tipped(
      <Button
        variant={quiet ? undefined : "primary"}
        size="sm"
        block={block}
        icon={quiet ? undefined : "check"}
        data-approve={id}
        disabled={pending || blocked}
        loading={pending}
        onClick={(e) => onGo(e.currentTarget)}
      >
        {label}
      </Button>,
    );
  const start = (el: HTMLElement) => {
    if (timer.current || pending || blocked) return;
    held.current = false;
    setHolding(true);
    timer.current = setTimeout(() => {
      timer.current = null;
      held.current = true;
      setHolding(false);
      onGo(el);
    }, 1100);
  };
  const stop = () => {
    if (!timer.current) return;
    clearTimeout(timer.current);
    timer.current = null;
    setHolding(false);
  };
  return tipped(
    <Button
      variant="primary"
      size="sm"
      block={block}
      icon="check"
      className={cx("ap-hold", holding && "is-holding")}
      data-approve={id}
      aria-label={t("approvals.holdLabel", { action: label })}
      disabled={pending || blocked}
      loading={pending}
      onPointerDown={(e: PointerEvent<HTMLButtonElement>) => {
        if (e.button > 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        start(e.currentTarget);
      }}
      onPointerUp={stop}
      onPointerCancel={stop}
      onLostPointerCapture={stop}
      onContextMenu={(e) => {
        if (timer.current) e.preventDefault();
      }}
      onKeyDown={(e: KeyboardEvent<HTMLButtonElement>) => {
        if ((e.key === " " || e.key === "Enter") && !e.repeat) {
          e.preventDefault();
          start(e.currentTarget);
        }
      }}
      onKeyUp={(e: KeyboardEvent<HTMLButtonElement>) => {
        if (e.key === " " || e.key === "Enter") stop();
      }}
      onClick={(e) => {
        if (e.detail > 0 && !held.current && !timer.current && !pending) toast.show(t("approvals.holdHint"), "info");
        held.current = false;
      }}
    >
      {holdLabel ?? t("approvals.hold")}
    </Button>,
  );
}

/**
 * "Aprovar tudo" / "Agora não para todos" over one card's requests: exactly the ones listed now that this person
 * may decide (one joining during the click is never approved unseen). Held when any of them is high risk.
 */
export function ApproveAll({
  items,
  label,
  holdLabel,
  children,
}: {
  items: Approval[];
  label?: string;
  holdLabel?: string;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const decide = useDecideApprovals(org.id);
  const { ids } = approveAllScope(items);
  const drafts = useApprovalDraftsState(ids);
  const [confirmRefuse, setConfirmRefuse] = useState(false);
  const [reason, setReason] = useState("");
  if (ids.length < 2) return null;
  const high = items.some((a) => ids.includes(a.id) && approvalRisk(a) === "high");
  return (
    <>
      <HoldToApprove
        label={label ?? t("approval.all.approve")}
        holdLabel={holdLabel}
        high={high}
        id={`all-${ids[0]}`}
        pending={decide.isPending}
        blocked={drafts.blocked > 0}
        onGo={(el) => {
          const burst = prepareBurst(el);
          decide.mutate({ ids, decision: "approve" }, { onSuccess: burst });
        }}
      />
      {children}
      <Button
        size="sm"
        disabled={decide.isPending}
        loading={decide.isPending && decide.variables?.decision === "refuse"}
        onClick={() => setConfirmRefuse(true)}
      >
        {t("approval.all.refuse")}
      </Button>
      <Dialog
        open={confirmRefuse}
        onOpenChange={(o) => {
          if (!o && !decide.isPending) setConfirmRefuse(false);
        }}
        title={t("approval.all.refuse")}
        closeLabel={t("common.close")}
        width={440}
      >
        <DialogBody>
          <Field label={t("approvals.refuseLabel")}>
            <Textarea
              rows={2}
              value={reason}
              maxLength={APPROVAL_REASON_MAX}
              placeholder={t("approvals.refusePlaceholder")}
              onChange={(e) => setReason(e.target.value)}
            />
          </Field>
        </DialogBody>
        <DialogFooter>
          <Button disabled={decide.isPending} onClick={() => setConfirmRefuse(false)}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="danger"
            loading={decide.isPending && decide.variables?.decision === "refuse"}
            onClick={() =>
              decide.mutate(
                { ids, decision: "refuse", ...(reason.trim() ? { reason: reason.trim() } : {}) },
                {
                  onSuccess: () => {
                    setConfirmRefuse(false);
                    setReason("");
                  },
                },
              )
            }
          >
            {t("approvals.refuseConfirm")}
          </Button>
        </DialogFooter>
      </Dialog>
    </>
  );
}

/** Said when this person may decide only some of a card's requests: "Aprovar tudo" covers only those. */
export function approveAllPartial(t: TFunction, items: Approval[], who: string | undefined) {
  const { ids, waiting, blocked } = approveAllScope(items);
  if (blocked === 0 || ids.length === 0) return null;
  return t("approval.all.partial", {
    mine: ids.length,
    count: waiting,
    who: who ?? t("approval.all.partialAdmin"),
  });
}

const SUGGESTIONS = ["later", "review", "tests", "smaller"] as const;

/** Refuse with a reason the agent reads (and keeps as a lesson). */
export function RefuseBox({
  approval,
  agent,
  draft,
  onDraft,
  onClearDraft,
  onCancel,
}: {
  approval: Approval;
  agent?: Agent;
  draft?: string;
  onDraft?: (value: string) => void;
  onClearDraft?: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const decide = useDecideApproval(org.id);
  const [localReason, setLocalReason] = useState(draft ?? "");
  const reason = draft ?? localReason;
  const setReason = (next: string) => {
    setLocalReason(next);
    onDraft?.(next);
  };
  const g = agentGrammar(agent?.name ?? "");
  const id = `ap-reason-${approval.id}`;
  const ref = useRef<HTMLTextAreaElement>(null);
  const limit = useTextLimit(APPROVAL_REASON_MAX);
  const tooLong = overLimit(reason, limit);
  useEffect(() => ref.current?.focus(), []);
  const send = () =>
    !tooLong &&
    decide.mutate(
      { id: approval.id, decision: "refuse", reason: reason.trim() || undefined },
      {
        onSuccess: () => {
          setLocalReason("");
          onClearDraft?.();
          toast.show(t("approvals.refused", { name: g.name }), "info");
        },
      },
    );
  return (
    <div className="ap-refuse" data-esc-own="">
      <Locked when={decide.isPending}>
        <label htmlFor={id}>{t("approvals.refuseLabel")}</label>
        <textarea
          id={id}
          ref={ref}
          rows={2}
          value={reason}
          placeholder={t("approvals.refusePlaceholder")}
          aria-invalid={tooLong || undefined}
          aria-describedby={limitShown(reason, limit) ? `${id}-limit` : undefined}
          onChange={(e) => setReason(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) send();
            if (e.key === "Escape") {
              e.stopPropagation();
              onCancel();
            }
          }}
        />
        <LimitLine id={`${id}-limit`} value={reason} limit={limit} />
        <div className="ap-refuse__suggest">
          {SUGGESTIONS.map((s) => (
            <button key={s} type="button" onClick={() => setReason(t(`approvals.suggest.${s}`))}>
              {t(`approvals.suggest.${s}`)}
            </button>
          ))}
        </div>
        <div className="ap-refuse__row">
          <span className="ap-refuse__learn">{t("approvals.refuseLearn", { context: g.context, name: g.name })}</span>
          <span className="ap-refuse__acts">
            <Button variant="ghost" size="sm" onClick={onCancel}>
              {t("approvals.back")}
            </Button>
            <Button
              variant="danger"
              size="sm"
              kbd={[modKey(), "↵"]}
              disabled={tooLong}
              loading={decide.isPending}
              onClick={send}
            >
              {t("approvals.refuseConfirm")}
            </Button>
          </span>
        </div>
      </Locked>
    </div>
  );
}
