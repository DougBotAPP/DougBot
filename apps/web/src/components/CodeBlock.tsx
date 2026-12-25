import {
  type CodeLexerState,
  type CodeLineTokenizer,
  type CodeToken,
  codeLabel,
  codeLineTokenizer,
  formatJson,
  isJsonLang,
} from "@dougbot/client/lib/code";
import { Button, Dialog, DialogBody } from "@dougbot/ui";
import { type CSSProperties, memo, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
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
  const cacheId = useId();
  useEffect(() => () => releaseCodePages(cacheId), [cacheId]);
  const pages = useMemo(() => codePages(shown, lang, cacheId), [shown, lang, cacheId]);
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
const MAX_CODE_PAGES_CACHE = 64;

export interface CodePagesCacheEntry {
  readonly langKey: string;
  readonly text: string;
  readonly pages: { text: string; start: number; count: number }[];
  readonly lines: (index: number) => CodeToken[][];
  readonly tokenizer: CodeLineTokenizer;
  readonly pageInStates: CodeLexerState[];
  readonly pageOutStates: CodeLexerState[];
  readonly pageLineTexts: string[][];
  readonly pageLineInStates: CodeLexerState[][];
  readonly pageLineOutStates: CodeLexerState[][];
  readonly pageTokens: CodeToken[][][];
}

const codePagesCache = new Map<string, CodePagesCacheEntry>();

function releaseCodePages(cacheKey: string) {
  codePagesCache.delete(cacheKey);
}

/**
 * Splits `text` into lazy pages and tokenizes incrementally against `prev`: unchanged pages reuse their entire
 * token array in O(1), streaming appends extend only the tail page without rescanning earlier text, and arbitrary
 * edits reuse cached line tokens whenever a line's text and incoming lexer state match.
 */
export function buildCodePages(text: string, lang: string, prev?: CodePagesCacheEntry | null): CodePagesCacheEntry {
  const langKey = lang.trim().toLowerCase();
  if (prev && prev.langKey === langKey && prev.text === text) return prev;

  const canReuse = prev != null && prev.langKey === langKey;
  const isAppend = canReuse && prev.pages.length > 0 && text.length > prev.text.length && text.startsWith(prev.text);

  const pages: { text: string; start: number; count: number }[] = [];
  let appendDelta = "";
  let appendPageIndex = -1;

  if (isAppend) {
    // O(1) append paging: earlier pages are untouched; scan only the appended delta for page breaks.
    appendPageIndex = prev.pages.length - 1;
    for (let i = 0; i < appendPageIndex; i++)
      pages.push(prev.pages[i] as { text: string; start: number; count: number });
    const tail = prev.pages[appendPageIndex] as { text: string; start: number; count: number };
    appendDelta = text.slice(prev.text.length);
    let from = 0;
    let start = tail.start;
    let count = tail.count - 1;
    let mergedTail = false;
    for (let at = appendDelta.indexOf("\n"); at !== -1; at = appendDelta.indexOf("\n", at + 1)) {
      if (++count < (start ? PAGE_LINES : FIRST_LINES)) continue;
      const chunk = mergedTail ? appendDelta.slice(from, at) : tail.text + appendDelta.slice(0, at);
      pages.push({ text: chunk, start, count });
      mergedTail = true;
      from = at + 1;
      start += count;
      count = 0;
    }
    const rest = mergedTail ? appendDelta.slice(from) : tail.text + appendDelta;
    pages.push({ text: rest, start, count: count + 1 });
  } else {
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
  }

  // One tokenizer per block shared with full screen. Even a direct jump to a later page has to
  // account for a comment opened earlier. Never tokenize the unseen tail on mount.
  const tokenizer = canReuse ? prev.tokenizer : codeLineTokenizer(lang);
  const pageInStates: CodeLexerState[] = [];
  const pageOutStates: CodeLexerState[] = [];
  const pageLineTexts: string[][] = [];
  const pageLineInStates: CodeLexerState[][] = [];
  const pageLineOutStates: CodeLexerState[][] = [];
  const pageTokens: CodeToken[][][] = [];

  const tokenizePage = (p: number) => {
    const pageText = pages[p]?.text ?? "";
    const inState = p === 0 ? tokenizer.initialState : (pageOutStates[p - 1] ?? tokenizer.initialState);
    pageInStates.push(inState);

    if (
      canReuse &&
      p < prev.pageTokens.length &&
      prev.pages[p]?.text === pageText &&
      prev.pageInStates[p] === inState
    ) {
      pageOutStates.push(prev.pageOutStates[p] as CodeLexerState);
      pageLineTexts.push(prev.pageLineTexts[p] as string[]);
      pageLineInStates.push(prev.pageLineInStates[p] as CodeLexerState[]);
      pageLineOutStates.push(prev.pageLineOutStates[p] as CodeLexerState[]);
      pageTokens.push(prev.pageTokens[p] as CodeToken[][]);
      return;
    }

    // Streaming append inside an already-tokenized tail page: reuse lines 0..keep-1 directly without splitting the page.
    if (
      isAppend &&
      p === appendPageIndex &&
      p < prev.pageLineTexts.length &&
      prev.pageInStates[p] === inState &&
      pages.length === prev.pages.length
    ) {
      const prevLines = prev.pageLineTexts[p] as string[];
      const prevIn = prev.pageLineInStates[p] as CodeLexerState[];
      const prevOut = prev.pageLineOutStates[p] as CodeLexerState[];
      const prevToks = prev.pageTokens[p] as CodeToken[][];
      const keep = prevLines.length - 1;
      const tailText = (prevLines[keep] ?? "") + appendDelta;
      const tailLines = appendDelta.includes("\n") ? tailText.split("\n") : [tailText];
      const total = keep + tailLines.length;

      const rawLines = new Array<string>(total);
      const lineIn = new Array<CodeLexerState>(total);
      const lineOut = new Array<CodeLexerState>(total);
      const lineToks = new Array<CodeToken[]>(total);
      for (let i = 0; i < keep; i++) {
        rawLines[i] = prevLines[i] as string;
        lineIn[i] = prevIn[i] as CodeLexerState;
        lineOut[i] = prevOut[i] as CodeLexerState;
        lineToks[i] = prevToks[i] as CodeToken[];
      }
      let state = keep > 0 ? (prevOut[keep - 1] as CodeLexerState) : inState;
      for (let j = 0; j < tailLines.length; j++) {
        const idx = keep + j;
        const line = tailLines[j] as string;
        rawLines[idx] = line;
        lineIn[idx] = state;
        if (j === 0 && line === prevLines[keep] && state === prevIn[keep]) {
          lineToks[idx] = prevToks[keep] as CodeToken[];
          state = prevOut[keep] as CodeLexerState;
          lineOut[idx] = state;
        } else {
          const res = tokenizer.tokenize(line, state);
          lineToks[idx] = res.tokens;
          state = res.nextState;
          lineOut[idx] = state;
        }
      }
      pageOutStates.push(state);
      pageLineTexts.push(rawLines);
      pageLineInStates.push(lineIn);
      pageLineOutStates.push(lineOut);
      pageTokens.push(lineToks);
      return;
    }

    const rawLines = pageText.split("\n");
    const prevLines = canReuse && p < prev.pageLineTexts.length ? prev.pageLineTexts[p] : undefined;
    const prevIn = canReuse && p < prev.pageLineInStates.length ? prev.pageLineInStates[p] : undefined;
    const prevOut = canReuse && p < prev.pageLineOutStates.length ? prev.pageLineOutStates[p] : undefined;
    const prevToks = canReuse && p < prev.pageTokens.length ? prev.pageTokens[p] : undefined;

    const n = rawLines.length;
    const lineIn = new Array<CodeLexerState>(n);
    const lineOut = new Array<CodeLexerState>(n);
    const lineToks = new Array<CodeToken[]>(n);
    let state = inState;
    for (let i = 0; i < n; i++) {
      const line = rawLines[i] as string;
      lineIn[i] = state;
      if (
        prevLines &&
        prevIn &&
        prevOut &&
        prevToks &&
        i < prevLines.length &&
        prevLines[i] === line &&
        prevIn[i] === state
      ) {
        lineToks[i] = prevToks[i] as CodeToken[];
        state = prevOut[i] as CodeLexerState;
        lineOut[i] = state;
      } else {
        const res = tokenizer.tokenize(line, state);
        lineToks[i] = res.tokens;
        state = res.nextState;
        lineOut[i] = state;
      }
    }
    pageOutStates.push(state);
    pageLineTexts.push(rawLines);
    pageLineInStates.push(lineIn);
    pageLineOutStates.push(lineOut);
    pageTokens.push(lineToks);
  };

  const lines = (index: number) => {
    while (pageTokens.length <= index) tokenizePage(pageTokens.length);
    return pageTokens[index] ?? [];
  };
  return {
    langKey,
    text,
    pages,
    lines,
    tokenizer,
    pageInStates,
    pageOutStates,
    pageLineTexts,
    pageLineInStates,
    pageLineOutStates,
    pageTokens,
  };
}

function codePages(text: string, lang: string, cacheKey: string): CodePagesCacheEntry {
  const prev = codePagesCache.get(cacheKey);
  const entry = buildCodePages(text, lang, prev);
  if (entry !== prev) {
    codePagesCache.delete(cacheKey);
    codePagesCache.set(cacheKey, entry);
    if (codePagesCache.size > MAX_CODE_PAGES_CACHE) {
      const oldest = codePagesCache.keys().next().value;
      if (oldest !== undefined) codePagesCache.delete(oldest);
    }
  }
  return entry;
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
const CodeLines = memo(function CodeLines({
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
  const last = lines.length - 1;
  return lines.map((line, i) => (
    <CodeLine
      // biome-ignore lint/suspicious/noArrayIndexKey: the lines of one block, in order
      key={i}
      tokens={line}
      numbered={numbered}
      hang={hang}
      newline={more || i < last}
    />
  ));
});

const CodeLine = memo(function CodeLine({
  tokens,
  numbered,
  hang,
  newline,
}: {
  tokens: CodeToken[];
  numbered: boolean;
  hang: boolean;
  newline: boolean;
}) {
  return (
    <span
      className={numbered ? "code-line code-line--numbered" : "code-line"}
      style={hang ? ({ "--hang": `${tokens[0]?.text.match(/^ */)?.[0].length ?? 0}ch` } as CSSProperties) : undefined}
    >
      {tokens.map((tok, j) =>
        tok.kind === "plain" ? (
          tok.text
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: the tokens of one line, in order
          <span key={j} className={`code-tok code-tok--${tok.kind}`}>
            {tok.text}
          </span>
        ),
      )}
      {newline ? "\n" : null}
    </span>
  );
});

/** Copy, then "Copied" with a check for a moment. A Markdown table's card (`TableCard`) copies its cells with it. */
export function CopyCode({ text }: { text: string }) {
  const { t } = useTranslation();
  const [done, setDone] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = () => {
    navigator.clipboard.writeText(text).then(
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
