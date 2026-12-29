import { lazy, Suspense } from "react";
import type { PublishMarketplaceDialogProps } from "./PublishMarketplaceDialogBody";

const LazyPublishMarketplaceDialogBody = lazy(() =>
  import("./PublishMarketplaceDialogBody").then((m) => ({ default: m.PublishMarketplaceDialogBody })),
);

/** "vendas, e-mails" as the server takes it: at most ten, each once and up to 32 characters. */
export const tagsOf = (text: string) =>
  [...new Set(text.split(",").map((tag) => tag.trim().slice(0, 32).trim()))].filter(Boolean).slice(0, 10);

/**
 * Lazy facade over `PublishMarketplaceDialogBody` so `marketplace.css`, `@/lib/markdown` and publish preview hooks
 * stay out of `AgentPage`, `SettingsPage/Skills` and `MarketplacePage` until the dialog opens.
 */
export function PublishMarketplaceDialog(props: PublishMarketplaceDialogProps) {
  return (
    <Suspense fallback={null}>
      <LazyPublishMarketplaceDialogBody {...props} />
    </Suspense>
  );
}
