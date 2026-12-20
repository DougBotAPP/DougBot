import { type DevChanges, type DevComment, type Mission, useDevActions, useDevDiff } from "@dougbot/client";
import {
  changesStamp,
  type DevPatchFile,
  type DevToken,
  draggedValue,
  fileTokens,
  patchFiles,
} from "@dougbot/client/dev";
import { errorText } from "@dougbot/client/lib/errors";
import { Button, cx, EmptyState, Icon, Skeleton, Textarea } from "@dougbot/ui";
import {
  type KeyboardEvent,
  memo,
  type PointerEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";

/** A file past this many lines opens folded: it is one press away and doesn't hold the rest back. */
const FOLD_OVER = 400;
/** How far a drag goes for one notch, in pixels. */
const NOTCH = 8;
const NO_COMMENTS: DevComment[] = [];

type Tell = (body: string) => Promise<boolean>;
type Change = (at: { file: string; line: number; column: number; from: string; to: string }) => Promise<boolean>;

/**
 * Everything the branch changes, file after file (docs/adr/doug-0217-dev-area.md): a line's number opens a comment
 * that goes to the agent, GitHub's comments stand under their line, and a number the branch wrote is dragged to
 * another while the agent isn't writing.
 */
export function DevDiff({
  mission: m,
  agent,
  folder,
  error,
  comments = NO_COMMENTS,
  jump,
  onTell,
  onRetry,
}: {
  mission: Mission;
  agent: string;
  folder: DevChanges | undefined;
  error: unknown;
  comments?: DevComment[];
  jump: { path: string; at: number } | null;
  onTell: Tell;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const stamp = changesStamp(folder);
  const has = Boolean(folder?.changes?.files.length);
  const diff = useDevDiff(org.id, m.id, stamp, has);
  const { edit } = useDevActions(org.id, m.id);
  const { mutateAsync } = edit;
  const files = useMemo(() => patchFiles(diff.data?.patch ?? ""), [diff.data?.patch]);
  const list = useRef<HTMLDivElement>(null);
  const change = useCallback<Change>(
    async (at) => {
      try {
        await mutateAsync(at);
        toast.show(t("devArea.saved", { from: at.from, to: at.to }));
        return true;
      } catch (e) {
        toast.show(errorText(t, e), "error");
        return false;
      }
    },
    [mutateAsync, t, toast],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: the files arriving after the press still take it there
  useEffect(() => {
    if (!jump) return;
    const at = [...(list.current?.children ?? [])].find((el) => (el as HTMLElement).dataset.path === jump.path);
    at?.scrollIntoView({ block: "start" });
  }, [jump, files.length]);

  if (!folder) {
    if (!error) return <Ghosts />;
    return (
      <EmptyState
        size="panel"
        icon="alert"
        title={errorText(t, error)}
        actions={<Button onClick={onRetry}>{t("devArea.retry")}</Button>}
      />
    );
  }
  if (folder.state !== "ready" && !folder.changes) {
    return (
      <EmptyState
        size="panel"
        icon={folder.state === "offline" || folder.state === "no_computer" ? "computer" : "code"}
        title={t(`devArea.folder.${folder.state}`, { computer: m.machine?.name ?? "" })}
        actions={folder.state === "unreadable" && <Button onClick={onRetry}>{t("devArea.retry")}</Button>}
      >
        {folder.why ?? undefined}
      </EmptyState>
    );
  }
  if (!has) {
    return (
      <EmptyState size="panel" icon="code" title={t("devArea.noChanges")}>
        {t("devArea.noChangesText", { name: agent })}
      </EmptyState>
    );
  }
  if (diff.isPending) return <Ghosts />;
  if (diff.isError && !diff.data) {
    return (
      <EmptyState
        size="panel"
        icon="alert"
        title={errorText(t, diff.error)}
        actions={<Button onClick={() => void diff.refetch()}>{t("devArea.retry")}</Button>}
      />
    );
  }
  const drags = m.canAct && folder.state === "ready" && !folder.busy;
  return (
    <div className="dev-diff" ref={list}>
      {folder.busy && (
        <p className="dev-diff__note">
          <Icon name="edit" size={14} />
          {t("devArea.writing", { name: agent })}
        </p>
      )}
      {files.map((f) => (
        <FileDiff
          key={f.path}
          file={f}
          comments={comments}
          agent={agent}
          wanted={jump?.path === f.path ? jump.at : 0}
          onTell={m.canAct ? onTell : undefined}
          onChange={drags ? change : undefined}
        />
      ))}
      {(diff.data?.truncated || folder.changes?.more) && (
        <p className="dev-diff__note">
          <Icon name="info" size={14} />
          {t("devArea.truncated")}
        </p>
      )}
    </div>
  );
}

const FileDiff = memo(function FileDiff({
  file: f,
  comments,
  agent,
  wanted,
  onTell,
  onChange,
}: {
  file: DevPatchFile;
  comments: DevComment[];
  agent: string;
  /** Someone asked for this file: it opens. */
  wanted: number;
  onTell?: Tell;
  onChange?: Change;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(f.lines.length <= FOLD_OVER);
  const [writing, setWriting] = useState<number | null>(null);
  const body = useId();
  const tokens = useMemo(() => (open ? fileTokens(f) : []), [open, f]);
  const notes = useMemo(() => {
    const by = new Map<number, DevComment[]>();
    for (const c of comments) {
      if (c.path === f.path && c.line !== null) by.set(c.line, [...(by.get(c.line) ?? []), c]);
    }
    return by;
  }, [comments, f.path]);
  useEffect(() => {
    if (wanted) setOpen(true);
  }, [wanted]);
  // One stop for Tab in a file; the arrows go from line to line.
  const walk = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const at = e.target as HTMLElement;
    if (!at.matches(".dev-line__n")) return;
    const all = [...e.currentTarget.querySelectorAll<HTMLElement>("button.dev-line__n")];
    const next = all[all.indexOf(at) + (e.key === "ArrowDown" ? 1 : -1)];
    if (!next) return;
    e.preventDefault();
    next.focus();
  };
  const firstLine = f.lines.findIndex((l) => l.kind !== "hunk" && l.new !== null);
  return (
    <section className="dev-file" data-path={f.path}>
      <h3 className="dev-file__head">
        <button type="button" aria-expanded={open} aria-controls={body} onClick={() => setOpen((o) => !o)}>
          <Icon name="chevronRight" size={14} />
          <span className="dev-file__name">
            <b>{f.name}</b> {f.dir && <small>{f.dir}</small>}
          </span>
          <PlusMinus added={f.added} removed={f.removed} />
        </button>
      </h3>
      {!open && f.lines.length > FOLD_OVER && (
        <Button size="sm" variant="ghost" className="dev-file__more" onClick={() => setOpen(true)}>
          {t("devArea.showLines", { count: f.lines.length })}
        </Button>
      )}
      {open && (
        // biome-ignore lint/a11y/noStaticElementInteractions: the arrows move between the lines' own buttons
        <div id={body} className="dev-lines" onKeyDown={walk}>
          {f.lines.length === 0 && (
            <p className="dev-diff__note">{t(f.binary ? "devArea.binary" : "devArea.noText")}</p>
          )}
          {f.lines.map((line, i) => {
            // Git's "@@ -8,4 +8,4 @@" is for git: what a person reads is that lines were left out, and where they are.
            if (line.kind === "hunk") {
              const where = line.text.replace(/^@@.*?@@ ?/, "");
              if (i === 0 && !where) return null;
              return (
                <div key={`hunk:${line.text}`} className="dev-line dev-line--hunk">
                  <code className="dev-line__code">{where || "⋯"}</code>
                </div>
              );
            }
            const n = line.new;
            const key = `${line.kind}:${line.old}:${line.new}:${i}`;
            return (
              <div key={key} className={cx("dev-line", `dev-line--${line.kind}`)}>
                {onTell && n !== null ? (
                  <button
                    type="button"
                    className="dev-line__n"
                    tabIndex={i === firstLine ? 0 : -1}
                    aria-label={t("devArea.comment", { line: n })}
                    onClick={() => setWriting(writing === i ? null : i)}
                  >
                    {n}
                  </button>
                ) : (
                  <span className="dev-line__n">{n ?? line.old}</span>
                )}
                <span className="dev-line__sign" aria-hidden="true">
                  {line.kind === "add" ? "+" : line.kind === "del" ? "−" : ""}
                </span>
                <code className="dev-line__code">
                  {(tokens[i] ?? []).map((k) => (
                    <Token
                      key={k.column}
                      token={k}
                      onChange={
                        onChange && k.value && n !== null
                          ? (to) => onChange({ file: f.path, line: n, column: k.column, from: k.text, to })
                          : undefined
                      }
                    />
                  ))}
                </code>
                {n !== null && notes.has(n) && (
                  <div className="dev-line__under">
                    {notes.get(n)?.map((c) => (
                      <GitHubNote key={c.id} comment={c} agent={agent} onTell={onTell} />
                    ))}
                  </div>
                )}
                {writing === i && onTell && n !== null && (
                  <CommentBox
                    line={n}
                    agent={agent}
                    onClose={() => setWriting(null)}
                    onSend={(text) => onTell(`\`${f.path}:${n}\`\n\`\`\`\n${line.text}\n\`\`\`\n${text}`)}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
});

export function PlusMinus({ added, removed }: { added: number | null; removed: number | null }) {
  if (!added && !removed) return null;
  return (
    <span className="dev-pm">
      {Boolean(added) && <ins>+{added}</ins>}
      {Boolean(removed) && <del>−{removed}</del>}
    </span>
  );
}

function GitHubNote({ comment: c, agent, onTell }: { comment: DevComment; agent: string; onTell?: Tell }) {
  const { t } = useTranslation();
  return (
    <div className="dev-note">
      <a href={c.url} target="_blank" rel="noreferrer">
        {c.login}
      </a>
      <p>{c.body}</p>
      {onTell && (
        <Button
          size="sm"
          onClick={() =>
            void onTell(t("devArea.toAgentAsk", { who: c.login, where: `\`${c.path}:${c.line}\``, text: c.body }))
          }
        >
          {t("devArea.toAgent", { name: agent })}
        </Button>
      )}
    </div>
  );
}

function CommentBox({
  line,
  agent,
  onClose,
  onSend,
}: {
  line: number;
  agent: string;
  onClose: () => void;
  onSend: (text: string) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const send = async () => {
    if (!text.trim() || sending) return;
    setSending(true);
    if (await onSend(text.trim())) onClose();
    else setSending(false);
  };
  return (
    <form
      className="dev-line__under dev-comment"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <Textarea
        autoFocus
        rows={2}
        value={text}
        aria-label={t("devArea.comment", { line })}
        placeholder={t("devArea.commentPlaceholder")}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            onClose();
          }
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void send();
          }
        }}
      />
      <div className="dev-comment__foot">
        <Button size="sm" variant="ghost" onClick={onClose}>
          {t("devArea.cancel")}
        </Button>
        <Button size="sm" type="submit" loading={sending} disabled={!text.trim()}>
          {t("devArea.send", { name: agent })}
        </Button>
      </div>
    </form>
  );
}

function Token({ token: k, onChange }: { token: DevToken; onChange?: (to: string) => Promise<boolean> }) {
  if (onChange) return <Value key={k.text} from={k.text} onChange={onChange} />;
  return k.kind === "plain" ? k.text : <span className={`code-tok--${k.kind}`}>{k.text}</span>;
}

/** A number in the code that is dragged, or moved with the arrows: the file is written when it is let go. */
function Value({ from, onChange }: { from: string; onChange: (to: string) => Promise<boolean> }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(from);
  const drag = useRef<{ x: number; start: string } | null>(null);
  const saving = useRef(false);
  const save = async (to: string) => {
    if (to === from || saving.current) return;
    saving.current = true;
    if (!(await onChange(to))) setNow(from);
    saving.current = false;
  };
  const end = (e: PointerEvent) => {
    if (!drag.current) return;
    drag.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    void save(now);
  };
  return (
    <span
      role="slider"
      tabIndex={0}
      className={cx("dev-value", now !== from && "is-new")}
      aria-label={t("devArea.drag", { value: from })}
      aria-valuenow={Number(now)}
      title={t("devArea.drag", { value: from })}
      onPointerDown={(e) => {
        if (e.button !== 0 || saving.current) return;
        e.preventDefault();
        e.currentTarget.focus();
        e.currentTarget.setPointerCapture?.(e.pointerId);
        drag.current = { x: e.clientX, start: now };
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (d) setNow(draggedValue(d.start, Math.round((e.clientX - d.x) / NOTCH)));
      }}
      onPointerUp={end}
      onPointerCancel={() => {
        drag.current = null;
        setNow(from);
      }}
      onBlur={() => !drag.current && void save(now)}
      onKeyDown={(e) => {
        const step = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 10, PageDown: -10 }[e.key];
        if (step) {
          e.preventDefault();
          setNow(draggedValue(now, step));
        } else if (e.key === "Enter") void save(now);
        else if (e.key === "Escape") {
          e.stopPropagation();
          setNow(from);
        }
      }}
    >
      {now}
    </span>
  );
}

const Ghosts = () => (
  <div className="dev-wait" aria-hidden="true">
    {[45, 70, 60, 80, 50].map((w) => (
      <Skeleton key={w} width={`${w}%`} height={14} />
    ))}
  </div>
);
