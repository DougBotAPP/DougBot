export { fullLook } from "@dougbot/ui/agent/look";

import { type AgentAppearance, normalizeAppearance, type RunWho } from "@dougbot/ui/boot";

/** An agent's look for `<Avatar appearance>` (unknown values fall back to the default). */
export const lookOf = (agent: { appearance?: unknown } | undefined | null): AgentAppearance | undefined =>
  agent?.appearance ? normalizeAppearance(agent.appearance) : undefined;

/** Who an agent is, for what draws its bot or takes its color away from its face (a routine's runs). */
export const botWhoOf = (
  agent: { name: string; handle?: string | null; role?: string | null; builtin?: string | null } | undefined | null,
): RunWho | undefined =>
  agent ? { name: agent.name, handle: agent.handle, role: agent.role, builtin: agent.builtin } : undefined;
