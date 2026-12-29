/*
 * Working on an agent's written delivery in the conversation (`@dougbot/client/lib/copy-craft`): combining the start of
 * one caption option with the end of another, taking back one detail of an earlier version while every other edit
 * stays, and keeping a correction "from now on" for this conversation or for one kind of work.
 */
import type { Message } from "@dougbot/client";
import { captionOptionsOf, correctionText } from "@dougbot/client/lib/copy-craft";
import { lazy, Suspense, useMemo } from "react";

const LazyCaptionCombinePanel = lazy(() =>
  import("./CopyCraftPanels").then((m) => ({ default: m.CaptionCombinePanel })),
);
const LazyRevisionDetailsPanel = lazy(() =>
  import("./CopyCraftPanels").then((m) => ({ default: m.RevisionDetailsPanel })),
);
const LazyStandingOfferPanel = lazy(() => import("./CopyCraftPanels").then((m) => ({ default: m.StandingOfferPanel })));

/** Two caption options of >=30 chars each plus headers/markers require >=65 chars (`captionOptionsOf`). */
const MIN_CAPTION_OPTIONS_LEN = 65;

// ── Start of one option, end of another ──────────────────────────────────────

/** Under an agent's reply with two or more caption options: pick a start and an end by tapping. */
export function CaptionCombine({ message }: { message: Message }) {
  if (message.author.type !== "agent" || message.local || message.body.length < MIN_CAPTION_OPTIONS_LEN) return null;
  return <CaptionCombineInner body={message.body} />;
}

function CaptionCombineInner({ body }: { body: string }) {
  const options = useMemo(() => captionOptionsOf(body), [body]);
  if (options.length < 2) return null;
  return (
    <Suspense fallback={null}>
      <LazyCaptionCombinePanel options={options} />
    </Suspense>
  );
}

// ── One detail of an earlier version ─────────────────────────────────────────

/**
 * What changed from an earlier version to the reply as it is now, detail by detail: each can be asked back alone
 * (the agent's next version folds into the same reply, `rewriteRows`) or copied with only it undone.
 */
export function RevisionDetails({ message, before }: { message: Message; before: string }) {
  return (
    <Suspense fallback={null}>
      <LazyRevisionDetailsPanel message={message} before={before} />
    </Suspense>
  );
}

// ── "Faça assim daqui pra frente" ────────────────────────────────────────────

/** After a correction turned the reply into this version: keep it just now, here, or for every piece of the kind. */
export function StandingOffer({ message, ask }: { message: Message; ask: string }) {
  if (message.author.type !== "agent") return null;
  const said = correctionText(ask);
  if (!said) return null;
  return (
    <Suspense fallback={null}>
      <LazyStandingOfferPanel message={message} said={said} />
    </Suspense>
  );
}
