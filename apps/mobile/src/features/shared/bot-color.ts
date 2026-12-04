import type { AgentLookInput } from "@/agent/looks";
import { botDoAgente, corDoBot } from "@/brand/bots";

/**
 * The bot's own color (the identity's §4), as `#RRGGBB`: its glow on its profile, its conversation's accent, the wash
 * of its tile on Conversas and the bar of its planned work. An agent's `color` names a sky; this is the color its body
 * is drawn in, from its look or, without one, from its name, handle and role.
 */
export function botColor(look: AgentLookInput): string {
  return corDoBot(
    botDoAgente({
      name: look.name ?? "",
      handle: look.handle,
      role: look.role,
      id: look.id ?? look.color,
      look: look.shape ? { shape: look.shape, color: look.color, eyes: look.eyes, accessory: look.accessory } : null,
    }),
  );
}
