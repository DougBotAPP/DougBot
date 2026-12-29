import { fullLook as complete, normalizeAppearance } from "@dougbot/tokens/look";

export type { AgentFullLook as FullLook } from "@dougbot/tokens/look";

export const fullLook = (appearance: unknown) => complete(normalizeAppearance(appearance));
