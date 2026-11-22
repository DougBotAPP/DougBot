import { MeScreen } from "@/features/me/MeScreen";

/**
 * Você, pushed: "Sua conta" in the settings sheet (the redesign moved Configurações from the tab bar to the person's
 * face, docs/adr/doug-0057-redesign-vidro-celular.md). The old tab's address (`/you`) still opens it too.
 */
export default function MeRoute() {
  return <MeScreen />;
}
