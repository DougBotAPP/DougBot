import { seesDetails } from "@dougbot/client/lib/audience";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import { Button, Card } from "@dougbot/ui";
import { useState } from "react";
import { PublishMarketplaceDialog } from "@/components/marketplace/PublishMarketplaceDialog";
import { useMarketplaceWords } from "@/components/marketplace/words";
import { useOrg } from "@/components/org-context";
import { CardHead, useAgentEdit } from "./context";

/**
 * Configurações → "Template do Marketplace" (docs/adr/doug-0114-marketplace-bots-skills.md): lets anyone who can
 * open the bot's settings publish it to the Marketplace as a workspace or public template (never protected house
 * agents, or workspaces with Marketplace hidden).
 */
export function MarketplaceCard() {
  const { org } = useOrg();
  const { agent } = useAgentEdit();
  const w = useMarketplaceWords();
  const [open, setOpen] = useState(false);

  if (
    isRightHand(agent) ||
    agent.houseInstructions ||
    !seesDetails(agent) ||
    org.hiddenTools?.includes("marketplace")
  ) {
    return null;
  }

  return (
    <Card as="section" className="agp-card" aria-labelledby="agp-marketplace">
      <CardHead id="agp-marketplace" icon="sparkle" title={w.publishing.cardTitle} subtitle={w.publishing.cardText} />
      <div className="ac-acts">
        <Button size="sm" icon="sparkle" onClick={() => setOpen(true)}>
          {w.publishing.fromBotButton}
        </Button>
      </div>
      {open && (
        <PublishMarketplaceDialog initialKind="bot" initialAgent={agent} locked onClose={() => setOpen(false)} />
      )}
    </Card>
  );
}
