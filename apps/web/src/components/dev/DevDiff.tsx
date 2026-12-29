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
import { Button, cx, EmptyState, Icon, Skeleton } from "@dougbot/ui";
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
import { AnswerField } from "@/components/AnswerField";
import { useOrg } from "@/components/org-context";
import { useTextLimit } from "@/hooks/useTextLimit";
import { useToast } from "@/lib/toast";

/** A file past this many lines opens folded: it is one press away and doesn't hold the rest back. */
const FOLD_OVER = 400;
/** From this many files on, they fold and open together. */
const FOLD_ALL_FROM = 8;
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
  alone,
  onTell,
  onRetry,
}: {
  mission: Mission;
  agent: string;
  folder: DevChanges | undefined;
  error: unknown;
  comments?: DevComment[];
  jump: { path: string; at: number } | null;
  /** The pull request's panel isn't beside it: what that says of the folder is said here. */
  alone: boolean;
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
  const [all, setAll] = useState<{ open: boolean } | null>(null);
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
        {/* What git said of a copy it couldn't make; of the rest, its words are the system's and not a person's. */}
        {folder.state === "failed" ? (folder.why ?? undefined) : undefined}
      </EmptyState>
    );
  }
  if (!has) {
    return (
      <EmptyState size="panel" icon="code" title={t("devArea.noChanges")}>
        {alone ? t("devArea.noChangesText", { name: agent }) : undefined}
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
      {files.length > FOLD_ALL_FROM && (
        <div className="dev-diff__bar">
          <span>{t("devArea.filesCount", { count: files.length })}</span>
          <Button size="sm" onClick={() => setAll({ open: all?.open === false })}>
            {t(all?.open === false ? "devArea.openAll" : "devArea.foldAll")}
          </Button>
        </div>
      )}
      {alone && folder.busy && (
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
          channelId={m.channelId}
          all={all}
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
  channelId,
  all,
  wanted,
  onTell,
  onChange,
}: {
  file: DevPatchFile;
  comments: DevComment[];
  agent: string;
  channelId: string;
  /** Every file folded or opened at once, by the bar over them. */
  all: { open: boolean } | null;
  /** Someone asked for this file: it opens. */
  wanted: number;
  onTell?: Tell;
  onChange?: Change;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(f.lines.length <= FOLD_OVER);
  const [writing, setWriting] = useState<number | null>(null);
  const [tuning, setTuning] = useState<{ line: number; token: DevToken } | null>(null);
  const body = useId();
  const tokens = useMemo(() => (open ? fileTokens(f) : []), [open, f]);
  const notes = useMemo(() => {
    const by = new Map<number, DevComment[]>();
    for (const c of comments) {
      if (c.path === f.path && c.line !== null) {
        const list = by.get(c.line);
        if (list) list.push(c);
        else by.set(c.line, [c]);
      }
    }
    return by;
  }, [comments, f.path]);
  useEffect(() => {
    if (wanted) setOpen(true);
  }, [wanted]);
  const long = f.lines.length > FOLD_OVER;
  useEffect(() => {
    if (all) setOpen(all.open && !long);
  }, [all, long]);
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
            <b>{f.name}</b> {f.dir && <small title={f.path}>{f.dir}</small>}
            {f.from && <small className="dev-from">{t("devArea.wasNamed", { path: f.from })}</small>}
          </span>
          {f.fate && f.fate !== "renamed" && (
            <span className="dev-file__fate">{t(`devArea.fileFate.${f.fate === "added" ? "A" : "D"}`)}</span>
          )}
          <PlusMinus added={f.added} removed={f.removed} />
        </button>
      </h3>
      {!open && long && (
        <Button size="sm" className="dev-file__more" onClick={() => setOpen(true)}>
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
                      onTap={() => setTuning({ line: i, token: k })}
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
                    channelId={channelId}
                    where={`${f.path}:${n}`}
                    onClose={() => setWriting(null)}
                    onSend={(text) => onTell(`\`${f.path}:${n}\`\n\`\`\`\n${line.text}\n\`\`\`\n${text}`)}
                  />
                )}
                {tuning?.line === i && onChange && n !== null && (
                  <Stepper
                    key={tuning.token.column}
                    from={tuning.token.text}
                    onClose={() => setTuning(null)}
                    onChange={(to) =>
                      onChange({ file: f.path, line: n, column: tuning.token.column, from: tuning.token.text, to })
                    }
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
  channelId,
  where,
  onClose,
  onSend,
}: {
  channelId: string;
  /** `file:line`, over the field. */
  where: string;
  onClose: () => void;
  onSend: (text: string) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const limit = useTextLimit(4000);
  const send = async (words: string) => {
    setSending(true);
    if (await onSend(words)) onClose();
    else setSending(false);
  };
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Esc closes it from any of its controls
    <div
      className="dev-line__under dev-comment"
      onKeyDown={(e) => {
        // The lines' own arrows aren't this field's.
        e.stopPropagation();
        if (e.key === "Escape" && !e.defaultPrevented && !e.nativeEvent.isComposing) onClose();
      }}
    >
      <code className="dev-comment__where">{where}</code>
      <AnswerField
        channelId={channelId}
        value={text}
        onChange={setText}
        limit={limit}
        disabled={false}
        sending={sending}
        placeholder={t("devArea.commentPlaceholder")}
        onSend={(words) => void send(words)}
        onCancel={onClose}
      />
    </div>
  );
}

/** A number changed by a finger, which can't hover nor drag without scrolling: its steps as buttons, under its line. */
function Stepper({
  from,
  onClose,
  onChange,
}: {
  from: string;
  onClose: () => void;
  onChange: (to: string) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [now, setNow] = useState(from);
  const [saving, setSaving] = useState(false);
  return (
    // biome-ignore lint/a11y/useSemanticElements: one number's controls, named by it
    <div className="dev-line__under dev-step" role="group" aria-label={t("devArea.drag", { value: from })}>
      <Button
        size="sm"
        iconOnly
        icon="dash"
        aria-label={t("devArea.lower")}
        disabled={saving || Number(now) === 0}
        onClick={() => setNow(draggedValue(now, -1))}
      />
      <output>{now}</output>
      <Button
        size="sm"
        iconOnly
        icon="plus"
        aria-label={t("devArea.raise")}
        disabled={saving}
        onClick={() => setNow(draggedValue(now, 1))}
      />
      <span className="dev-step__end">
        <Button size="sm" disabled={saving} onClick={onClose}>
          {t("devArea.cancel")}
        </Button>
        <Button
          size="sm"
          variant="primary"
          loading={saving}
          disabled={now === from}
          onClick={async () => {
            setSaving(true);
            await onChange(now);
            onClose();
          }}
        >
          {t("devArea.use", { value: now })}
        </Button>
      </span>
    </div>
  );
}

function Token({
  token: k,
  onChange,
  onTap,
}: {
  token: DevToken;
  onChange?: (to: string) => Promise<boolean>;
  onTap: () => void;
}) {
  if (onChange) return <Value key={k.text} from={k.text} onChange={onChange} onTap={onTap} />;
  return k.kind === "plain" ? k.text : <span className={`code-tok--${k.kind}`}>{k.text}</span>;
}

/** A number in the code that is dragged, or moved with the arrows: the file is written when it is let go. */
function Value({
  from,
  onChange,
  onTap,
}: {
  from: string;
  onChange: (to: string) => Promise<boolean>;
  /** A finger on it: the page scrolls under a drag, so its steps open under the line. */
  onTap: () => void;
}) {
  const { t } = useTranslation();
  const [now, setNow] = useState(from);
  const drag = useRef<{ x: number; start: string } | null>(null);
  const saving = useRef(false);
  const finger = useRef(false);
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
      aria-valuemin={0}
      aria-valuenow={Number(now)}
      aria-valuetext={now}
      title={t("devArea.drag", { value: from })}
      onPointerDown={(e) => {
        finger.current = e.pointerType === "touch";
        if (finger.current || e.button !== 0 || saving.current) return;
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
      onClick={() => finger.current && onTap()}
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
