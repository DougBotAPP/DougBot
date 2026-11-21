import { type GlassLook, glassLook } from "@/ui/glass-look";
import type { Scheme } from "@/ui/palette";

/**
 * A conversation bubble in the redesign's glass (docs/adr/doug-0056-redesign-vidro-celular.md, rules 10 and 12), pure so it is
 * unit-tested: mine is neutral glass in dark and pale green glass in light, someone else's the neutral glass. The fill
 * under the sheen is solid (`base`, what the glass reads as over the stage), so a long message's fade (`ClippedMessage`)
 * has one color to fade into; the glass is its rim, a per-side border, and the gradient sheen over it. Never a blur and
 * never a box shadow: a bubble repeats down the whole conversation.
 */
export interface BubbleGlass {
  base: string;
  look: GlassLook;
}

const OWN_BASE: Record<Scheme, string> = { dark: "#171918", light: "#E6F5CB" };
const THEIRS_BASE: Record<Scheme, string> = { dark: "#151716", light: "#F8F9F7" };

export function bubbleGlass(scheme: Scheme, mine: boolean): BubbleGlass {
  if (mine) return { base: OWN_BASE[scheme], look: glassLook(scheme, scheme === "dark" ? "card" : "own") };
  return { base: THEIRS_BASE[scheme], look: glassLook(scheme, "card") };
}
