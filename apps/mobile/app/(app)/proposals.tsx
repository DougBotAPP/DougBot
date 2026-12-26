import { useLocalSearchParams } from "expo-router";
import { ProposalsScreen } from "@/features/agents/ProposalsScreen";

/** Propostas de melhoria: what waits on you, as the web's tab in Aprovações. */
export default function ProposalsRoute() {
  const { proposal } = useLocalSearchParams<{ proposal?: string }>();
  return <ProposalsScreen proposalId={proposal} />;
}
