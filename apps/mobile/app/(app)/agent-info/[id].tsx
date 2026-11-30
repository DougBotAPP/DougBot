import { useLocalSearchParams } from "expo-router";
import { AgentInfoSheet } from "@/features/agents/AgentInfoSheet";
import { SheetSurface } from "@/ui";

/** An agent's "Informações", as a form sheet over its conversation (presentation set in `_layout`). */
export default function AgentInfoRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return (
    <SheetSurface>
      <AgentInfoSheet key={id} id={id ?? ""} />
    </SheetSurface>
  );
}
