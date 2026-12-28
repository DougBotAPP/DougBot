import { Redirect, useLocalSearchParams } from "expo-router";
import { useMemo } from "react";
import { WikiAgentsScreen } from "@/features/wiki/WikiBulk";

/** Which agents read the pages chosen in the wiki (`?ids=` comma-separated). */
export default function WikiAgentsRoute() {
  const { ids: rawIds } = useLocalSearchParams<{ ids?: string }>();
  const ids = useMemo(() => (rawIds ?? "").split(",").filter(Boolean), [rawIds]);
  if (ids.length === 0) return <Redirect href="/wiki" />;
  return <WikiAgentsScreen ids={ids} />;
}
