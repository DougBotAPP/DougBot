import { keys } from "@dougbot/client/boot";
import { createFileRoute } from "@tanstack/react-router";
import { WikiPage } from "@/pages/WikiPage";

/** One wiki page (`processos/onboarding`, the folder kept in the slug). */
export const Route = createFileRoute("/org/$orgId/wiki_/$slug")({
  loader: ({ context, params: { orgId, slug }, cause }) => {
    if (cause === "stay" || !orgId) return;
    if ("membership" in context && (!context.membership || context.membership.standing?.state === "suspended")) return;
    const wiki = context.api.wiki;
    if (!wiki) return;
    if (wiki.tree) {
      void context.queryClient.prefetchQuery({
        queryKey: keys.wikiTree(orgId),
        queryFn: () => wiki.tree(orgId),
        staleTime: 30_000,
      });
    }
    if (slug && wiki.get) {
      void context.queryClient.prefetchQuery({
        queryKey: keys.wikiPage(orgId, slug),
        queryFn: () => wiki.get(orgId, slug),
        retry: false,
      });
    }
  },
  component: function Page() {
    const { slug } = Route.useParams();
    return (
      <main className="shell__main shell__main--wiki">
        <WikiPage slug={slug} />
      </main>
    );
  },
});
