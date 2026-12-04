import { type GlassLook, glassLook } from "@/ui/glass-look";
import type { Scheme } from "@/ui/palette";

/**
 * A conversation bubble in the redesign's glass (docs/adr/doug-0057-redesign-vidro-celular.md, rules 10 and 12), pure so it is
 * unit-tested: mine is neutral glass in dark and pale green glass in light, someone else's the neutral glass. The fill
 * is solid (`base`, what the glass reads as over the stage), so a long message's fade (`ClippedMessage`) has one color
 * to fade into; the glass is its rim, a per-side border. No gradient sheen (docs/adr/doug-0070-native-chrome.md), never
 * a blur and never a box shadow: a bubble repeats down the whole conversation.
 */
export interface BubbleGlass {
  base: string;
  look: GlassLook;
  /** The small words inside it (its time, the read marks); null: the theme's muted. */
  stamp: string | null;
}

// Mine is a step lighter on the dark stage, so it stands apart from the page and from someone else's (the owner's
// call); its time a touch lighter with it, keeping 4.5:1 on it.
const OWN_BASE: Record<Scheme, string> = { dark: "#354728", light: "#E6F5CB" };
const OWN_STAMP: Record<Scheme, string | null> = { dark: "#C8D0C2", light: null };
const THEIRS_BASE: Record<Scheme, string> = { dark: "#2A2E34", light: "#FFFFFF" };

export function bubbleGlass(scheme: Scheme, mine: boolean): BubbleGlass {
  if (mine)
    return {
      base: OWN_BASE[scheme],
      look: glassLook(scheme, scheme === "dark" ? "card" : "own"),
      stamp: OWN_STAMP[scheme],
    };
  return { base: THEIRS_BASE[scheme], look: glassLook(scheme, "card"), stamp: null };
}
