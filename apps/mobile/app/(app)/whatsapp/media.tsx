import { Redirect, useLocalSearchParams } from "expo-router";
import { isSafeId } from "@/features/shared/logic";
import { WhatsAppMediaScreen } from "@/features/whatsapp/WhatsAppMediaScreen";

/** A conversation's photos and videos full screen (`/whatsapp/media?account=<id>&chat=<id>&message=<id>`). */
export default function WhatsAppMediaRoute() {
  const { account, chat, message } = useLocalSearchParams<{ account?: string; chat?: string; message?: string }>();
  if (!isSafeId(account) || !isSafeId(chat) || !isSafeId(message)) return <Redirect href="/whatsapp" />;
  return <WhatsAppMediaScreen accountId={account} chatId={chat} messageId={message} />;
}
