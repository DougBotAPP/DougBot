import { googleEditorUrl, googlePlaceOf } from "@dougbot/client/lib/google-docs-links";
import { Button, Select, Tip } from "@dougbot/ui";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { GOOGLE_ACCOUNTS, googleAccountFor, keepGoogleAccount } from "@/lib/google-account";

/** A file as its link names it. */
interface EditorFile {
  url: string;
  documentId: string;
  /** The account its link names. */
  named: number | null;
  /** When it was asked for (`GoogleDocPanel`'s `at`). */
  asked: number;
}

export interface GoogleEditorControl {
  /** Which of the browser's Google accounts it opens as, 0 the first. */
  account: number;
  /** The address the frame was sent to, and how many times. */
  src: string | null;
  loads: number;
  choose: (account: number) => void;
  reload: () => void;
  goToSlide: (pageId: string) => void;
}

/**
 * What the frame of a file's editor loads, held by the panel so its header has the account and "Carregar de novo".
 * The address is kept from the first time: the same file asked by another link keeps the frame it has. One that names
 * another sheet or slide only moves the frame there, by the address's hash.
 */
export function useGoogleEditor(file: EditorFile | null): GoogleEditorControl | null {
  const [at, setAt] = useState<{
    id: string;
    account: number;
    src: string | null;
    loads: number;
    asked: number;
  } | null>(null);
  const start = (f: EditorFile) => {
    const account = googleAccountFor(f.documentId, f.named);
    return { id: f.documentId, account, src: googleEditorUrl(f.url, account), loads: 0, asked: f.asked };
  };
  const kept = file && at?.id === file.documentId ? at : null;
  const moves = kept && kept.asked !== file?.asked && googlePlaceOf(file?.url ?? null) !== null;
  const now = !file
    ? null
    : !kept
      ? start(file)
      : moves
        ? { ...kept, asked: file.asked, src: googleEditorUrl(file.url, kept.account) }
        : kept;
  if (now && now !== at) setAt(now);
  if (!file || !now) return null;
  const load = (account: number) =>
    setAt({
      id: file.documentId,
      account,
      src: googleEditorUrl(now.src ?? file.url, account),
      loads: now.loads + 1,
      asked: file.asked,
    });
  return {
    account: now.account,
    src: now.src,
    loads: now.loads,
    choose: (account) => {
      keepGoogleAccount(file.documentId, account);
      load(account);
    },
    reload: () => load(now.account),
    goToSlide: (pageId) => {
      if (!now.src) return;
      const url = new URL(now.src);
      url.hash = new URLSearchParams({ slide: `id.${pageId}` }).toString();
      setAt({ ...now, src: url.href });
    },
  };
}

/** The last rows of the accounts, for when the frame doesn't open: Google's own page to sign in, and our reading. */
const SIGN_IN = "sign-in";
const TEXT = "text";

/** The account the file opens as, what to do when Google asks to sign in, and loading it again. */
export function GoogleEditorTools({
  editor,
  url,
  onText,
}: {
  editor: GoogleEditorControl;
  url: string;
  /** Shows our reading in its place; absent: there is none of this file. */
  onText?: (() => void) | undefined;
}) {
  const { t } = useTranslation();
  const tt = t as unknown as (key: string, options?: Record<string, unknown>) => string;
  const help = useId();
  const places = Array.from({ length: Math.max(GOOGLE_ACCOUNTS, editor.account + 1) }, (_, n) => ({
    value: String(n),
    label: tt("approval.googleDoc.editor.accountN", { n: n + 1 }),
  }));
  return (
    <>
      <Tip
        className="gdoc-head__account"
        look="ac-msg__note-tip ac-glass"
        align="end"
        tip={tt("approval.googleDoc.editor.help")}
      >
        <Select
          size="sm"
          align="end"
          aria-label={tt("approval.googleDoc.editor.account")}
          aria-describedby={help}
          value={String(editor.account)}
          options={[
            ...places,
            {
              value: SIGN_IN,
              label: tt("approval.googleDoc.editor.signIn"),
              description: tt("approval.googleDoc.editor.signInHint"),
              action: true,
            },
            ...(onText
              ? [
                  {
                    value: TEXT,
                    label: tt("approval.googleDoc.editor.text"),
                    description: tt("approval.googleDoc.editor.textHint"),
                    action: true,
                  },
                ]
              : []),
          ]}
          renderValue={(o) => (
            <span className="gdoc-head__as">
              <span className="gdoc-head__n" aria-hidden="true">
                {editor.account + 1}
              </span>
              <span className="gdoc-head__words">{o.label}</span>
            </span>
          )}
          onValueChange={(v) => {
            if (v === SIGN_IN) window.open(url, "_blank", "noopener,noreferrer");
            else if (v === TEXT) onText?.();
            else editor.choose(Number(v));
          }}
        />
        <span id={help} hidden>
          {tt("approval.googleDoc.editor.help")}
        </span>
      </Tip>
      <Button
        size="sm"
        variant="ghost"
        iconOnly
        icon="refresh"
        aria-label={tt("approval.googleDoc.editor.reload")}
        onClick={editor.reload}
      />
    </>
  );
}

/**
 * Google's own editor of a file, in a frame (docs/adr/doug-0219-google-docs-edits.md, decision 11): the person writes
 * in it as one of the accounts their browser is signed in to, and what the agent writes shows in it by itself, as any
 * other writer's does. So the frame is never loaded again for an edit: only for another account, or by "Carregar de
 * novo". A page can't see what a frame of Google's shows, a sign-in or an error included: the ways out stay in sight.
 */
export function GoogleEditor({
  editor,
  title,
  hidden,
}: {
  editor: GoogleEditorControl;
  title: string;
  hidden: boolean;
}) {
  const { t } = useTranslation();
  const tt = t as unknown as (key: string, options?: Record<string, unknown>) => string;
  if (!editor.src) return null;
  return (
    <section className="gdoc-editor" hidden={hidden} aria-label={tt("approval.googleDoc.editor.frame", { title })}>
      <iframe
        key={editor.loads}
        className="gdoc-editor__frame"
        src={editor.src}
        title={tt("approval.googleDoc.editor.frame", { title })}
        allow="clipboard-read; clipboard-write; fullscreen"
      />
    </section>
  );
}
