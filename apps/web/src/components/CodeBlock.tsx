import { type CodeToken, codeHighlighter, codeLabel, formatJson, isJsonLang } from "@dougbot/client/lib/code";
import { Button, Dialog, DialogBody } from "@dougbot/ui";
import { type CSSProperties, memo, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useGrowFrom } from "@/lib/grow";

/**
 * Fenced code in a message or document: the language on top, copy
 * (the icon turns into "Copiado" for a moment) and full screen. Full screen grows out of the card itself
 * into a dialog with line numbers and an optional wrap; Esc closes. Colors from the shared highlighter
 * (`@dougbot/client/lib/code`, the phone app uses the same one). `preview`: the block drawn (a diagram), shown
 * in place of the code until "Código" is pressed; full screen shows whichever is on. `action`: a button of the
 * block's own on top ("Ver diagrama"). JSON reads formatted (`formatJson`), its long lines wrapped under their own
 * indent, the text as written one press away ("Original"); copy takes what shows.
 */
export const CodeBlock = memo(function CodeBlock({
  lang,
  text,
  preview,
  action,
}: {
  lang: string;
  text: string;
  preview?: ReactNode;
  action?: ReactNode;
}) {
  const { t } = useTranslation();
  const formatted = useMemo(() => (isJsonLang(lang) ? formatJson(text) : null), [lang, text]);
  const [raw, setRaw] = useState(false);
  const pretty = formatted !== null && !raw;
  const shown = pretty ? formatted : text;
  const pages = useMemo(() => codePages(shown, lang), [shown, lang]);
  const label = codeLabel(lang) || t("common.code");
  const [open, setOpen] = useState(false);
  const [dialogMounted, setDialogMounted] = useState(false);
  if (open && !dialogMounted) setDialogMounted(true);
  const [wrap, setWrap] = useState(false);
  const [code, setCode] = useState(false);
  const drawing = code ? null : preview;
  const card = useRef<HTMLDivElement>(null);
  const remember = useGrowFrom(open, card, ".code-viewer");
  const expand = () => {
    remember();
    setOpen(true);
  };

  return (
    <div className="code-card" ref={card}>
      <div className="code-card__top ac-actline">
        <span className="code-card__lang">{label}</span>
        <span className="ac-acts">
          {action}
          {preview && (
            <Button variant="ghost" size="sm" aria-pressed={code} onClick={() => setCode((c) => !c)}>
              {t("common.code")}
            </Button>
          )}
          {formatted !== null && formatted !== text.trim() && (
            <Button variant="ghost" size="sm" aria-pressed={raw} onClick={() => setRaw((r) => !r)}>
              {t("common.raw")}
            </Button>
          )}
          <CopyCode text={shown} />
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            icon="expand"
            aria-label={t("common.fullScreen")}
            title={t("common.fullScreen")}
            onClick={expand}
          />
        </span>
      </div>
      {drawing ? (
        <div className="code-card__preview">{drawing}</div>
      ) : (
        <pre className="code-card__code" data-wrap={pretty || undefined}>
          <code>
            <CodePages pages={pages} hang={pretty} />
          </code>
        </pre>
      )}
      {dialogMounted && (
        <Dialog
          open={open}
          onOpenChange={setOpen}
          title={label}
          closeLabel={t("common.close")}
          width={920}
          className="code-viewer"
          actions={
            <>
              {!drawing && (
                <Button variant="ghost" size="sm" aria-pressed={wrap} onClick={() => setWrap((w) => !w)}>
                  {t("common.wrapLines")}
                </Button>
              )}
              <CopyCode text={shown} />
            </>
          }
        >
          <DialogBody className="code-viewer__body">
            {drawing ? (
              <div className="code-viewer__preview">{drawing}</div>
            ) : (
              <pre className="code-viewer__code" data-wrap={wrap}>
                <code>
                  <CodePages pages={pages} numbered />
                </code>
              </pre>
            )}
          </DialogBody>
        </Dialog>
      )}
    </div>
  );
});

// Enough for the first screen. Further down, keep the text (find, select and
// copy all still work), and lay out the coloured spans only as their lines approach.
const FIRST_LINES = 40;
const PAGE_LINES = 128;

function codePages(text: string, lang: string) {
  const pages: { text: string; start: number; count: number }[] = [];
  let from = 0;
  let start = 0;
  let count = 0;
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) {
    if (++count < (start ? PAGE_LINES : FIRST_LINES)) continue;
    pages.push({ text: text.slice(from, at), start, count });
    from = at + 1;
    start += count;
    count = 0;
  }
  pages.push({ text: text.slice(from), start, count: count + 1 });

  // One tokenizer per block shared with full screen. Even a direct jump to a later page has to
  // account for a comment opened earlier. Never tokenize the unseen tail on mount.
  const highlight = codeHighlighter(lang);
  const tokens: CodeToken[][][] = [];
  const lines = (index: number) => {
    while (tokens.length <= index) tokens.push((pages[tokens.length]?.text ?? "").split("\n").map(highlight));
    return tokens[index] ?? [];
  };
  return { pages, lines };
}

interface CodePagesProps {
  pages: ReturnType<typeof codePages>;
  numbered?: boolean;
  hang?: boolean;
}

function CodePages({ pages, numbered, hang }: CodePagesProps) {
  const [visible, setVisible] = useState<Set<number>>(() => new Set());
  const tail = useRef<HTMLSpanElement>(null);
  const length = pages.pages.length;
  useEffect(() => {
    const el = tail.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const pending = new Set<number>();
    const show = () => {
      // Replacing a text node while dragging or using Find would drop the selection.
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && selection.containsNode(el, true)) {
        document.addEventListener("selectionchange", show, { once: true });
        return;
      }
      const indices = [...pending];
      pending.clear();
      setVisible((previous) => {
        if (indices.every((i) => previous.has(i))) return previous;
        return new Set([...previous, ...indices]);
      });
    };
    const observer = new IntersectionObserver(
      (entries) => {
        for (const { target, isIntersecting } of entries) {
          if (!isIntersecting) continue;
          observer.unobserve(target);
          pending.add(Number((target as HTMLElement).dataset.page));
        }
        if (pending.size) show();
      },
      { root: el.closest(".code-card__code, .code-viewer__body"), rootMargin: "180px 0px" },
    );
    for (let i = 1; i < length; i++) {
      const child = el.children[i];
      if (child) observer.observe(child);
    }
    return () => {
      observer.disconnect();
      document.removeEventListener("selectionchange", show);
    };
  }, [length]);

  if (length === 1) return <CodeLines lines={pages.lines(0)} numbered={numbered} hang={hang} />;
  return (
    <span ref={tail} className="code-pages">
      {pages.pages.map((page, i) => (
        <span
          key={page.start}
          className="code-page"
          data-page={i}
          style={{
            containIntrinsicBlockSize: `auto ${page.count}lh`,
            counterReset: numbered ? `code-line ${page.start}` : undefined,
          }}
        >
          {i === 0 || visible.has(i) || typeof IntersectionObserver === "undefined" ? (
            <CodeLines lines={pages.lines(i)} numbered={numbered} hang={hang} more={i < length - 1} />
          ) : (
            page.text + (i < length - 1 ? "\n" : "")
          )}
        </span>
      ))}
    </span>
  );
}

/** `hang`: a wrapped line goes on under its own indent (`--hang`, its leading spaces), not at the block's edge. */
function CodeLines({
  lines,
  numbered = false,
  hang = false,
  more = false,
}: {
  lines: CodeToken[][];
  more?: boolean;
  numbered?: boolean;
  hang?: boolean;
}) {
  return lines.map((line, i) => (
    <span
      // biome-ignore lint/suspicious/noArrayIndexKey: the lines of one block, in order
      key={i}
      className={numbered ? "code-line code-line--numbered" : "code-line"}
      style={hang ? ({ "--hang": `${line[0]?.text.match(/^ */)?.[0].length ?? 0}ch` } as CSSProperties) : undefined}
    >
      {line.map((tok, j) =>
        tok.kind === "plain" ? (
          tok.text
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: the tokens of one line, in order
          <span key={j} className={`code-tok code-tok--${tok.kind}`}>
            {tok.text}
          </span>
        ),
      )}
      {more || i < lines.length - 1 ? "\n" : null}
    </span>
  ));
}

/** Copy, then "Copied" with a check for a moment. A Markdown table's card (`TableCard`) copies its cells with it. */
export function CopyCode({ text }: { text: string | (() => string) }) {
  const { t } = useTranslation();
  const [done, setDone] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = () => {
    const value = typeof text === "function" ? text() : text;
    navigator.clipboard.writeText(value).then(
      () => {
        setDone(true);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setDone(false), 1400);
      },
      () => {},
    );
  };
  return (
    <Button
      variant="ghost"
      size="sm"
      icon={done ? "check" : "copy"}
      className="code-card__copy"
      data-done={done}
      aria-label={done ? t("common.copied") : t("common.copy")}
      title={t("common.copy")}
      onClick={copy}
    >
      <span className="code-card__copied" aria-hidden="true">
        {t("common.copied")}
      </span>
    </Button>
  );
}
