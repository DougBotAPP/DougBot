import { useLocalSearchParams } from "expo-router";
import { AgentMailMessageScreen } from "@/features/agents/AgentMailMessageScreen";

/** One email of an agent's mailbox (docs/adr/doug-0134-agent-mailbox.md), pushed from the mailbox. */
export default function AgentMailMessageRoute() {
  const { id, message } = useLocalSearchParams<{ id: string; message: string }>();
  return <AgentMailMessageScreen key={`${id}:${message}`} agentId={id ?? ""} messageId={message ?? ""} />;
}
