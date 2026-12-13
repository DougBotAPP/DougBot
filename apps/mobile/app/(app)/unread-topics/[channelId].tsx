import { Redirect, useLocalSearchParams } from "expo-router";
import { UnreadTopicsScreen } from "@/features/chat/UnreadTopicsScreen";
import { isSafeId } from "@/features/shared/logic";

export default function UnreadTopicsRoute() {
  const { channelId } = useLocalSearchParams<{ channelId: string }>();
  return isSafeId(channelId) ? <UnreadTopicsScreen key={channelId} channelId={channelId} /> : <Redirect href="/" />;
}
