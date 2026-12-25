import type { Approval, GoogleDocAction, GoogleDocSegment, GoogleDocView } from "@dougbot/client";
import {
  useApi,
  useApprovals,
  useGoogleDocRequests,
  useGoogleDocsAvailable,
  useGoogleDocUndoPreview,
  useGoogleDocView,
  useMembers,
  useOrgApprovalRules,
  useRemoveOrgApprovalRule,
  useUndoGoogleDoc,
} from "@dougbot/client";
import { fileRuleOf } from "@dougbot/client/lib/approval-kind";
import { errorText } from "@dougbot/client/lib/errors";
import { type GoogleFileKind, googleFileLinkOf } from "@dougbot/client/lib/google-docs-links";
import { Alert, Button, cx, Icon, type IconName, Select } from "@dougbot/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ApprovalAsk } from "@/components/ApprovalAsk";
import { ApprovalChanges, ChangeRows, DocPicture } from "@/components/ApprovalChanges";
import { ErrorState } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { SidePanel } from "@/components/SidePanel";
import { useDirectory } from "@/hooks/useDirectory";
import { useDockPanels } from "@/hooks/useDockPanels";
import { useEscClose } from "@/hooks/useEscClose";
import { useAncestorFlag } from "@/lib/dom-flag";
import { useToast } from "@/lib/toast";
import "@/components/threads/threads.css";
import "./google-doc.css";
import { changeParagraph } from "./change-location";
import { GoogleDocChanges } from "./GoogleDocChanges";
import { usePassage } from "./GoogleDocPassage";
import { GoogleEditor, GoogleEditorTools, useGoogleEditor } from "./GoogleEditor";
import { type DocTab, type GoogleFileTarget, panelKeyOf, readingOf } from "./google-doc-panel";
import { carryKeys, type KeyedParagraphs } from "./paragraph-keys";
import { useEditorHere } from "./useEditorHere";
import { useHeldPlace } from "./useHeldPlace";

const ICONS: Record<GoogleFileKind, IconName> = { document: "file", spreadsheets: "table", presentation: "slides" };

/** The states whose words send the person to a color, which only our reading has. */
const EDITOR_STATE: Partial<Record<GoogleDocView["state"], string>> = {
  pending: "approval.googleDoc.editor.pending",
  applied: "approval.googleDoc.editor.applied",
  changed_since: "approval.googleDoc.editor.applied",
  undone: "approval.googleDoc.state.undone",
  stale: "approval.googleDoc.state.stale",
  not_written: "approval.googleDoc.state.not_written",
};

/** The news among them: said, then gone. The others wait for the person. */
const PASSING: ReadonlySet<GoogleDocView["state"]> = new Set(["applied", "changed_since", "undone"]);
/** How long the news stays (its fade, `gdoc-seal-out`, ends with it). */
export const SEAL_MS = 8000;

/**
 * A Google file beside the conversation (docs/adr/doug-0233-google-docs-edits.md), opened from an edit's card or from a
 * link in a message. In a browser on a computer it is Google's own editor (`GoogleEditor`), where the person writes
 * while the agent does: it stays loaded whatever is asked, approved or undone here. "Alterações" opens beside it, never
 * in its place: what was asked on the document in this conversation, action by action (`GoogleDocChanges`). Where that
 * editor isn't offered or won't open there is our reading of a document, by the server through the workspace's Google
 * account and asked again every few seconds, with the excerpts an edit will change in yellow and what it wrote in
 * green. "Desfazer" (who could approve the edit, while what it wrote stands)
 * shows what goes back first, as a card does, and only then writes. "Expandir" takes the whole conversation's place,
 * by the styles alone (`gdoc-panel--expanded`): the editor never leaves its place in the page, so it never loads again.
 */
export function GoogleDocPanel(props: FileProps) {
  const [expanded, setExpanded] = useState(false);
  const panelRef = useRef<HTMLElement>(null);
  const docked = useDockPanels();
  useAncestorFlag(panelRef, ".shell__main--chat", "data-gdoc-docked", docked);
  useAncestorFlag(panelRef, ".shell__main--chat", "data-gdoc-expanded", expanded);
  useAncestorFlag(panelRef, ".shell__main--chat", "data-gdoc-open", true);
  const { t } = useTranslation();
  const tt = t as unknown as (key: string, options?: Record<string, unknown>) => string;
  return (
    <SidePanel
      dock
      panelRef={panelRef}
      resize="editor"
      className={cx("gdoc-panel", expanded && "gdoc-panel--expanded")}
      label={tt("approval.googleDoc.label", { title: props.target.title ?? "" })}
      onClose={props.onClose}
    >
      <GoogleDocFile {...props} pending={[]} expanded={expanded} setExpanded={setExpanded} />
    </SidePanel>
  );
}

/** What a file says of itself to its tab: its name, kind, and resolved address. */
interface FileStatus {
  title: string;
  kind: GoogleFileKind;
  url: string | null;
}

export interface ActiveGoogleFile {
  key: string;
  url: string;
  kind: GoogleFileKind;
  title: string;
}

/**
 * Several Google files beside the conversation, one tab each: every file stays loaded (Google's editor never loads
 * again on going back to it) and only the chosen one shows. A tab whose file has a request waiting says so, and the
 * request is approved from the file itself. One file is the panel as it always was, with no tabs.
 */
export function GoogleDocTabs({
  files,
  active,
  channelId,
  visible,
  onShowChat,
  onActivate,
  onCloseTab,
  onClose,
  onActiveFile,
}: {
  files: DocTab[];
  active: string;
  channelId: string;
  visible: boolean;
  onShowChat: () => void;
  onActivate: (key: string) => void;
  onCloseTab: (key: string) => void;
  onClose: () => void;
  onActiveFile?: (file: ActiveGoogleFile | null) => void;
}) {
  const { t } = useTranslation();
  const tt = t as unknown as (key: string, options?: Record<string, unknown>) => string;
  const [expanded, setExpanded] = useState(false);
  const { org } = useOrg();
  const approvals = useApprovals(org.id).data;
  const pendingByFile = new Map<string, Approval[]>();
  for (const approval of approvals ?? []) {
    const target = approval.preview?.target;
    if (approval.channelId !== channelId || approval.status !== "pending" || !target) continue;
    if (target.kind !== "google_doc" && target.kind !== "google_slides") continue;
    const key = panelKeyOf({ url: target.url ?? null, approvalId: approval.id });
    const waiting = pendingByFile.get(key) ?? [];
    waiting.push(approval);
    pendingByFile.set(key, waiting);
  }
  const id = useId();
  const panelRef = useRef<HTMLElement>(null);
  const docked = useDockPanels();
  useAncestorFlag(panelRef, ".shell__main--chat", "data-gdoc-docked", docked && visible);
  useAncestorFlag(panelRef, ".shell__main--chat", "data-gdoc-expanded", expanded && visible);
  useAncestorFlag(panelRef, ".shell__main--chat", "data-gdoc-open", visible);
  const withTabs = files.length > 1;
  const [toolsSlot, setToolsSlot] = useState<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<Record<string, FileStatus>>({});
  const shown = files.find((f) => f.key === active) ?? files[0];
  const shownStatus = shown ? status[shown.key] : undefined;
  const shownKind =
    shownStatus?.kind ?? (shown?.target.url ? googleFileLinkOf(shown.target.url)?.kind : undefined) ?? "document";
  const shownUrl = shownStatus?.url ?? shown?.target.url ?? null;
  const title = shownStatus?.title || shown?.target.title || "";
  const reportActive = useRef(onActiveFile);
  reportActive.current = onActiveFile;
  useEffect(() => {
    if (!visible || !shown || !shownUrl) {
      reportActive.current?.(null);
      return;
    }
    reportActive.current?.({
      key: shown.key,
      url: shownUrl,
      kind: shownKind,
      title: title || tt(`approval.googleDoc.kind.${shownKind}`),
    });
  }, [visible, shown, shownUrl, shownKind, title, tt]);
  const strip = useRef<HTMLDivElement>(null);
  const move = (e: { key: string; preventDefault: () => void }, i: number) => {
    const next = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : null;
    if (next === null) return;
    e.preventDefault();
    const to = files[(next + files.length) % files.length];
    if (!to) return;
    onActivate(to.key);
    strip.current?.querySelector<HTMLElement>(`[data-tab="${CSS.escape(to.key)}"]`)?.focus();
  };
  const tabList = withTabs ? (
    <div ref={strip} className="gdoc-tabs" role="tablist" aria-label={tt("approval.googleDoc.tabs.label")}>
      {files.map((f, i) => {
        const st = status[f.key];
        const kind = st?.kind ?? (f.target.url ? googleFileLinkOf(f.target.url)?.kind : undefined) ?? "document";
        const name = st?.title || f.target.title || tt(`approval.googleDoc.kind.${kind}`);
        const on = f.key === shown?.key;
        const pending = Boolean(pendingByFile.get(f.key)?.length);
        return (
          <div key={f.key} className="gdoc-tab" data-active={on || undefined}>
            <button
              type="button"
              role="tab"
              id={`${id}-tab-${i}`}
              aria-controls={`${id}-file-${i}`}
              data-tab={f.key}
              className="gdoc-tab__pick"
              aria-selected={on}
              tabIndex={on ? 0 : -1}
              title={name}
              onClick={() => onActivate(f.key)}
              onKeyDown={(e) => move(e, i)}
            >
              <span className="gdoc-tab__icon" data-kind={kind} aria-hidden="true">
                <Icon name={ICONS[kind]} size={14} />
              </span>
              <span className="gdoc-tab__name">{name}</span>
              {pending && (
                <span className="gdoc-tab__dot" role="img" aria-label={tt("approval.googleDoc.tabs.pending")} />
              )}
            </button>
            <button
              type="button"
              className="gdoc-tab__close"
              aria-label={tt("approval.googleDoc.tabs.close", { title: name })}
              onClick={() => onCloseTab(f.key)}
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        );
      })}
    </div>
  ) : null;
  return (
    <SidePanel
      dock
      panelRef={panelRef}
      resize="editor"
      visible={visible}
      className={cx("gdoc-panel", expanded && "gdoc-panel--expanded")}
      label={tt("approval.googleDoc.label", { title })}
      onClose={onClose}
    >
      {withTabs &&
        (docked ? (
          <div className="gdoc-bar">
            {tabList}
            <div ref={setToolsSlot} className="gdoc-bar__tools" />
          </div>
        ) : (
          <div className="gdoc-chrome">
            <div className="gdoc-back gdoc-back--bar">
              <Button size="sm" variant="ghost" onClick={onShowChat}>
                {tt("approval.googleDoc.tabs.backToChat")}
              </Button>
              <div ref={setToolsSlot} className="gdoc-bar__tools" />
            </div>
            {tabList}
          </div>
        ))}
      {files.map((f, i) => (
        <GoogleDocFile
          key={f.key}
          target={f.target}
          channelId={channelId}
          startOnUndo={f.undo}
          at={f.at}
          active={visible && f.key === shown?.key}
          tabId={withTabs ? `${id}-tab-${i}` : undefined}
          panelId={withTabs ? `${id}-file-${i}` : undefined}
          withTabs={withTabs}
          toolsSlot={withTabs ? toolsSlot : undefined}
          onShowChat={onShowChat}
          pending={pendingByFile.get(f.key) ?? []}
          expanded={expanded}
          setExpanded={setExpanded}
          onClose={files.length > 1 ? () => onCloseTab(f.key) : onClose}
          onStatus={(next) =>
            setStatus((all) => {
              const was = all[f.key];
              if (was && was.title === next.title && was.kind === next.kind && was.url === next.url) return all;
              return { ...all, [f.key]: next };
            })
          }
        />
      ))}
    </SidePanel>
  );
}

interface FileProps {
  target: GoogleFileTarget;
  /** The conversation it stands beside. */
  channelId: string;
  /** A presentation has no check of a whole edit: it starts on "Alterações", where each change goes back. */
  startOnUndo?: boolean;
  /** When it was asked for: asked again on the same file, only what it starts on changes. */
  at?: number;
  onClose: () => void;
}

function GoogleDocFile({
  target,
  channelId,
  startOnUndo = false,
  at = 0,
  onClose,
  active = true,
  tabId,
  panelId,
  withTabs = false,
  toolsSlot,
  onShowChat,
  pending,
  expanded,
  setExpanded,
  onStatus,
}: FileProps & {
  /** The file in sight; the others stay loaded, hidden, and Esc is the shown one's. */
  active?: boolean;
  tabId?: string;
  panelId?: string;
  withTabs?: boolean;
  toolsSlot?: HTMLDivElement | null;
  onShowChat?: () => void;
  pending: Approval[];
  expanded: boolean;
  setExpanded: (on: boolean) => void;
  onStatus?: (status: FileStatus) => void;
}) {
  const { t, i18n } = useTranslation();
  const tt = t as unknown as (key: string, options?: Record<string, unknown>) => string;
  const { org } = useOrg();
  const docked = useDockPanels();
  const editorHere = useEditorHere();
  const linked = target.url ? googleFileLinkOf(target.url) : null;
  // By an edit's approval our server always has the account that made it; by a link, one the person may read with.
  const isDocument = linked?.kind === "document";
  const available = useGoogleDocsAvailable(org.id, !target.approvalId && isDocument).data === true;
  const isSlides = linked?.kind === "presentation";
  const reads = !isSlides && (Boolean(target.approvalId) || (isDocument && available));
  const [chosen, setChosen] = useState<"editor" | "reading" | null>(null);
  const mode = !reads ? "editor" : (chosen ?? (editorHere ? "editor" : "reading"));
  const view = useGoogleDocView(
    org.id,
    reads ? readingOf(target, linked, channelId) : null,
    active && mode === "reading",
  );
  const doc = view.data;
  const url = target.url ?? doc?.url ?? null;
  const file = linked ?? (doc ? googleFileLinkOf(doc.url) : null);
  const kind = file?.kind ?? "document";
  // The edit whose undo is being checked: the panel may follow another edit meanwhile, the check stays on this one.
  const undoing = startOnUndo && !isSlides ? (target.approvalId ?? null) : null;
  const [confirming, setConfirming] = useState(undoing);
  const [lastLocated, setLastLocated] = useState<string>();
  const [located, setLocated] = useState<{ action: GoogleDocAction } | null>(null);
  const [listing, setListing] = useState(startOnUndo && isSlides);
  const [reviewing, setReviewing] = useState(false);
  const [asked, setAsked] = useState(at);
  if (asked !== at) {
    setAsked(at);
    setConfirming(undoing);
    if (startOnUndo && isSlides) setListing(true);
  }
  const passage = usePassage(kind === "document" && file ? file.documentId : null, channelId);
  const listable = (kind === "document" || kind === "presentation") && file ? { id: file.documentId, kind } : null;
  const reviewOpen = reviewing && pending.length > 0;
  const listed = !passage.visible && !reviewOpen && listing ? listable : null;
  useEscClose(
    !active
      ? undefined
      : passage.visible
        ? passage.close
        : confirming
          ? () => setConfirming(null)
          : reviewOpen
            ? () => setReviewing(false)
            : listed
              ? () => setListing(false)
              : expanded
                ? () => setExpanded(false)
                : onClose,
  );
  // Once shown, the editor stays in the page, hidden or not: taken out, it would load again and lose its place.
  const [editorUsed, setEditorUsed] = useState(false);
  const editorShown = mode === "editor" && !confirming;
  if (editorShown && file && !editorUsed) setEditorUsed(true);
  const editor = useGoogleEditor(
    url && file ? { url, documentId: file.documentId, named: file.account, asked: at } : null,
  );
  const title = doc?.title || target.title || tt(`approval.googleDoc.kind.${kind}`);
  const readAt = doc
    ? new Date(doc.readAt).toLocaleTimeString(i18n.language, { hour: "2-digit", minute: "2-digit", second: "2-digit" })
    : null;
  // A presentation has no reading of ours: what is new in it is what its list says of the last request.
  const slides = useGoogleDocRequests(org.id, linked?.documentId ?? "", channelId, "presentation", active && isSlides);
  const last = slides.data?.requests[0]?.actions.at(-1);
  const state = isSlides
    ? last?.state === "waiting"
      ? "pending"
      : last?.state === "done"
        ? "applied"
        : undefined
    : doc?.state;
  const words = state && EDITOR_STATE[state];
  const news = editorShown && words ? `${isSlides ? last?.approvalId : doc?.approvalId}:${state}` : null;
  const passing = Boolean(news && state && PASSING.has(state));
  const [told, setTold] = useState<string | null>(null);
  useEffect(() => {
    if (!news || !passing) return;
    const timer = setTimeout(() => setTold(news), SEAL_MS);
    return () => clearTimeout(timer);
  }, [news, passing]);
  const seal = news && news !== told ? words : undefined;
  const report = useRef(onStatus);
  report.current = onStatus;
  useEffect(() => {
    report.current?.({ title, kind, url });
  }, [title, kind, url]);

  const showTitle = !editorShown;
  const toolbar = (
    <>
      {kind === "document" && file && (
        <Button
          size="sm"
          variant={passage.visible ? "default" : "ghost"}
          icon="edit"
          className="gdoc-head__changes"
          aria-label={tt("approval.googleDoc.passage.title")}
          aria-expanded={passage.visible}
          onClick={() => {
            setListing(false);
            if (passage.visible) passage.close();
            else void passage.open();
          }}
        >
          <span className="gdoc-head__words">{tt("approval.googleDoc.passage.title")}</span>
        </Button>
      )}
      {listable && (
        <Button
          size="sm"
          variant={listed ? "default" : "ghost"}
          icon="list"
          className="gdoc-head__changes"
          aria-label={tt("approval.googleDoc.changes.title")}
          aria-expanded={listed !== null}
          onClick={() => {
            passage.close();
            setReviewing(false);
            setListing(!listing);
          }}
        >
          <span className="gdoc-head__words">{tt("approval.googleDoc.changes.title")}</span>
        </Button>
      )}
      {url && editor && editorShown && (
        <GoogleEditorTools editor={editor} url={url} onText={reads ? () => setChosen("reading") : undefined} />
      )}
      {/* Our reading stands in for an editor that didn't open: the way back to it. */}
      {mode === "reading" && !confirming && (editorHere || editorUsed) && (
        <Button
          size="sm"
          variant="ghost"
          icon="chevronLeft"
          className="gdoc-head__changes"
          aria-label={tt("approval.googleDoc.editor.backToEditor")}
          onClick={() => setChosen("editor")}
        >
          <span className="gdoc-head__words">{tt("approval.googleDoc.editor.backToEditor")}</span>
        </Button>
      )}
      <Button
        size="sm"
        variant="ghost"
        iconOnly
        className="gdoc-head__expand"
        icon={expanded ? "shrink" : "expand"}
        aria-label={tt(expanded ? "approval.googleDoc.shrink" : "approval.googleDoc.expand")}
        aria-pressed={expanded}
        onClick={() => setExpanded(!expanded)}
      />
      <Button size="sm" variant="ghost" iconOnly icon="close" aria-label={t("common.close")} onClick={onClose} />
    </>
  );

  return (
    <div
      className="gdoc-file"
      hidden={!active}
      id={panelId}
      role="tabpanel"
      aria-labelledby={tabId}
      aria-label={tabId ? undefined : title}
    >
      {withTabs ? (
        active && toolsSlot ? (
          createPortal(toolbar, toolsSlot)
        ) : null
      ) : !docked && onShowChat && !showTitle ? (
        <header className="gdoc-head gdoc-head--slim">
          <Button size="sm" variant="ghost" className="gdoc-head__back" onClick={onShowChat}>
            {tt("approval.googleDoc.tabs.backToChat")}
          </Button>
          {toolbar}
        </header>
      ) : (
        <>
          {!docked && onShowChat && (
            <div className="gdoc-back">
              <Button size="sm" variant="ghost" onClick={onShowChat}>
                {tt("approval.googleDoc.tabs.backToChat")}
              </Button>
            </div>
          )}
          <header className={cx("gdoc-head", !showTitle && "gdoc-head--slim")}>
            {showTitle ? (
              <>
                <span className="gdoc-panel__icon" data-kind={kind} aria-hidden="true">
                  <Icon name={ICONS[kind]} size={16} />
                </span>
                <h2 className="thread-title gdoc-head__title" title={title}>
                  {title}
                </h2>
              </>
            ) : (
              <span className="gdoc-head__spacer" aria-hidden="true" />
            )}
            {toolbar}
          </header>
        </>
      )}

      <div className="gdoc-stage">
        <div className="gdoc-stage__doc">
          {editor && editorUsed && <GoogleEditor editor={editor} title={title} hidden={!editorShown} />}
          {confirming ? (
            <div className="thread-panel__page gdoc-panel__body">
              <UndoCheck
                approvalId={confirming}
                onCancel={() => setConfirming(null)}
                onDone={() => setConfirming(null)}
              />
            </div>
          ) : mode === "reading" && doc ? (
            <DocumentText doc={doc} readAt={readAt} located={located} />
          ) : mode === "reading" || !file ? (
            <div className="thread-panel__page gdoc-panel__body">
              {view.isError ? (
                <ErrorState error={view.error} onRetry={() => void view.refetch()} />
              ) : (
                <p className="gdoc-panel__note" role="status">
                  {tt("approval.googleDoc.reading")}
                </p>
              )}
            </div>
          ) : null}
        </div>
        {/* Beside the editor, or over it where there is no room: the frame keeps its place either way. */}
        {passage.drawer}
        {reviewOpen && <PendingFileEdits approvals={pending} onClose={() => setReviewing(false)} />}
        {listed && (
          <GoogleDocChanges
            documentId={listed.id}
            kind={listed.kind}
            initialOpen={lastLocated}
            onLocate={
              listed.kind === "presentation" || reads
                ? (action) => {
                    if (action.change.slide?.pageId) {
                      editor?.goToSlide(action.change.slide.pageId);
                    } else {
                      setLocated({ action });
                      setChosen("reading");
                    }
                    setLastLocated(action.id);
                    setListing(false);
                  }
                : undefined
            }
            channelId={channelId}
            onClose={() => setListing(false)}
          />
        )}
      </div>

      {url && !confirming && (
        <footer className="gdoc-foot ac-tailrow">
          <a className="gdoc-panel__google" href={url} target="_blank" rel="noreferrer">
            {tt(`approval.googleDoc.openIn.${kind}`)}
            <Icon name="external" size={14} />
          </a>
          {seal && (
            <div
              key={news}
              className="gdoc-panel__state ac-actline gdoc-seal"
              data-state={state}
              data-passing={passing || undefined}
            >
              <p role="status">{tt(seal)}</p>
              {/* The card is in the conversation, which the expanded panel covers. */}
              {expanded && state === "pending" ? (
                <button type="button" className="gdoc-panel__to" onClick={() => setExpanded(false)}>
                  {tt("approval.googleDoc.editor.seeCard")}
                </button>
              ) : (
                !listed && (
                  <button
                    type="button"
                    className="gdoc-panel__to"
                    onClick={() => {
                      passage.close();
                      setListing(true);
                    }}
                  >
                    {tt("approval.googleDoc.editor.seeChanges")}
                  </button>
                )
              )}
            </div>
          )}
          {file && <FileRules key={file.documentId} channelId={channelId} file={{ id: file.documentId, kind }} />}
          {doc?.canUndo && doc.approvalId && (
            <Button
              size="sm"
              variant="ghost"
              icon="undo"
              className="ac-tail"
              onClick={() => setConfirming(doc.approvalId)}
            >
              {tt("approval.googleDoc.undo")}
            </Button>
          )}
        </footer>
      )}
      {pending.length > 0 && !confirming && !reviewOpen && (
        <div className="gdoc-ask">
          <p className="gdoc-ask__words">{tt("approval.googleDoc.tabs.pending")}</p>
          <Button
            size="sm"
            onClick={() => {
              passage.close();
              setReviewing(true);
            }}
          >
            {tt("approval.googleDoc.tabs.see")}
          </Button>
        </div>
      )}
    </div>
  );
}

function PendingFileEdits({ approvals, onClose }: { approvals: Approval[]; onClose: () => void }) {
  const { t } = useTranslation();
  const tt = t as unknown as (key: string) => string;
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const members = new Map((useMembers(org.id).data ?? []).map((member) => [member.userId, member]));
  return (
    <aside className="gdoc-changes" aria-label={tt("approval.googleDoc.tabs.see")}>
      <header className="gdoc-changes__head">
        <h3 className="gdoc-changes__title">{tt("approval.googleDoc.tabs.see")}</h3>
        <Button size="sm" variant="ghost" iconOnly icon="close" aria-label={t("common.close")} onClick={onClose} />
      </header>
      <div className="gdoc-changes__list">
        {approvals.map((approval) => (
          <ApprovalAsk
            key={approval.id}
            approval={approval}
            agent={dir.anyAgent(approval.agentId)}
            members={members}
            hideGoogleFile
          />
        ))}
      </div>
    </aside>
  );
}

/**
 * "Aprovar sempre neste documento" (or "nesta apresentação"), said where the file is: each agent that changes it without
 * asking, and the way to have it ask again. Only for who may turn it off: the server names the file to nobody else.
 */
function FileRules({ file, channelId }: { file: { id: string; kind: GoogleFileKind }; channelId: string }) {
  const { t } = useTranslation();
  const tt = t as unknown as (key: string, options?: Record<string, unknown>) => string;
  const { org } = useOrg();
  const toast = useToast();
  const rules = useOrgApprovalRules(org.id).data ?? [];
  const remove = useRemoveOrgApprovalRule(org.id);
  const words = file.kind === "document" ? "approval.googleDoc.rule" : "approval.deckAlways";
  const api = useApi();
  const qc = useQueryClient();
  const [connectionId, setConnectionId] = useState<string>();
  const baseKey = ["google-file-rule", org.id, channelId, file.kind, file.id];
  const key = connectionId ? [...baseKey, connectionId] : baseKey;
  const editRule = api.approvals.googleFileEditRule;
  const baseRule = useQuery({
    queryKey: baseKey,
    enabled: Boolean(editRule),
    queryFn: () => editRule?.(org.id, file.id, channelId, file.kind) ?? Promise.reject(new Error()),
  });
  const selectedRule = useQuery({
    queryKey: [...baseKey, connectionId],
    enabled: Boolean(editRule && connectionId),
    queryFn: () =>
      editRule?.(org.id, file.id, channelId, file.kind, undefined, connectionId) ?? Promise.reject(new Error()),
  });
  const rule = connectionId ? selectedRule : baseRule;
  const accounts = baseRule.data?.accounts ?? [];
  const update = useMutation({
    mutationFn: (enabled: boolean) =>
      editRule?.(org.id, file.id, channelId, file.kind, enabled, connectionId) ?? Promise.reject(new Error()),
    onSuccess: (state) => qc.setQueryData(key, state),
    onError: (error) => toast.show(errorText(t, error)),
  });
  return (
    <>
      {(accounts.length > 1 || rule.data?.canChange) && (
        <div className="gdoc-rule">
          <Icon name="shield" size={14} />
          {accounts.length > 1 && (
            <Select
              aria-label={tt("approval.deckAlways.fileRuleAccount")}
              placeholder={tt("approval.deckAlways.fileRuleAccount")}
              value={connectionId}
              size="sm"
              disabled={update.isPending}
              onValueChange={setConnectionId}
              options={accounts.map(({ id, label }) => ({ value: id, label }))}
            />
          )}
          {rule.data?.canChange ? (
            <button
              type="button"
              className="gdoc-panel__to"
              disabled={update.isPending}
              aria-pressed={rule.data.enabled}
              title={tt("approval.deckAlways.fileRuleHint")}
              onClick={() => update.mutate(!rule.data?.enabled)}
            >
              {tt(rule.data.enabled ? "approval.deckAlways.fileRuleOff" : "approval.deckAlways.fileRuleOn")}
            </button>
          ) : (
            <span className="gdoc-rule__wait">{tt("approval.deckAlways.fileRuleOn")}</span>
          )}
        </div>
      )}
      {rules
        .filter((rule) => {
          const kept = fileRuleOf(rule.action);
          return kept?.kind === file.kind && kept.id === file.id;
        })
        .map((rule) => (
          <p key={rule.id} className="gdoc-rule">
            <Icon name="shield" size={14} />
            <span>
              {tt(fileRuleOf(rule.action)?.images ? "approval.deckAlways.imageOn" : `${words}.on`, {
                name: rule.agentName,
              })}
            </span>
            <button
              type="button"
              className="gdoc-panel__to"
              disabled={remove.isPending}
              onClick={() =>
                remove.mutate(rule.id, {
                  onSuccess: () => toast.show(tt(`${words}.done`, { name: rule.agentName })),
                })
              }
            >
              {tt("approval.googleDoc.rule.off")}
            </button>
          </p>
        ))}
    </>
  );
}

/** What the marks are of: a new edit, or the same one once it went through. Someone writing elsewhere changes nothing. */
const phaseOf = (doc: GoogleDocView) =>
  doc.marks === 0 ? null : `${doc.approvalId}:${doc.state === "pending" ? "pending" : "done"}`;

/** The document, its marked excerpts in view when it opens and when an edit asked or done brings new ones. */
function DocumentText({
  doc,
  readAt,
  located,
}: {
  doc: GoogleDocView;
  readAt: string | null;
  located: { action: GoogleDocAction } | null;
}) {
  const { t } = useTranslation();
  const tt = t as unknown as (key: string, options?: Record<string, unknown>) => string;
  const scroller = useRef<HTMLDivElement>(null);
  const page = useRef<HTMLDivElement>(null);
  const kept = useRef<{ of: GoogleDocView; keyed: KeyedParagraphs } | null>(null);
  if (kept.current?.of !== doc) {
    kept.current = { of: doc, keyed: carryKeys(kept.current?.keyed ?? null, doc.paragraphs) };
  }
  const { keys } = kept.current.keyed;
  const selected = located ? changeParagraph(doc.paragraphs, located.action) : -1;
  const selectedKey = keys[selected];
  useEffect(() => {
    if (!located || !selectedKey) return;
    page.current?.querySelector("[data-location]")?.scrollIntoView({ block: "center" });
  }, [located, selectedKey]);
  const { handsOn } = useHeldPlace(scroller, doc);
  const toMark = () => {
    const first = page.current?.querySelector<HTMLElement>("[data-mark]");
    const box = scroller.current;
    if (!first || !box) return;
    const at = first.getBoundingClientRect();
    const view = box.getBoundingClientRect();
    if (at.top < view.top || at.bottom > view.bottom) first.scrollIntoView({ block: "center", behavior: "smooth" });
  };
  const phase = phaseOf(doc);
  const shownPhase = useRef<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when what is marked is another edit's, or got done.
  useEffect(() => {
    if (!phase || phase === shownPhase.current) return;
    shownPhase.current = phase;
    // Someone reading elsewhere in it isn't pulled away: "Ver o trecho" takes them.
    if (!located && !handsOn()) toMark();
  }, [phase]);
  const blocks: ReactNode[] = [];
  let list: ReactNode[] = [];
  const flush = (key: string) => {
    if (list.length > 0) blocks.push(<ul key={`l${key}`}>{list}</ul>);
    list = [];
  };
  for (const [n, p] of doc.paragraphs.entries()) {
    const key = keys[n] as string;
    let m = 0;
    const words = p.segments.map((s) => (
      <Segment key={`${key}s${m++}`} segment={s} removedLabel={tt("approval.googleDoc.removed")} />
    ));
    const empty = p.segments.every((s) => s.text === "");
    if (p.bullet) {
      list.push(
        <li key={key} data-k={key} data-location={key === selectedKey || undefined}>
          {words}
        </li>,
      );
      continue;
    }
    flush(key);
    const level = p.heading?.match(/^HEADING_(\d)$/)?.[1];
    if (p.heading === "TITLE")
      blocks.push(
        <h1 key={key} data-k={key} data-location={key === selectedKey || undefined} className="gdoc-page__title">
          {words}
        </h1>,
      );
    else if (p.heading === "SUBTITLE")
      blocks.push(
        <p key={key} data-k={key} data-location={key === selectedKey || undefined} className="gdoc-page__subtitle">
          {words}
        </p>,
      );
    else if (level === "1")
      blocks.push(
        <h2 key={key} data-k={key} data-location={key === selectedKey || undefined}>
          {words}
        </h2>,
      );
    else if (level === "2")
      blocks.push(
        <h3 key={key} data-k={key} data-location={key === selectedKey || undefined}>
          {words}
        </h3>,
      );
    else if (level)
      blocks.push(
        <h4 key={key} data-k={key} data-location={key === selectedKey || undefined}>
          {words}
        </h4>,
      );
    else
      blocks.push(
        <p key={key} data-k={key} data-location={key === selectedKey || undefined}>
          {empty ? <br /> : words}
        </p>,
      );
  }
  flush("end");
  return (
    <>
      {/* Over the scroll, always in sight: what the colors are, and the way to the excerpt. */}
      <div className="gdoc-panel__top">
        {located && selected < 0 && (
          <div role="status">
            <ChangeRows change={located.action.change} approvalId={located.action.approvalId} t={tt} />
          </div>
        )}
        {readAt && (
          <p className="gdoc-panel__live">
            <span className="gdoc-panel__dot" aria-hidden="true" />
            {tt("approval.googleDoc.live", { time: readAt })}
            {doc.account && <span>· {tt("approval.googleDoc.account", { account: doc.account })}</span>}
          </p>
        )}
        <div className="gdoc-panel__state ac-actline" data-state={doc.state}>
          <p role="status">{tt(`approval.googleDoc.state.${doc.state}`)}</p>
          {doc.marks > 0 && (
            <button type="button" className="gdoc-panel__to" onClick={toMark}>
              {tt("approval.googleDoc.toExcerpt")}
            </button>
          )}
        </div>
      </div>
      <div className="thread-panel__page gdoc-panel__body" ref={scroller}>
        <div className="gdoc-page" ref={page}>
          {doc.paragraphs.length === 0 ? <p className="gdoc-panel__note">{tt("approval.googleDoc.empty")}</p> : blocks}
          {doc.truncated && <p className="gdoc-panel__note">{tt("approval.googleDoc.truncated")}</p>}
        </div>
      </div>
    </>
  );
}

function Segment({ segment, removedLabel }: { segment: GoogleDocSegment; removedLabel: string }) {
  if (segment.image && segment.mark !== "removed") {
    return (
      <mark className="gdoc-mark gdoc-mark--picture" data-mark={segment.mark} title={segment.by}>
        <DocPicture
          image={segment.image}
          approvalId={segment.image.approvalId}
          mark={segment.mark === "pending" ? "pending" : "changed"}
        />
      </mark>
    );
  }
  let inner: ReactNode = segment.text;
  if (segment.bold) inner = <strong>{inner}</strong>;
  if (segment.italic) inner = <em>{inner}</em>;
  if (segment.mark === "removed") {
    return (
      <del className="gdoc-mark" data-mark="removed" title={removedLabel}>
        {inner}
      </del>
    );
  }
  if (segment.mark) {
    return (
      <mark className="gdoc-mark" data-mark={segment.mark} title={segment.by}>
        {segment.text === "" ? "\u200b" : inner}
      </mark>
    );
  }
  return <>{inner}</>;
}

/** "Desfazer": what goes back, as the card showed the edit, then the write. */
function UndoCheck({ approvalId, onCancel, onDone }: { approvalId: string; onCancel: () => void; onDone: () => void }) {
  const { t } = useTranslation();
  const tt = t as unknown as (key: string) => string;
  const { org } = useOrg();
  const toast = useToast();
  const preview = useGoogleDocUndoPreview(org.id, approvalId, true);
  const undo = useUndoGoogleDoc(org.id, approvalId);
  return (
    <section className="gdoc-undo" aria-label={tt("approval.googleDoc.confirm.title")}>
      <h3 className="gdoc-undo__title">{tt("approval.googleDoc.confirm.title")}</h3>
      <p className="gdoc-undo__lead">{tt("approval.googleDoc.confirm.lead")}</p>
      {preview.isPending ? (
        <p className="gdoc-panel__note" role="status">
          {tt("approval.googleDoc.confirm.loading")}
        </p>
      ) : preview.isError ? (
        <Alert tone="danger">{errorText(t, preview.error)}</Alert>
      ) : preview.data ? (
        <div className="rq gdoc-undo__changes">
          <ApprovalChanges preview={preview.data} approvalId={approvalId} />
        </div>
      ) : null}
      {undo.isError && <Alert tone="danger">{errorText(t, undo.error)}</Alert>}
      <div className="gdoc-undo__acts">
        <Button size="sm" variant="ghost" onClick={onCancel} disabled={undo.isPending}>
          {tt("approval.googleDoc.confirm.cancel")}
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={!preview.data || undo.isPending}
          loading={undo.isPending}
          onClick={() =>
            undo.mutate(undefined, {
              onSuccess: () => {
                toast.show(tt("approval.googleDoc.confirm.done"));
                onDone();
              },
            })
          }
        >
          {tt("approval.googleDoc.confirm.go")}
        </Button>
      </div>
    </section>
  );
}
