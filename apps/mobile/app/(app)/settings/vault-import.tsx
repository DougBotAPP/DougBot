import { useLocalSearchParams } from "expo-router";
import { scopeParam } from "@/features/vault/logic";
import { VaultImportScreen } from "@/features/vault/VaultImportScreen";

/** Passwords from a CSV file (`?scope=personal|team`, the tab it was started from; ADR 0144). */
export default function SettingsVaultImportRoute() {
  const params = useLocalSearchParams<{ scope?: string }>();
  return <VaultImportScreen scope={scopeParam(params.scope)} />;
}
