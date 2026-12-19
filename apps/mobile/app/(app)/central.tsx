import { useLocalSearchParams } from "expo-router";
import { DougCentralScreen } from "@/features/doug-central/DougCentralScreen";
import { centralWs } from "@/features/doug-central/logic";

/**
 * Doug Central (docs/adr/doug-0212-doug-central.md, addendum of the phone): every workspace's Doug in one screen,
 * pushed from the workspace switcher, opened on start when chosen, or by a link; `?ws=<orgId>` opens that Doug's
 * conversation.
 */
export default function CentralRoute() {
  const { ws } = useLocalSearchParams<{ ws?: string }>();
  return <DougCentralScreen ws={centralWs(ws)} />;
}
