import { answerPictureUrl, mapTileUrl, mayHavePicture } from "@dougbot/client/lib/answers";
import type { AnswerViews } from "@dougbot/ui";
import type { AnswerCard, AnswerDirective } from "@dougbot/ui/answer/cards";
import type { TFunction } from "i18next";
import { lazy, type ReactNode, Suspense, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useOrgIfAny } from "@/components/org-context";

const LazyAnswerBlock = lazy(() => import("./AnswerBlockLazy").then((m) => ({ default: m.AnswerBlock })));

/** The cards a reply's lines draw: its message's (`meta.cards`) or its live run's, and the run they came from. */
export interface ReplyAnswers {
  runId: string;
  cards: Record<string, AnswerCard | undefined>;
}

function createAnswerViews(orgId: string, runId: string, language: string, t: TFunction): AnswerViews {
  return {
    pictureUrl: (card: AnswerCard) => (mayHavePicture(card) ? answerPictureUrl(orgId, runId, card.id) : null),
    tileUrl: (z, x, y) => mapTileUrl(orgId, z, x, y),
    language,
    words: {
      openNow: t("channel.answers.openNow"),
      closedNow: t("channel.answers.closedNow"),
      expandMap: t("channel.answers.expandMap"),
      mapTitle: t("channel.answers.mapTitle"),
      close: t("common.close"),
      zoomIn: t("channel.answers.zoomIn"),
      zoomOut: t("channel.answers.zoomOut"),
      sources: t("channel.answers.sources"),
      attribution: "© OpenStreetMap",
    },
  };
}

/** How this conversation draws a reply's cards (docs/adr/doug-0054-rich-answers.md): pictures and tiles from us. */
export function useAnswerViews(runId: string): AnswerViews {
  const { t, i18n } = useTranslation();
  const orgId = useOrgIfAny()?.org.id ?? "";
  return useMemo(() => createAnswerViews(orgId, runId, i18n.language, t), [orgId, runId, t, i18n.language]);
}

/** The renderer `Markdown` takes for a reply's card lines. */
export function useAnswerRenderer(answers: ReplyAnswers | null | undefined) {
  const hasAnswers = Boolean(answers);
  const runId = answers?.runId ?? "";
  const { t, i18n } = useTranslation();
  const orgId = useOrgIfAny()?.org.id ?? "";
  const views = useMemo(
    () => (hasAnswers ? createAnswerViews(orgId, runId, i18n.language, t) : null),
    [hasAnswers, orgId, runId, t, i18n.language],
  );
  const cards = answers?.cards;
  const render = useCallback(
    (directive: AnswerDirective, key: string): ReactNode =>
      views ? (
        <Suspense key={key} fallback={null}>
          <LazyAnswerBlock directive={directive} cards={cards ?? {}} views={views} />
        </Suspense>
      ) : null,
    [cards, views],
  );
  return hasAnswers ? render : undefined;
}
