import { useLocalSearchParams } from "expo-router";
import { ProposalEditScreen } from "@/features/agents/ProposalEditScreen";

/** "Editar antes" on an agent's proposal card: the proposed agent changed in the app before it is created. */
export default function AgentProposalRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <ProposalEditScreen key={id} messageId={id ?? ""} />;
}
