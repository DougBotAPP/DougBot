import { AdvancedScreen } from "@/features/settings/AdvancedScreen";

/**
 * Settings › Advanced in a personal workspace (ADR 0159 §3) or a team's in simple mode (doug-0039): every section the
 * short list leaves out.
 */
export default function SettingsAdvancedRoute() {
  return <AdvancedScreen />;
}
