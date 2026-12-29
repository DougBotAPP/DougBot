import { type DatedInvite, expiredInviteNotice } from "@dougbot/client/lib/join-requests";
import { useTranslation } from "react-i18next";
import { useToast } from "@/ui";

export function useInviteGuard(close?: () => void) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  return (item: DatedInvite) => {
    const title = expiredInviteNotice(t, i18n.language, item);
    if (!title) return true;
    close?.();
    toast({ title, icon: "x" });
    return false;
  };
}
