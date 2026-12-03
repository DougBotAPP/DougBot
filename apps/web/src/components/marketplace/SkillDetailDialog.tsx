import type { MarketplaceSkillView } from "@dougbot/client";
import { Button, ChipButton, Dialog, DialogBody, DialogFooter } from "@dougbot/ui";
import { Markdown } from "@/lib/markdown";
import { DeleteListingButton, Facts } from "./parts";
import { useMarketplaceWords } from "./words";

/** A skill's whole text and the bots that bring it, its bots to pick one click away. */
export function SkillDetailDialog({
  skill,
  onClose,
  onSend,
  onBot,
}: {
  skill: MarketplaceSkillView;
  onClose: () => void;
  onSend: () => void;
  /** One of the bots that bring it, to see its own details. */
  onBot: (id: string) => void;
}) {
  const w = useMarketplaceWords();
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={skill.name}
      subtitle={skill.slug}
      closeLabel={w.close}
      width={680}
    >
      <DialogBody className="mp-detail">
        <Facts item={skill} />
        {skill.usedByBots.length > 0 && (
          <span className="mp-chips">
            <span className="mp-card__meta">{w.includedIn}</span>
            {skill.usedByBots.map((bot) => (
              <ChipButton key={bot.id} onClick={() => onBot(bot.id)}>
                {bot.name}
              </ChipButton>
            ))}
          </span>
        )}
        <div className="mp-know">
          <Markdown source={skill.body} />
        </div>
      </DialogBody>
      <DialogFooter bar note={skill.canDelete ? <DeleteListingButton item={skill} onDeleted={onClose} /> : undefined}>
        <Button onClick={onClose}>{w.close}</Button>
        <Button variant="primary" onClick={onSend}>
          {w.pickBots}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
