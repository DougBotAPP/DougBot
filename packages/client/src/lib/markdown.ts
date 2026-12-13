import { withoutRelayLine } from "@dougbot/ui/agent-talk";
import { plainLine } from "@dougbot/ui/markdown";

export * from "@dougbot/ui/markdown";

export const previewOf = (text: string) => plainLine(withoutRelayLine(text));
