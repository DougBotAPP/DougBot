import type { AgentColorName, EyeStyle } from "@dougbot/ui/agent/engine";

/** What the engine needs to draw an agent. */
export interface AgentLookInput {
  color: AgentColorName;
  eyes: EyeStyle;
  /** An accessory name from the engine (`hat`, `cap`, …); "none" or unknown draws nothing. */
  accessory?: string;
  /** Optional: keeps this agent's idle life out of step with the others. */
  id?: string;
  /** Who it is, for its DougBot (`botDoAgente`: the identity's bot by name or handle, else a free bot by its trade). */
  name?: string;
  handle?: string;
  role?: string;
  /** `right_hand`: the team's right hand (ADR 0137), drawn as Doug whatever its name. */
  builtin?: string | null;
  /** Its real photo (a backend path), shown instead of the drawing when it loads. */
  photo?: string | null;
  /** The photo animated in each state, a light GIF each (docs/adr/doug-0167-animated-agent-pictures.md). */
  photoMoods?: Partial<Record<"idle" | "working" | "waiting" | "sleeping", string>> | null;
  /** The DougBot form picked for it: with one, the bot is drawn as picked (form, color, eyes, accessory). */
  shape?: string;
  /** A free figure of the kit picked for it, drawn instead of `shape`. */
  figure?: string;
  /** The body's material picked for it: glass, plush or flat. */
  material?: string;
}

/** Upper bound for cached agent looks so switching workspaces or accounts never leaks memory unboundedly. */
export const MAX_AGENT_LOOKS = 512;

/**
 * Agents' looks by id, for places that only know an id (a toast with `agentId`). Screens that load the
 * agents call `rememberAgentLooks`; nothing else is stored.
 */
const looks = new Map<string, AgentLookInput>();

function sameLook(prev: AgentLookInput, a: { id: string } & AgentLookInput): boolean {
  return (
    prev.color === a.color &&
    prev.eyes === a.eyes &&
    prev.accessory === a.accessory &&
    prev.id === a.id &&
    prev.name === (a.name || undefined) &&
    prev.handle === (a.handle || undefined) &&
    prev.role === (a.role || undefined) &&
    prev.builtin === (a.builtin || undefined) &&
    prev.photo === (a.photo || undefined) &&
    prev.shape === (a.shape || undefined) &&
    prev.figure === (a.figure || undefined) &&
    prev.material === (a.material || undefined)
  );
}

export function rememberAgentLooks(list: Iterable<{ id: string } & AgentLookInput>): void {
  for (const a of list) {
    const prev = looks.get(a.id);
    if (prev && sameLook(prev, a)) continue;
    const entry: AgentLookInput = {
      color: a.color,
      eyes: a.eyes,
      accessory: a.accessory,
      id: a.id,
    };
    if (a.name) entry.name = a.name;
    if (a.handle) entry.handle = a.handle;
    if (a.role) entry.role = a.role;
    if (a.builtin) entry.builtin = a.builtin;
    if (a.photo) entry.photo = a.photo;
    if (a.shape) entry.shape = a.shape;
    if (a.figure) entry.figure = a.figure;
    if (a.material) entry.material = a.material;
    if (prev) looks.delete(a.id);
    looks.set(a.id, entry);
    while (looks.size > MAX_AGENT_LOOKS) {
      const oldest = looks.keys().next();
      if (oldest.done) break;
      looks.delete(oldest.value);
    }
  }
}

export const lookOf = (id: string): AgentLookInput | undefined => looks.get(id);

export const agentLookCount = (): number => looks.size;

export function clearAgentLooks(): void {
  looks.clear();
}
