import type { GoogleDocAction, GoogleDocRequest, GoogleListedKind } from "@dougbot/client";
import { useApi, useGoogleDocRequests, useWithdrawGoogleDocActions } from "@dougbot/client";
import { errorCode, errorText } from "@dougbot/client/lib/errors";
import { changeLine } from "@dougbot/client/lib/google-doc-words";
import { Alert, Button, Icon } from "@dougbot/ui";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { ChangeRows } from "@/components/ApprovalChanges";
import { ErrorState } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { cachedDateTimeFormat } from "@/lib/intl";
import { useToast } from "@/lib/toast";
import { DocNote } from "./DocNote";

type Words = (key: string, options?: Record<string, unknown>) => string;

/** The day too, when it wasn't today. */
function whenOf(iso: string, locale: string): string {
  const at = new Date(iso);
  const today = at.toDateString() === new Date().toDateString();
  return (
    today
      ? cachedDateTimeFormat(locale, "hm-2d", { hour: "2-digit", minute: "2-digit" })
      : cachedDateTimeFormat(locale, "d2-mshort-hm2d", {
          day: "2-digit",
          month: "short",
          hour: "2-digit",
          minute: "2-digit",
        })
  ).format(at);
}

/**
 * "Alterações": what was asked on the document in this conversation and what the agents did, action by action
 * (docs/adr/doug-0233-google-docs-edits.md, decision 13), beside Google's editor and never in its place. An action
 * opens on its text before and after, with "Retirar", which puts back only that one.
 */
export function GoogleDocChanges({
  documentId,
  channelId,
  kind,
  onClose,
  onLocate,
  initialOpen,
}: {
  documentId: string;
  channelId: string;
  kind: GoogleListedKind;
  onClose: () => void;
  initialOpen?: string;
  onLocate?: (action: GoogleDocAction) => void;
}) {
  const { t } = useTranslation();
  const tt = t as unknown as Words;
  const { org } = useOrg();
  const list = useGoogleDocRequests(org.id, documentId, channelId, kind);
  const [open, setOpen] = useState<string | null>(initialOpen ?? null);
  const requests = list.data?.requests ?? [];
  return (
    <aside className="gdoc-changes" aria-label={tt("approval.googleDoc.changes.title")}>
      <header className="gdoc-changes__head">
        <h3 className="gdoc-changes__title">{tt("approval.googleDoc.changes.title")}</h3>
        <Button
          size="sm"
          variant="ghost"
          iconOnly
          icon="close"
          aria-label={tt("approval.googleDoc.changes.close")}
          onClick={onClose}
        />
      </header>
      <div className="gdoc-changes__list">
        {list.data?.unread && (
          <p className="gdoc-changes__note" role="status">
            {tt("approval.googleDoc.changes.unread")}
          </p>
        )}
        {list.isPending ? (
          <p className="gdoc-changes__note" role="status">
            {tt("approval.googleDoc.changes.loading")}
          </p>
        ) : list.isError && !list.data ? (
          <ErrorState error={list.error} onRetry={() => void list.refetch()} />
        ) : requests.length === 0 ? (
          <p className="gdoc-changes__note">
            {tt(kind === "presentation" ? "approval.googleDoc.slides.empty" : "approval.googleDoc.changes.empty")}
          </p>
        ) : (
          requests.map((request) => (
            <Request
              key={request.id}
              request={request}
              documentId={documentId}
              channelId={channelId}
              kind={kind}
              unread={list.data?.unread === true}
              open={open}
              onOpen={setOpen}
              onLocate={onLocate}
            />
          ))
        )}
      </div>
    </aside>
  );
}

function Request({
  request,
  documentId,
  channelId,
  kind,
  unread,
  open,
  onOpen,
  onLocate,
}: {
  request: GoogleDocRequest;
  documentId: string;
  channelId: string;
  kind: GoogleListedKind;
  unread: boolean;
  open: string | null;
  onOpen: (id: string | null) => void;
  onLocate?: (action: GoogleDocAction) => void;
}) {
  const { t, i18n } = useTranslation();
  const tt = t as unknown as Words;
  const asked = request.asked?.text ?? request.why ?? tt("approval.googleDoc.changes.noWords");
  return (
    <section className="gdoc-request" aria-label={asked}>
      <p className="gdoc-request__asked" title={asked}>
        {asked}
      </p>
      <div className="gdoc-request__by">
        {request.agent && (
          // At rest: the list tells what was done, not what the agent is doing now.
          <span className="gdoc-request__face" aria-hidden="true">
            <AgentAvatar agentId={request.agent.id} name={request.agent.name} size="sm" state="idle" />
          </span>
        )}
        <p className="gdoc-request__who">
          {request.agent && (
            <>
              <b>{request.agent.name}</b>
              {" · "}
            </>
          )}
          <time dateTime={request.at}>{whenOf(request.at, i18n.language)}</time>
        </p>
      </div>
      <ul className="gdoc-request__actions">
        {request.actions.map((action) => (
          <Action
            key={action.id}
            action={action}
            // The others of the same edit: what it touches is among them.
            siblings={request.actions.filter((a) => a.editId !== null && a.editId === action.editId)}
            documentId={documentId}
            channelId={channelId}
            kind={kind}
            unread={unread}
            open={open === action.id}
            onFollow={(id) => {
              onOpen(id);
              requestAnimationFrame(() =>
                document.getElementById(`doc-action-${id}`)?.scrollIntoView({ block: "nearest" }),
              );
            }}
            onLocate={onLocate}
            onToggle={() => onOpen(open === action.id ? null : action.id)}
          />
        ))}
      </ul>
    </section>
  );
}

function Action({
  action,
  siblings,
  documentId,
  channelId,
  kind,
  unread,
  open,
  onFollow,
  onToggle,
  onLocate,
}: {
  action: GoogleDocAction;
  siblings: GoogleDocAction[];
  documentId: string;
  channelId: string;
  kind: GoogleListedKind;
  /** The document couldn't be read now: nothing goes back, whoever asks. */
  unread: boolean;
  open: boolean;
  onFollow: (id: string) => void;
  onToggle: () => void;
  onLocate?: (action: GoogleDocAction) => void;
}) {
  const { t } = useTranslation();
  const tt = t as unknown as Words;
  const { org } = useOrg();
  const toast = useToast();
  const body = useId();
  const api = useApi();
  const [redo, setRedo] = useState(false);
  const withdraw = useWithdrawGoogleDocActions(org.id, documentId, channelId, kind);
  const { state, change } = action;
  const asks = state === "waiting" || state === "not_applied";
  const slide = change.slide;
  const hasSlide = slide?.pageId && (slide.what !== "slide_added" || (!asks && state !== "withdrawn"));
  const along = siblings.filter((a) => action.together.includes(a.index));
  const count = along.length + 1;
  const go = () => {
    if (!action.editId) return;
    withdraw.mutate(
      { editId: action.editId, actions: [action.index, ...action.together] },
      {
        onError: (error) => {
          if (action.canRedo && errorCode(error) === "connector.excerpt_changed") setRedo(true);
        },
        onSuccess: () =>
          toast.show(
            count > 1
              ? tt("approval.googleDoc.changes.withdrawnAll", { n: count })
              : tt("approval.googleDoc.changes.withdrawn"),
          ),
      },
    );
  };
  return (
    <li id={`doc-action-${action.id}`} className="gdoc-action" data-state={state} data-open={open || undefined}>
      <button type="button" className="gdoc-action__line" aria-expanded={open} aria-controls={body} onClick={onToggle}>
        <span className="gdoc-action__dot" aria-hidden="true" />
        <span className="gdoc-action__words">
          <span className="gdoc-action__what">{changeLine(change, asks, tt)}</span>
          {state !== "done" && (
            <span className="gdoc-action__state">{tt(`approval.googleDoc.changes.state.${state}`)}</span>
          )}
        </span>
        <Icon name="chevronDown" size={14} />
      </button>
      {open && (
        <div className="gdoc-action__body" id={body}>
          <div className="rq-change rq-diff">
            <ChangeRows change={change} approvalId={action.approvalId} t={tt} />
          </div>
          {state !== "done" && state !== "redone" && (
            <p className="gdoc-action__why">{tt(`approval.googleDoc.changes.why.${state}`)}</p>
          )}
          {state === "done" && !action.canWithdraw && !unread && (
            <p className="gdoc-action__why">
              {tt(action.noWayBack ? "approval.googleDoc.slides.noWayBack" : "approval.googleDoc.changes.notYours")}
            </p>
          )}
          {action.canWithdraw && along.length > 0 && (
            <div className="gdoc-action__why" role="note">
              <p>{tt("approval.googleDoc.changes.together")}</p>
              <ul>
                {along.map((a) => (
                  <li key={a.id}>{changeLine(a.change, false, tt)}</li>
                ))}
              </ul>
            </div>
          )}
          {onLocate && (kind === "document" || hasSlide) && (
            <Button size="sm" onClick={() => onLocate(action)}>
              {tt("approval.googleDoc.toExcerpt")}
            </Button>
          )}
          {withdraw.isError && <Alert tone="danger">{errorText(t, withdraw.error)}</Alert>}
          {action.redoneBy && (
            <Button size="sm" onClick={() => onFollow(action.redoneBy as string)}>
              {tt("approval.googleDoc.changes.follow")}
            </Button>
          )}
          {redo && action.canRedo && action.editId ? (
            <DocNote
              cancel={() => setRedo(false)}
              send={async (note) => {
                if (!api.approvals.redoGoogleDocAction || !action.editId) throw new Error();
                await api.approvals.redoGoogleDocAction(org.id, documentId, channelId, {
                  editId: action.editId,
                  actionIndex: action.index,
                  note,
                  kind,
                });
                setRedo(false);
              }}
            />
          ) : (
            (action.canWithdraw || action.canRedo) && (
              <div className="gdoc-action__acts">
                {action.canRedo && (
                  <Button size="sm" icon="edit" onClick={() => setRedo(true)}>
                    {tt("approval.googleDoc.changes.redo")}
                  </Button>
                )}
                {action.canWithdraw && (
                  <Button size="sm" icon="undo" loading={withdraw.isPending} disabled={withdraw.isPending} onClick={go}>
                    {count > 1
                      ? tt("approval.googleDoc.changes.withdrawAll", { n: count })
                      : tt("approval.googleDoc.changes.withdraw")}
                  </Button>
                )}
              </div>
            )
          )}
        </div>
      )}
    </li>
  );
}
