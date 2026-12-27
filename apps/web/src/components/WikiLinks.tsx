import type { WikiPageSummary } from "@dougbot/client";
import { lazy, type ReactNode, Suspense } from "react";
import { useAfterBoot } from "@/lib/after-boot";
import type { WikiLinkRenderer } from "@/lib/markdown";

const LazyWikiLinkChipView = lazy(() => import("./WikiLinkChipView").then((m) => ({ default: m.WikiLinkChipView })));

/** The first lines of a page, for the hover card. */
export const previewOf = (body: string, lines = 4) =>
  body
    .split("\n")
    .filter((l) => l.trim() && !/^#\s/.test(l))
    .slice(0, lines)
    .join("\n");

/**
 * A `[[link]]`: a chip to the page (hover or focus shows its first lines),
 * or, when the page doesn't exist, a dashed link that offers "Criar página".
 * Lazy-split so chat chunks never eagerly bundle `@dougbot/client/lib/wiki` when no `[[wiki]]` token is rendered.
 */
export function WikiLinkChip({ title, label, pages }: { title: string; label: string; pages?: WikiPageSummary[] }) {
  const booted = useAfterBoot();
  return (
    <Suspense fallback={label}>
      <LazyWikiLinkChipView title={title} label={label} pages={pages} loadTree={pages === undefined && booted} />
    </Suspense>
  );
}

const renderWikiLink: WikiLinkRenderer = (title, label, key): ReactNode => (
  <WikiLinkChip key={key} title={title} label={label} />
);

/**
 * The renderer to pass to `<Markdown wikiLink>` in chat, issues and the wiki itself.
 * Referentially stable so `memo(MessageBody)` and `memo(Markdown)` skip re-renders, and avoids mounting
 * a `useWikiTree` QueryObserver per message when no `[[wiki]]` token is rendered (`WikiLinkChip` reads the tree on demand).
 */
export function useWikiLinkRenderer(): WikiLinkRenderer {
  return renderWikiLink;
}
