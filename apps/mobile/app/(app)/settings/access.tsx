import { useLocalSearchParams } from "expo-router";
import { AccessScreen } from "@/features/settings/AccessScreen";

/**
 * Configurações › Agentes e acesso: each agent's level on each service and built-in area (admins). `agent`: that one
 * alone, from "Pode usar" › Conectar on its page (doug-0045).
 */
export default function SettingsAccessRoute() {
  const { agent } = useLocalSearchParams<{ agent?: string }>();
  return <AccessScreen {...(agent ? { agentId: agent } : {})} />;
}
