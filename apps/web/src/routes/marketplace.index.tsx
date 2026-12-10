import { createFileRoute } from "@tanstack/react-router";
import { PublicMarketplacePage } from "@/pages/PublicMarketplacePage";

/** The public Marketplace (docs/adr/doug-0114-marketplace-bots-skills.md, addendum 2026-12-10), readable without an account. */
export const Route = createFileRoute("/marketplace/")({
  component: PublicMarketplacePage,
});
