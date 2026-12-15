import type { ApiClient } from "@dougbot/client";
import { AgentCall as BrowserCall } from "@dougbot/client/browser/voice/agent-call";
import { foldBands } from "./voice-wave";

export type { AgentCallState } from "@dougbot/client/browser/voice/agent-call";

export class AgentCall extends BrowserCall {
  constructor(options: { api: ApiClient; orgId: string; agentId: string; channelId: string; language: string }) {
    super({ ...options, foldBands });
  }
}
