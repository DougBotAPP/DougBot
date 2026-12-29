import { keys } from "@dougbot/client/boot";
import { createFileRoute } from "@tanstack/react-router";
import { WikiPage } from "@/pages/WikiPage";

/** The wiki's home; `?new=Título` opens "Nova página" (a missing `[[link]]`). */
export const Route = createFileRoute("/org/$orgId/wiki")({
  loader: ({ context: { queryClient, api }, params: { orgId }, cause }) => {
    const wiki = api.wiki;
    if (cause === "stay" || queryClient.getQueryData(keys.agents(orgId)) === undefined || !wiki) return;
    if (wiki.tree) {
      void queryClient.prefetchQuery({
        queryKey: keys.wikiTree(orgId),
        queryFn: () => wiki.tree(orgId),
        staleTime: 30_000,
      });
    }
    if (wiki.reads) {
      void queryClient.prefetchQuery({
        queryKey: keys.wikiReads(orgId),
        queryFn: () => wiki.reads(orgId),
        staleTime: 60_000,
      });
    }
  },
  validateSearch: (search: Record<string, unknown>): { new?: string } =>
    typeof search.new === "string" ? { new: search.new } : {},
  component: function Page() {
    const { new: newTitle } = Route.useSearch();
    return (
      <main className="shell__main shell__main--wiki">
        <WikiPage newTitle={newTitle} />
      </main>
    );
  },
});
