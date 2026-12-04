import { type Agent, type Approval, type Member, useApprovalsDeciding } from "@dougbot/client";
import {
  approvalLine,
  approvalRuns,
  approveAllScope,
  approveAlwaysAlso,
  approveAlwaysOn,
  cardDeadline,
  itemOwnWords,
  type LinePlace,
  runKeys,
} from "@dougbot/client/lib/approval-card";
import { editableOf, pendingDraftEdits, useApprovalDraft } from "@dougbot/client/lib/approval-draft";
import { aheadPhase, approvalAction } from "@dougbot/client/lib/approval-kind";
import { approvalOriginShort, approvalWords } from "@dougbot/client/lib/approval-origin";
import {
  aheadEndLine,
  approvalAskLine,
  approvalDetail,
  approvalGroupWaitsFor,
  approvalLetter,
  approvalLetterTo,
  approvalTitle,
  approvalWaitsFor,
  decisionOutcome,
  requesterDecidesLine,
} from "@dougbot/client/lib/approval-words";
import { changesWhenAsks } from "@dougbot/client/lib/approvals-level";
import { formatTime, nextLabel, whenAt } from "@dougbot/client/lib/format";
import { Button, Dialog, DialogBody, DougApprove, Icon } from "@dougbot/ui";
import { importantApproval } from "@dougbot/ui/motion/micro";
import type { TFunction } from "i18next";
import { type ReactNode, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ApprovalDraftBlock, draftLine } from "@/components/ApprovalDraft";
import { AheadLine, ApproveAlways, CancelAhead } from "@/components/ApprovalItem";
import { DraftSteps, draftSteps } from "@/components/ApprovalSteps";
import { WhenAsksLink } from "@/components/ApprovalsLevelDialog";
import { useOrg } from "@/components/org-context";
import { inlineWords } from "@/lib/markdown";
import {
  ApproveAll,
  ApproveButton,
  approveAllPartial,
  ConnectorMark,
  ExactAction,
  expiryText,
  RefuseBox,
} from "@/pages/ApprovalsPage";
import { approvalPictureId, usePictureUrl } from "@/pages/Decisions";
import {
  OutsideAsks,
  type RequestAnswer,
  RequestCard,
  RequestFuse,
  useAskRegistration,
  useExpired,
} from "./RequestCard";

/** The whole time a request has (24 h when the row doesn't say): the fuse burns down over it. */
const DAY_MS = 24 * 3_600_000;

/**
 * An approval waiting in the conversation, as a request card: the agent's words, what will happen drawn as an
 * attachment's cover (an email as it will go out), the exact action on its line with the app's
 * mark, "Ver o e-mail" / "Ver detalhes" opening it whole in the preview's place (with where it came from), then Approve
 * (held for high risk), "Aprovar sempre" where offered (what it covers on a line under the buttons) and "Agora não"
 * (which asks why, kept as a lesson), in one row under the text, and the fuse to its expiry. Who can't decide sees who it waits for.
 * Decided, expired or canceled, it is the same card: who decided and when where the buttons were.
 */
export function ApprovalAsk({
  approval: row,
  agent,
  members,
  who,
  tail,
  summary = false,
  headless = false,
}: {
  approval: Approval;
  agent: Agent | undefined;
  members: Map<string, Member>;
  /** Who asks, before the kind (Notificações: the card stands away from its conversation). */
  who?: ReactNode;
  /** After the fuse at the footer's end (the notifications' Remind me later and Done). */
  tail?: ReactNode;
  /** One of a summary's cards: the line over them says what they are, so it has no header and no asking line. */
  summary?: boolean;
  /** Inside the conversation card's "Ver antes": the dialog's title says what it is, so no header. */
  headless?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const deciding = useApprovalsDeciding(org.id, [row.id]);
  // Past its deadline it has expired, even before the server's event says so.
  const expired = useExpired(row.status === "pending" ? row.expiresAt : null);
  const approval: Approval = expired && row.status === "pending" ? { ...row, status: "expired" } : row;
  const pending = approval.status === "pending";
  // The Doug stands on a card that was waiting when it showed: he watches its buttons, smiles when it's approved
  // (docs/adr/doug-0060-animations.md, addendum 2026-11-30). A card already decided shows nobody.
  const [doug] = useState(pending);
  const dougDecided = pending ? "waiting" : approval.status === "approved" ? "approved" : "other";
  const [refusing, setRefusing] = useState(false);
  const why = approvalWords(approval);
  const origin = approvalOriginShort(approval);
  const tt = t as unknown as (key: string, options?: Record<string, unknown>) => string;
  const span = Math.max(1, new Date(approval.expiresAt).getTime() - new Date(approval.createdAt).getTime() || DAY_MS);
  const left = Math.max(0, new Date(approval.expiresAt).getTime() - Date.now()) / span;
  const owner = agent?.ownerUserId ? members.get(agent.ownerUserId) : undefined;
  const waits = approvalWaitsFor(approval, owner?.name);
  const requester = requesterDecidesLine(t, approval);
  const title = approvalTitle(t, approval);
  const email = approval.email;
  // An outbound message its reader may edit shows its words, with "Editar" under them.
  const editable = editableOf(approval);
  const editing = Boolean(useApprovalDraft(approval.id) && editable);
  const previewed = Boolean(email || approvalLetter(approval) || editable);
  // What the preview already shows isn't said again on the action's line. A connector's detail is its raw call
  // (`tool · key=value`): its values in words instead, the call under "Ver detalhes". Beside an editable message that
  // is no letter, the line keeps what its words don't say (where it goes, a file).
  const said = !previewed
    ? approvalDetail(approval, i18n.language)
    : editable && !email && !approvalLetter(approval)
      ? draftLine(t, i18n.language, approval)
      : "";
  const detail = said || undefined;
  return (
    <RequestCard
      peek={doug ? <DougApprove decided={dougDecided} celebrate={importantApproval(approval.tool)} /> : undefined}
      id={approval.id}
      kind="approval"
      agent={agent}
      runId={approval.runId}
      who={who}
      label={t(approvalGroupKey(approval, pending))}
      mine={approval.canDecide}
      waitingFor={waits ? t("ask.waitingFor", { name: waits }) : t("approval.waitingAdmin")}
      answer={pending ? undefined : approvalAnswer(t, i18n.language, approval, me.user.id, members)}
      lead={why ?? (summary ? undefined : approvalAskLine(t, pending && approval.canDecide))}
      headless={summary || headless}
      preview={
        previewed ? (
          <ApprovalDraftBlock approval={approval} read={<ApprovalPreview approval={approval} />} />
        ) : undefined
      }
      object={{
        logo: <ConnectorMark approval={approval} />,
        title,
        detail,
        more: email ? t("approval.seeEmail") : t("approval.seeDetails"),
      }}
      // While it is edited the fields are the message: "Ver …" would show the words they replace.
      details={
        editing ? undefined : (
          <>
            <ExactAction approval={approval} />
            {origin && <p className="rq__origin">{tt(origin.key, origin.values)}</p>}
            {requester && <p className="rq__origin">{requester}</p>}
            {!pending && approval.reason && (
              <p className="rq__origin">{t("approval.reasonLine", { reason: approval.reason })}</p>
            )}
          </>
        )
      }
      body={<AheadLine approval={approval} className="ap-ask__ahead" />}
      actions={
        !pending || !approval.canDecide ? undefined : refusing ? (
          <RefuseBox approval={approval} agent={agent} onCancel={() => setRefusing(false)} />
        ) : (
          <>
            <ApproveButton approval={approval} />
            <ApproveAlways approval={approval} agent={agent} />
            <Button size="sm" onClick={() => setRefusing(true)}>
              {t("approval.notNow")}
            </Button>
          </>
        )
      }
      end={
        refusing ? (
          tail
        ) : (
          <>
            <RequestFuse left={left} agent={agent} text={expiryText(t, approval)} />
            {tail}
          </>
        )
      }
      under={
        !refusing && agent && changesWhenAsks(agent, approval) ? (
          <WhenAsksLink approval={approval} agent={agent} />
        ) : undefined
      }
      what={title}
      locked={deciding}
    />
  );
}

/**
 * How a request ended, for its card's footer: who decided ("Aprovado por você", "Recusado por Ana, cobrindo Bia"),
 * when, when one approved ahead runs or ran, and Cancelar while that can still be withdrawn.
 */
function approvalAnswer(
  t: TFunction,
  locale: string,
  approval: Approval,
  meId: string,
  members: Map<string, Member>,
): RequestAnswer {
  const ahead = aheadPhase(approval);
  // No one decided one that ran out: it expired at its deadline (one approved ahead, at its time).
  const ended =
    approval.decidedAt ??
    (approval.status !== "expired" ? null : ahead === "lapsed" ? approval.runAt : approval.expiresAt);
  const note =
    ahead === "scheduled" && approval.runAt
      ? t("approval.ahead.scheduled", { when: nextLabel(locale, approval.runAt) })
      : ahead === "ran" && approval.executedAt
        ? t("approval.ahead.ran", { when: whenAt(t, locale, approval.executedAt) })
        : aheadEndLine(t, approval);
  return {
    done: approval.status === "approved",
    text: decisionOutcome(t, approval, meId, (id) => members.get(id)?.name),
    time: ended ? whenAt(t, locale, ended) : undefined,
    note: note || undefined,
    action: ahead === "scheduled" && approval.canCancel ? <CancelAhead id={approval.id} /> : undefined,
  };
}

/**
 * What an approval will do, drawn as an attachment's cover: an email as it will go out (its subject, to whom, its
 * words), or the words of a message its reader may edit. Anything else: an action's values stay on its line (their
 * names are the tool's own, often English), the whole call under "Ver detalhes".
 */
function ApprovalPreview({ approval }: { approval: Approval }) {
  const { t } = useTranslation();
  const email = approval.email;
  const letter = approvalLetter(approval);
  if (letter) {
    return (
      <div className="rq-mail">
        {letter.subject && <b className="rq-mail__subject">{letter.subject}</b>}
        {approvalLetterTo(t, letter) && <span className="rq-mail__to">{approvalLetterTo(t, letter)}</span>}
        <p className="rq-mail__body">{letter.body}</p>
      </div>
    );
  }
  if (!email) {
    const editable = editableOf(approval);
    if (!editable) return null;
    const phone = typeof approval.params.phone === "string" ? approval.params.phone.trim() : "";
    return (
      <div className="rq-mail">
        {editable.subject?.value && <b className="rq-mail__subject">{editable.subject.value}</b>}
        {phone && <span className="rq-mail__to">{t("approval.email.toList", { to: phone })}</span>}
        <p className="rq-mail__body">{editable.body.value}</p>
      </div>
    );
  }
  return (
    <div className="rq-mail">
      <b className="rq-mail__subject">{email.subject || t("approval.email.noSubject")}</b>
      <span className="rq-mail__to">{email.to.join(", ")}</span>
      {email.body && <p className="rq-mail__body">{email.body}</p>}
    </div>
  );
}

/** "3 pedidos de Ada para Executar sql": a run of requests, said as one. */
const runHead = (t: TFunction, run: Approval[], agent: Agent | undefined) =>
  t("approval.run.head", {
    count: run.length,
    name: agent?.name ?? t("channel.unknownAgent"),
    what: run[0] ? approvalTitle(t, run[0]) : "",
  });

/**
 * Several requests of one agent in one conversation, on one card (the server joins them: `openApprovalCard`).
 * Waiting requests of one kind in a row fold into one run (`approvalRuns`) with "Aprovar todos" and "Ver cada um";
 * a card that is one run is that run, its buttons in the footer. Otherwise each item (or run) is one row: its values
 * and its own buttons at the row's right end, decided ones folded into the list with how they ended, and "Aprovar tudo" /
 * "Agora não para todos" over the ones listed now in the footer, with the earliest deadline's fuse. Someone who may
 * decide only some reads that "Aprovar tudo" covers only those. With every request decided it is the same card, each
 * row saying how it ended, and no footer.
 */
export function ApprovalGroupAsk({
  items,
  agent,
  members,
  who,
  tail,
}: {
  items: Approval[];
  agent: Agent | undefined;
  members: Map<string, Member>;
  /** Who asks, before the kind (Notificações: the card stands away from its conversation). */
  who?: ReactNode;
  /** After the fuse at the footer's end (the notifications' Remind me later and Done). */
  tail?: ReactNode;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const deciding = useApprovalsDeciding(
    org.id,
    items.map((a) => a.id),
  );
  // Which runs are unfolded, by `runKeys`: one stays open while its requests are decided, the card reshaping or not.
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  // Several messages to read before they go are read one at a time (`DraftSteps`); once a card steps, it keeps
  // stepping while one of them waits.
  const [stepped, setStepped] = useState(false);
  const first = items[0];
  if (!first) return null;
  const waiting = items.filter((a) => a.status === "pending");
  const decider = waiting.find((a) => a.canDecide);
  const mine = Boolean(decider);
  const owner = members.get(first.ownerUserId ?? agent?.ownerUserId ?? "");
  const waits = approvalGroupWaitsFor(items, owner?.name);
  const leadItem = waiting[0] ?? first;
  const why = approvalWords(leadItem);
  const always = approveAlwaysOn(items);
  const deadline = cardDeadline(items);
  const left = deadline ? Math.max(0, new Date(deadline).getTime() - Date.now()) / DAY_MS : 0;
  const partial = approveAllPartial(t, items, waits);
  const runs = approvalRuns(items);
  const line = approvalLine(items);
  const [only] = runs;
  const one = runs.length === 1 && only && only.length > 1 ? only : null;
  const steps = draftSteps(items, stepped);
  if (steps && !stepped) setStepped(true);
  const folded = steps ? null : one;
  // The message shown has a held button of its own: the card's says it takes them all.
  const holdAll = steps ? t("approval.draft.holdAll") : undefined;
  const keys = runKeys(runs);
  const isOpen = (key = "") => opened.has(key);
  const setOpen = (key = "", open: boolean) =>
    setOpened((o) => {
      const next = new Set(o);
      if (open) next.add(key);
      else next.delete(key);
      return next;
    });
  const item = (a: Approval, inRun: boolean) => (
    <GroupItem
      key={a.id}
      approval={a}
      lead={leadItem}
      always={!inRun && always.has(a.id)}
      also={approveAlwaysAlso(items, a)}
      place={line.get(a.id)}
      agent={agent}
      members={members}
    />
  );
  /** The card's rows, its folded runs included: of every request, or of those around the stepped ones. */
  const rows = (part: Approval[]) => {
    const partRuns = approvalRuns(part);
    const partKeys = runKeys(partRuns);
    return partRuns.map((run, i) =>
      run.length > 1 && run[0] ? (
        <RunItem
          key={partKeys[i]}
          run={run}
          items={items}
          always={always}
          agent={agent}
          open={isOpen(partKeys[i])}
          onOpenChange={(open) => setOpen(partKeys[i], open)}
        >
          {run.map((a) => item(a, true))}
        </RunItem>
      ) : (
        run[0] && item(run[0], false)
      ),
    );
  };
  return (
    <RequestCard
      id={first.id}
      kind="approval"
      agent={agent}
      runId={first.runId}
      who={who}
      label={t("approval.group")}
      mine={mine}
      ended={waiting.length === 0}
      waitingFor={waits ? t("ask.waitingFor", { name: waits }) : t("approval.waitingAdmin")}
      lead={why ?? approvalAskLine(t, mine, waiting.length || items.length)}
      object={
        folded
          ? { logo: <ConnectorMark approval={first} />, title: runHead(t, folded, agent), more: t("approval.run.show") }
          : undefined
      }
      open={folded ? isOpen(keys[0]) : undefined}
      onOpenChange={folded ? (open) => setOpen(keys[0], open) : undefined}
      body={
        <>
          {folded ? (
            isOpen(keys[0]) && <ul className="rq__items">{folded.map((a) => item(a, true))}</ul>
          ) : steps ? (
            <ul className="rq__items">
              {rows(steps.before)}
              <DraftSteps drafts={steps.drafts}>{(a) => item(a, one !== null)}</DraftSteps>
              {rows(steps.after)}
            </ul>
          ) : (
            <ul className="rq__items">{rows(items)}</ul>
          )}
          {partial && <p className="rq__note">{partial}</p>}
        </>
      }
      actions={
        one ? (
          <RunActions run={one} items={items} always={always} agent={agent} holdLabel={holdAll} />
        ) : approveAllScope(items).ids.length > 1 ? (
          <ApproveAll items={items} holdLabel={holdAll} />
        ) : undefined
      }
      end={
        deadline || tail ? (
          <>
            {deadline && <RequestFuse left={left} agent={agent} text={expiryText(t, { expiresAt: deadline })} />}
            {tail}
          </>
        ) : undefined
      }
      under={
        decider && agent && changesWhenAsks(agent, decider) ? (
          <WhenAsksLink approval={decider} agent={agent} />
        ) : undefined
      }
      what={one ? runHead(t, one, agent) : approvalAskLine(t, mine, waiting.length)}
      locked={deciding}
    />
  );
}

/** A run's decision: "Aprovar todos", "Aprovar sempre" where its kind offers it, "Agora não para todos". */
function RunActions({
  run,
  items,
  always,
  agent,
  holdLabel,
}: {
  run: Approval[];
  items: Approval[];
  always: Set<string>;
  agent: Agent | undefined;
  holdLabel?: string;
}) {
  const { t } = useTranslation();
  const lead = run.find((a) => always.has(a.id) && a.canDecide);
  return (
    <ApproveAll items={run} label={t("approval.run.approve")} holdLabel={holdLabel}>
      {lead && <ApproveAlways approval={lead} agent={agent} also={approveAlwaysAlso(items, lead)} />}
    </ApproveAll>
  );
}

/** A run among other requests on a card: said as one, its buttons under it, "Ver cada um" unfolding its requests. */
function RunItem({
  run,
  items,
  always,
  agent,
  open,
  onOpenChange,
  children,
}: {
  run: Approval[];
  items: Approval[];
  always: Set<string>;
  agent: Agent | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const first = run[0];
  if (!first) return null;
  return (
    <li className="rq__item rq__run ac-actline" data-status="pending">
      <div className="rq__well">
        <span className="rq__logo">
          <ConnectorMark approval={first} />
        </span>
        <span className="rq__wt">
          <b>{runHead(t, run, agent)}</b>
          <button type="button" className="rq__more" aria-expanded={open} onClick={() => onOpenChange(!open)}>
            {t("approval.run.show")}
          </button>
        </span>
      </div>
      <div className="rq__item-acts">
        <RunActions run={run} items={items} always={always} agent={agent} />
      </div>
      {open && <ul className="rq__items">{children}</ul>}
    </li>
  );
}

/**
 * One request on a shared card, one row: its values (and its own why and origin where they differ from the card's lead)
 * with "Ver detalhes" under them, and its own decision at the row's right end while it waits ("Aprovar sempre" on the
 * first of its kind), or how it ended once decided.
 */
function GroupItem({
  approval,
  lead,
  always,
  also,
  place,
  agent,
  members,
}: {
  approval: Approval;
  lead: Approval;
  always: boolean;
  also: string[];
  /** Where it stands on the card: an approved one runs after what the agent asked before it (`approvalLine`). */
  place: LinePlace | undefined;
  agent: Agent | undefined;
  members: Map<string, Member>;
}) {
  const { t, i18n } = useTranslation();
  const { me } = useOrg();
  const [refusing, setRefusing] = useState(false);
  const [open, setOpen] = useState(false);
  const email = approval.email;
  const editable = editableOf(approval);
  // An editable message's words are drawn under the row: its line keeps only what they don't say.
  const detail = editable
    ? draftLine(t, i18n.language, approval) || undefined
    : email
      ? [email.to.join(", "), email.subject].filter(Boolean).join(" · ")
      : approvalDetail(approval, i18n.language) || undefined;
  const pending = approval.status === "pending";
  const own = itemOwnWords(approval, lead);
  const ahead = aheadPhase(approval);
  const runAt = approval.runAt ? nextLabel(i18n.language, approval.runAt) : "";
  const tt = t as unknown as (key: string, options?: Record<string, unknown>) => string;
  const editing = Boolean(useApprovalDraft(approval.id) && editable);
  const letter = editable ? null : approvalLetter(approval);
  // Replaced by the agent's newer request for the same action, on the card under it: one quiet line.
  if (approval.status === "canceled" && approval.supersededById) {
    return (
      <li className="rq__item rq__item--done rq__item--replaced ac-actline" data-status={approval.status}>
        <div className="rq__well">
          <span className="rq__logo">
            <ConnectorMark approval={approval} />
          </span>
          <span className="rq__wt">
            <b>{approvalTitle(t, approval)}</b>
            <small>
              {[
                decisionOutcome(t, approval, me.user.id, (id) => members.get(id)?.name),
                approval.decidedAt && formatTime(i18n.language, approval.decidedAt),
              ]
                .filter(Boolean)
                .join(" · ")}
            </small>
          </span>
        </div>
      </li>
    );
  }
  return (
    <li
      className={pending ? "rq__item ac-actline" : "rq__item rq__item--done ac-actline"}
      data-status={approval.status}
    >
      <div className="rq__well">
        <span className="rq__logo">
          <ConnectorMark approval={approval} />
        </span>
        <span className="rq__wt">
          <b>{approvalTitle(t, approval)}</b>
          {detail && <small>{inlineWords(detail, "it-d")}</small>}
          {letter && (
            <span className="rq-letter">
              {letter.subject && <b className="rq-letter__subject">{letter.subject}</b>}
              {approvalLetterTo(t, letter) && <small className="rq-letter__to">{approvalLetterTo(t, letter)}</small>}
              <span className="rq-letter__body">{letter.body}</span>
            </span>
          )}
          {own.why && <small className="rq__item-why">{inlineWords(own.why, "it-w")}</small>}
          {own.origin && <small className="rq__item-why">{tt(own.origin.key, own.origin.values)}</small>}
          {runAt && (ahead === "asking" || ahead === "scheduled") && (
            <small className="rq__item-why">
              {t(ahead === "asking" ? "approval.ahead.line" : "approval.ahead.scheduled", { when: runAt })}
            </small>
          )}
          {/* Under its words: the row's right end holds its decision. */}
          {!editing && (
            <button type="button" className="rq__more" aria-expanded={open} onClick={() => setOpen(!open)}>
              {email ? t("approval.seeEmail") : t("approval.seeDetails")}
            </button>
          )}
        </span>
      </div>
      {editable && (
        <div className="rq__draft">
          <ApprovalDraftBlock approval={approval} read={<ApprovalPreview approval={approval} />} />
        </div>
      )}
      {pending ? (
        approval.canDecide &&
        !refusing && (
          <div className="rq__item-acts">
            <ApproveButton approval={approval} />
            {always && <ApproveAlways approval={approval} agent={agent} also={also} />}
            <Button size="sm" onClick={() => setRefusing(true)}>
              {t("approval.notNow")}
            </Button>
          </div>
        )
      ) : (
        <p className="rq__item-outcome">
          {decisionOutcome(t, approval, me.user.id, (id) => members.get(id)?.name)}
          {place?.waitsOn
            ? ` · ${t("approval.line.after", {
                // With its place on the card: two requests of one kind ("Criar issue") tell apart by it.
                title: `${approvalTitle(t, place.waitsOn)} (${t("approvals.position", { n: place.waitsOnAt, total: place.count })})`,
              })}`
            : approval.result?.notRunAfter
              ? ` · ${t("approval.line.notRun")}`
              : null}
          {ahead === "scheduled" && approval.canCancel && <CancelAhead id={approval.id} />}
        </p>
      )}
      {open && !editing && (
        <div className="rq__details">
          <ExactAction approval={approval} />
        </div>
      )}
      {refusing && <RefuseBox approval={approval} agent={agent} onCancel={() => setRefusing(false)} />}
    </li>
  );
}

/** A request that posts something (a social post, a scheduled publication): its yes reads "Pode postar". */
const POSTS = /instagram|tiktok|linkedin|facebook|social|post_|_post|schedul|publish/;

/** The yes of a conversation's card, in the mock's words: "Pode postar", "Pode enviar", else the action's verb. */
function goLabel(t: TFunction, approval: Approval) {
  const action = approvalAction(approval);
  if (action === "send") return t("approval.go.send");
  if ((action === "publish" || action === "other") && POSTS.test(`${approval.tool} ${approval.scope}`.toLowerCase()))
    return t("approval.go.post");
  return t(`approval.approve.${action}`);
}

/** What a request's card is called for a screen reader, by where it stands ("Pedido de autorização", "Pedido aprovado"…). */
function approvalGroupKey(approval: Approval, pending: boolean) {
  return pending
    ? "approval.group"
    : approval.status === "approved"
      ? "approval.groupDone"
      : approval.status === "expired"
        ? "approval.groupExpired"
        : approval.status === "canceled"
          ? "approval.groupCanceled"
          : "approval.groupRefused";
}

/**
 * An approval in the conversation, as the mock draws it (docs/adr/doug-0055-redesign-vidro.md): the piece's picture
 * (or a glass tile with the app's mark), its title, one line under it, then the yes in the request's own words ("Pode
 * postar", held for high risk) and "Ver antes". Everything else the request says (why, the exact action, "Agora não",
 * "Aprovar sempre", its deadline, "Mudar quando perguntar") is the full card, behind "Ver antes" in a dialog. Who
 * can't decide reads who it waits for; decided, its line says how it ended.
 */
export function ApprovalCompact({
  approval: row,
  agent,
  members,
}: {
  approval: Approval;
  agent: Agent | undefined;
  members: Map<string, Member>;
}) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const deciding = useApprovalsDeciding(org.id, [row.id]);
  const expired = useExpired(row.status === "pending" ? row.expiresAt : null);
  const approval: Approval = expired && row.status === "pending" ? { ...row, status: "expired" } : row;
  const [open, setOpen] = useState(false);
  const picture = usePictureUrl(approvalPictureId(approval.params));
  const [broken, setBroken] = useState(false);
  const pending = approval.status === "pending";
  const title = approvalTitle(t, approval);
  const owner = agent?.ownerUserId ? members.get(agent.ownerUserId) : undefined;
  const waits = approvalWaitsFor(approval, owner?.name);
  const email = approval.email;
  // Waiting for the viewer: the bar above the composer says it once the card leaves the screen, as any request's.
  const root = useRef<HTMLDivElement>(null);
  // Edited in "Ver antes" and not approved yet: the line says so, and the yes sends the edited words.
  useApprovalDraft(approval.id);
  const edited = pending && pendingDraftEdits(approval.id) !== undefined;
  useAskRegistration(root, pending && approval.canDecide, {
    id: approval.id,
    kind: "approval",
    agentId: agent?.id ?? approval.agentId,
    runId: approval.runId,
    what: title,
  });
  const line = edited
    ? t("approval.draft.edited")
    : pending
      ? email
        ? [email.to.join(", "), email.subject].filter(Boolean).join(" · ")
        : approvalDetail(approval, i18n.language)
      : [
          decisionOutcome(t, approval, me.user.id, (id) => members.get(id)?.name),
          approval.decidedAt && formatTime(i18n.language, approval.decidedAt),
        ]
          .filter(Boolean)
          .join(" · ");
  return (
    // biome-ignore lint/a11y/useSemanticElements: a labelled group, as the full card's (`RequestCard`)
    <div
      ref={root}
      role="group"
      aria-label={t(approvalGroupKey(approval, pending))}
      className="vd-apc"
      data-ask-id={pending ? approval.id : undefined}
      data-status={approval.status}
      aria-busy={deciding || undefined}
    >
      <div className="vd-apc__head">
        {picture && !broken ? (
          <img className="vd-apc__thumb" src={picture} alt="" onError={() => setBroken(true)} />
        ) : (
          <span className="vd-apc__thumb vd-apc__thumb--mark">
            {email ? <Icon name="mail" size={20} aria-hidden="true" /> : <ConnectorMark approval={approval} />}
          </span>
        )}
        <span className="vd-apc__text">
          <b>{title}</b>
          {line && <small>{inlineWords(line, "apc")}</small>}
        </span>
      </div>
      <div className="vd-apc__acts">
        {pending && approval.canDecide && <ApproveButton approval={approval} label={goLabel(t, approval)} />}
        {pending && !approval.canDecide && (
          <span className="vd-apc__wait">
            {waits ? t("ask.waitingFor", { name: waits }) : t("approval.waitingAdmin")}
          </span>
        )}
        <Button size="sm" className="vd-apc__see" aria-haspopup="dialog" onClick={() => setOpen(true)}>
          {pending ? t("approval.seeFirst") : t("approval.seeDetails")}
        </Button>
      </div>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title={title}
        width={560}
        closeLabel={t("common.close")}
        className="vd-apc-dialog"
      >
        <DialogBody>
          <OutsideAsks>
            <ApprovalAsk approval={row} agent={agent} members={members} headless />
          </OutsideAsks>
        </DialogBody>
      </Dialog>
    </div>
  );
}
