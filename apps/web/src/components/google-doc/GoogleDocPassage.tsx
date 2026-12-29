import { type GoogleDocPassages, useApi } from "@dougbot/client";
import { errorCode, errorText } from "@dougbot/client/lib/errors";
import { Alert, Button, Select, Textarea } from "@dougbot/ui";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { DocNote } from "./DocNote";
import { type Passage, passageMatches } from "./passage-match";

type Result = Omit<GoogleDocPassages, "tabs"> & { matches: Passage[] };
type Stage =
  | { kind: "paste" | "asking" | "reading" | "missing" }
  | { kind: "error"; message: string }
  | { kind: "matched"; result: Result };

/** Already allowed, the clipboard answers well before this; past it, the browser is asking the person. */
export const ASKING_MS = 300;

/** Only this explicit click reaches the clipboard. Neither the clipboard nor the live reading
 * goes into a mutation, query key, URL, log or persistent store. */
export function usePassage(documentId: string | null, channelId: string) {
  const { org } = useOrg();
  const { approvals } = useApi();
  const { t } = useTranslation();
  const [stage, setStage] = useState<Stage | null>(null);
  const ticket = useRef(0);
  const close = () => {
    ticket.current++;
    setStage(null);
  };
  const locate = async (text: string, attempt: number) => {
    if (attempt !== ticket.current || !documentId) return;
    setStage({ kind: "reading" });
    const fetchPassages = approvals.googleDocPassages;
    if (!fetchPassages) {
      setStage({ kind: "error", message: errorText(t, new Error()) });
      return;
    }
    try {
      const live = await fetchPassages(org.id, documentId, channelId);
      if (attempt !== ticket.current) return;
      const matches = passageMatches(live, text);
      const { connectionId, revisionId, agents } = live;
      if (matches.length) {
        setStage({ kind: "matched", result: { connectionId, revisionId, agents, matches } });
      } else {
        setStage({ kind: "missing" });
      }
    } catch (e) {
      if (attempt === ticket.current) {
        const message =
          errorCode(e) === "google_doc.no_editor" ? t("approval.googleDoc.passage.noEditor") : errorText(t, e);
        setStage({ kind: "error", message });
      }
    }
  };
  const open = async () => {
    const attempt = ++ticket.current;
    setStage({ kind: "reading" });
    // `readText()` stays pending until the browser's question is answered: say so, with the paste field at hand.
    const asking = setTimeout(() => {
      if (attempt === ticket.current) setStage({ kind: "asking" });
    }, ASKING_MS);
    let text = "";
    try {
      text = await navigator.clipboard.readText();
    } catch {
      text = "";
    }
    clearTimeout(asking);
    if (attempt !== ticket.current) return;
    if (!text.trim()) setStage({ kind: "paste" });
    else await locate(text, attempt);
  };
  return {
    open,
    close,
    visible: !!stage,
    drawer: stage && documentId && (
      <PassageDrawer
        key={documentId}
        stage={stage}
        close={close}
        paste={(text) => void locate(text, ++ticket.current)}
        documentId={documentId}
        channelId={channelId}
      />
    ),
  };
}

function PassageDrawer({
  stage,
  close,
  paste,
  documentId,
  channelId,
}: {
  stage: Stage;
  close: () => void;
  paste: (text: string) => void;
  documentId: string;
  channelId: string;
}) {
  const { t } = useTranslation();
  const box = useRef<HTMLTextAreaElement>(null);
  const title = t("approval.googleDoc.passage.title");
  return (
    <aside className="gdoc-changes" aria-label={title}>
      <header className="gdoc-changes__head">
        <h3 className="gdoc-changes__title">{title}</h3>
        <Button size="sm" iconOnly icon="close" variant="ghost" aria-label={t("common.close")} onClick={close} />
      </header>
      <div className="gdoc-changes__list gdoc-passage">
        {stage.kind === "reading" && <p role="status">{t("approval.googleDoc.reading")}</p>}
        {stage.kind === "asking" && <p role="status">{t("approval.googleDoc.passage.asking")}</p>}
        {stage.kind === "error" && <Alert tone="danger">{stage.message}</Alert>}
        {stage.kind === "missing" && <p role="status">{t("approval.googleDoc.passage.missing")}</p>}
        {(stage.kind === "paste" || stage.kind === "asking" || stage.kind === "missing" || stage.kind === "error") && (
          <>
            <Textarea
              rows={4}
              ref={box}
              autoComplete="off"
              spellCheck={false}
              aria-label={t("approval.googleDoc.passage.paste")}
              placeholder={t("approval.googleDoc.passage.paste")}
            />
            <Button
              size="sm"
              onClick={() => {
                const el = box.current;
                if (el?.value.trim()) {
                  const text = el.value;
                  el.value = "";
                  paste(text);
                }
              }}
            >
              {t("approval.googleDoc.passage.find")}
            </Button>
          </>
        )}
        {stage.kind === "matched" && (
          <Choose result={stage.result} documentId={documentId} channelId={channelId} close={close} />
        )}
      </div>
    </aside>
  );
}

function Choose({
  result,
  documentId,
  channelId,
  close,
}: {
  result: Result;
  documentId: string;
  channelId: string;
  close: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const { approvals } = useApi();
  const { agents, matches, connectionId, revisionId } = result;
  const [agentId, setAgentId] = useState(agents[0]?.id ?? "");
  const [pick, setPick] = useState(matches.length === 1 ? 0 : -1);
  const chosen = matches[pick];
  const [limit, setLimit] = useState(30);
  return (
    <>
      {matches.length > 1 && <p>{t("approval.googleDoc.passage.choose")}</p>}
      {matches.slice(0, limit).map((m, i) => {
        const context = (
          <span key={`${m.tabId}:${m.start}`}>
            {m.title && <strong>{m.title} · </strong>}
            {m.lead}
            <mark className="gdoc-mark" data-mark="pending">
              {m.excerpt}
            </mark>
            {m.tail}
          </span>
        );
        return matches.length === 1 ? (
          <p key={m.start}>{context}</p>
        ) : (
          <label key={`${m.tabId}:${m.start}`} className="gdoc-passage__match">
            <input type="radio" name="doc-passage" checked={pick === i} onChange={() => setPick(i)} />
            {context}
          </label>
        );
      })}
      {matches.length > limit && (
        <Button size="sm" onClick={() => setLimit(limit + 30)}>
          {t("approval.googleDoc.passage.more")}
        </Button>
      )}
      {chosen &&
        (chosen.excerpt.length > 10000 ? (
          <p role="alert">{t("common.overLimit", { length: chosen.excerpt.length, max: 10000 })}</p>
        ) : (
          <>
            {agents.length > 1 ? (
              <Select
                aria-label={t("approval.googleDoc.passage.agent")}
                value={agentId}
                onValueChange={setAgentId}
                options={agents.map((a) => ({ value: a.id, label: a.name }))}
              />
            ) : (
              <strong>{agents[0]?.name}</strong>
            )}
            <DocNote
              cancel={close}
              send={async (note) => {
                if (!approvals.askGoogleDocPassage) throw new Error();
                const { start, end, tabId } = chosen;
                await approvals.askGoogleDocPassage(org.id, documentId, channelId, {
                  connectionId,
                  agentId,
                  revisionId,
                  start,
                  end,
                  tabId,
                  note,
                });
                close();
              }}
            />
          </>
        ))}
    </>
  );
}
