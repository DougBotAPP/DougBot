import { useWhatsApp } from "@dougbot/client";
import { whatsappUnread } from "@dougbot/client/lib/whatsapp-shown";
import { useHiddenTools } from "@/components/sidebar-setup-hooks";
import { useAfterBoot } from "@/lib/after-boot";

/** Unread messages on the person's WhatsApp numbers: none where an admin took WhatsApp out of the workspace. */
export function useWhatsAppUnread(orgId: string): number {
  const hidden = useHiddenTools().includes("whatsapp");
  const booted = useAfterBoot();
  const overview = useWhatsApp(orgId, !hidden && booted).data;
  return hidden ? 0 : whatsappUnread(overview);
}
