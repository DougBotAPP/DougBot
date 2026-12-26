import type { PublicMarketplaceCard } from "@dougbot/client";
import { invalidate, keys, useApi, useMe } from "@dougbot/client/boot";
import { FilterToggle, matchesWords, PixelSpinner, SearchField, Segmented, Toolbar } from "@dougbot/ui";
import { Button } from "@dougbot/ui/boot";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { MoreInMarketplace, PublicCard } from "@/components/marketplace/PublicCard";
import { categoryName, useMarketplaceWords } from "@/components/marketplace/words";
import { addedHref, type ItemAdder, ItemCard, ItemPageFrame } from "./SharedItemPage";
import "./shared-item.css";

/**
 * The Marketplace on the site (docs/adr/doug-0114-marketplace-bots-skills.md, addenda 2026-12-10 and 2026-12-11):
 * every bot and skill any workspace of this server may add, at `/marketplace`, for people signed in. Each card opens
 * the item's page, open to all, its texts whole only for someone signed in, with the shared link's way in.
 */

const KINDS = ["all", "bot", "skill"] as const;
type KindFilter = (typeof KINDS)[number];

const textOf = (i: PublicMarketplaceCard) =>
  [i.name, i.summary, i.category, i.authorName, ...i.tags, ...(i.bot ? [i.bot.handle, i.bot.role] : [])].join(" ");

export function PublicMarketplacePage() {
  const w = useMarketplaceWords();
  const e = w.explore;
  const { i18n } = useTranslation();
  const api = useApi();
  const catalog = useQuery({
    queryKey: ["marketplace-public", i18n.language] as const,
    queryFn: () => api.marketplace.publicCatalog(i18n.language),
    staleTime: 5 * 60_000,
  });
  const [kind, setKind] = useState<KindFilter>("all");
  const [category, setCategory] = useState<string | undefined>(undefined);
  const [query, setQuery] = useState("");

  const all = catalog.data?.items ?? [];
  const categories = [...new Set(all.map((i) => i.category).filter(Boolean))];
  const shown = all.filter(
    (i) =>
      (kind === "all" || i.kind === kind) &&
      (!category || i.category === category) &&
      (!query.trim() || matchesWords(textOf(i), query)),
  );
  const reset = () => {
    setKind("all");
    setCategory(undefined);
    setQuery("");
  };

  return (
    <ItemPageFrame wide>
      <header className="pm-hero">
        <p className="pm-hero__kicker">{e.kicker}</p>
        <h1 className="pm-hero__title">{e.title}</h1>
        <p className="pm-hero__lead">{e.lead}</p>
      </header>
      <div className="pm-tools">
        <Toolbar
          label={w.filters}
          search={
            <SearchField
              aria-label={w.search}
              placeholder={w.search}
              value={query}
              onChange={(ev) => setQuery(ev.target.value)}
              onClear={() => setQuery("")}
              clearLabel={w.clearSearch}
            />
          }
        >
          <Segmented
            value={kind}
            onValueChange={setKind}
            label={w.view}
            options={KINDS.map((value) => ({
              value,
              label: value === "all" ? w.tabs.all : value === "bot" ? w.tabs.bots : w.tabs.skills,
            }))}
          />
        </Toolbar>
        {categories.length > 1 && (
          <div className="pm-cats">
            {categories.map((c) => (
              <FilterToggle key={c} pressed={category === c} onPressedChange={(on) => setCategory(on ? c : undefined)}>
                {categoryName(w, c)}
              </FilterToggle>
            ))}
          </div>
        )}
      </div>
      {catalog.isPending ? (
        <div className="pm-state" aria-live="polite">
          <PixelSpinner aria-label={w.share.loading} />
        </div>
      ) : catalog.isError ? (
        <div className="pm-state">
          <p className="pm-state__text">{e.failed}</p>
          <Button onClick={() => void catalog.refetch()}>{e.retry}</Button>
        </div>
      ) : shown.length === 0 ? (
        <div className="pm-state">
          <p className="pm-state__title">{w.empty.title}</p>
          <p className="pm-state__text">{w.empty.text}</p>
          <Button onClick={reset}>{w.empty.reset}</Button>
        </div>
      ) : (
        <>
          <p className="pm-count" aria-live="polite">
            {e.count(shown.length)}
          </p>
          <ul className="pm-grid">
            {shown.map((item) => (
              <li key={item.id}>
                <PublicCard item={item} />
              </li>
            ))}
          </ul>
        </>
      )}
    </ItemPageFrame>
  );
}

/** One public Marketplace item's page: the shared link's card, reached at `/marketplace/<id>` on any DougBot. */
export function PublicMarketplaceItemPage({ itemId }: { itemId: string }) {
  const w = useMarketplaceWords();
  const e = w.explore;
  const { i18n } = useTranslation();
  const api = useApi();
  const qc = useQueryClient();
  const item = useQuery({
    queryKey: ["marketplace-public", i18n.language, itemId] as const,
    queryFn: () => api.marketplace.publicItem(itemId, i18n.language),
    enabled: Boolean(itemId),
    retry: false,
    staleTime: 5 * 60_000,
  });
  // The grid is for people signed in (addendum 2026-12-11): no way back to it for anyone else.
  const signedIn = Boolean(useMe().data);
  const add = useMutation({
    meta: { silent: true },
    mutationFn: async ({
      orgId,
      itemId: id,
      kind,
      locale,
    }: {
      orgId: string;
      itemId: string;
      kind: "bot" | "skill";
      locale?: string;
    }): Promise<{ kind: "bot"; agentId: string } | { kind: "skill" }> => {
      if (kind === "bot") {
        const done = await api.marketplace.importBot(orgId, id, { locale });
        return { kind: "bot", agentId: done.agent.id };
      }
      await api.marketplace.importSkill(orgId, id, { locale });
      return { kind: "skill" };
    },
    onSuccess: (_result, { orgId }) =>
      invalidate(qc, keys.marketplace(orgId), keys.agents(orgId), keys.team(orgId), keys.skills(orgId)),
  });
  const adder: ItemAdder = {
    pending: add.isPending,
    add: (orgId, done, fail) =>
      item.data &&
      add.mutate(
        { orgId, itemId, kind: item.data.kind, locale: i18n.language },
        { onSuccess: (result) => done(addedHref(orgId, result)), onError: fail },
      ),
  };
  return (
    <ItemPageFrame>
      {signedIn && (
        <Link to="/marketplace" className="pm-back ac-link">
          ← {e.back}
        </Link>
      )}
      {item.isPending ? (
        <div className="share-card share-card--plain cl-glass" aria-live="polite">
          <PixelSpinner aria-label={w.share.loading} />
        </div>
      ) : item.isError || !item.data ? (
        <div className="share-card share-card--plain cl-glass">
          <h1 className="share-card__name">{e.gone}</h1>
          <p className="share-card__summary">{e.goneHint}</p>
          {signedIn && (
            <Button asChild variant="primary" size="lg">
              <Link to="/marketplace">{e.seeAll}</Link>
            </Button>
          )}
        </div>
      ) : (
        <>
          <ItemCard
            item={item.data}
            kindLabel={item.data.kind === "bot" ? e.kindBot : e.kindSkill}
            path={`/marketplace/${itemId}`}
            elsewhere={item.data.shareId ? `/s/${item.data.shareId}` : undefined}
            adder={adder}
          />
          <MoreInMarketplace kind={item.data.kind} except={itemId} />
        </>
      )}
    </ItemPageFrame>
  );
}
