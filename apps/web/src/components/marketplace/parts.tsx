import type { MarketplaceBotView, MarketplaceSkillView } from "@dougbot/client";
import { useDeleteMarketplaceListing } from "@dougbot/client";
import { Button, Chip, Dialog, DialogFooter } from "@dougbot/ui";
import { useState } from "react";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import { categoryName, useMarketplaceError, useMarketplaceWords } from "./words";

/** A bot's face with none of the workspace's agents behind it: drawn from what the listing says. */
export const faceOf = (bot: MarketplaceBotView) => ({
  name: bot.name,
  handle: bot.handle,
  role: bot.role,
  appearance: bot.appearance ?? undefined,
});

/** "Workspace" or "Comunidade", on what someone published. */
export function SourceChip({ item }: { item: MarketplaceBotView | MarketplaceSkillView }) {
  const w = useMarketplaceWords();
  return item.source === "listing" ? <Chip>{w.visibility[item.visibility]}</Chip> : null;
}

/** An item's tags, the same chips on its card and in its details. */
export function Tags({ tags }: { tags: string[] }) {
  if (tags.length === 0) return null;
  return (
    <span className="mp-chips">
      {tags.map((tag) => (
        <Chip key={tag} className="mp-tag">
          {tag}
        </Chip>
      ))}
    </span>
  );
}

/** Under the details' title: whose it is, where it came from, its category and its tags, then what it is for. */
export function Facts({ item }: { item: MarketplaceBotView | MarketplaceSkillView }) {
  const w = useMarketplaceWords();
  const about = item.description || item.summary;
  return (
    <div className="mp-facts">
      {"role" in item && item.role && <p className="mp-card__role">{item.role}</p>}
      {about && <p className="mp-facts__about">{about}</p>}
      <span className="mp-chips">
        <Chip>{categoryName(w, item.category)}</Chip>
        <Chip>{w.visibility[item.visibility]}</Chip>
        <Chip>{w.origin.versionChip(item.version)}</Chip>
        {item.tags.map((tag) => (
          <Chip key={tag} className="mp-tag">
            {tag}
          </Chip>
        ))}
      </span>
      {item.authorName && <p className="mp-card__meta">{w.by(item.authorName)}</p>}
    </div>
  );
}

/** "Excluir publicação", asked first: the Marketplace loses it, what was imported stays. */
export function DeleteListingButton({
  item,
  onDeleted,
}: {
  item: MarketplaceBotView | MarketplaceSkillView;
  onDeleted: () => void;
}) {
  const { org } = useOrg();
  const w = useMarketplaceWords();
  const say = useMarketplaceError();
  const toast = useToast();
  const remove = useDeleteMarketplaceListing(org.id);
  const [asking, setAsking] = useState(false);
  return (
    <>
      <Button variant="ghost" icon="trash" onClick={() => setAsking(true)}>
        {w.remove.action}
      </Button>
      <Dialog
        open={asking}
        onOpenChange={(open) => !open && !remove.isPending && setAsking(false)}
        title={w.remove.title}
        description={w.remove.text(item.name)}
        closeLabel={w.close}
        width={440}
      >
        <DialogFooter>
          <Button disabled={remove.isPending} onClick={() => setAsking(false)}>
            {w.cancel}
          </Button>
          <Button
            variant="danger"
            loading={remove.isPending}
            onClick={() =>
              // The catalog names a listing `listing-<uuid>`, its address the uuid alone (doug-0114).
              remove.mutate(item.id.replace(/^listing-/, ""), {
                onSuccess: () => {
                  toast.show(w.remove.done(item.name));
                  onDeleted();
                },
                onError: (e) => {
                  toast.show(say(e), "error");
                  setAsking(false);
                },
              })
            }
          >
            {w.remove.confirm}
          </Button>
        </DialogFooter>
      </Dialog>
    </>
  );
}
