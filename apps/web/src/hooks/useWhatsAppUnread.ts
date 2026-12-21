import { useWhatsApp } from "@dougbot/client";
import { whatsappUnread } from "@dougbot/client/lib/whatsapp-shown";
import { useHiddenTools } from "@/components/sidebar-setup-hooks";

/** Unread messages on the person's WhatsApp numbers: none where an admin took WhatsApp out of the workspace. */
export function useWhatsAppUnread(orgId: string): number {
  const hidden = useHiddenTools().includes("whatsapp");
  const overview = useWhatsApp(orgId, !hidden).data;
  return hidden ? 0 : whatsappUnread(overview);
}
