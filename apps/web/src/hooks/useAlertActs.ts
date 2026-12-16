import { useSettleAlert } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { useTranslation } from "react-i18next";
import { useToast } from "@/lib/toast";

/**
 * What I do with a routine's alert (docs/adr/doug-0165-routine-alerts.md), on its row and in its dialog: Feito (for
 * everyone it reached, with Desfazer) or Amanhã às 9h. `after`: once it is settled (the dialog closes).
 */
export function useAlertActs(orgId: string, id: string, after?: () => void) {
  const { t } = useTranslation();
  const settle = useSettleAlert(orgId);
  const toast = useToast();
  const onError = (error: unknown) => toast.show(errorText(t, error), "error");
  return {
    doing: settle.isPending ? (settle.variables?.how ?? null) : null,
    done: () =>
      settle.mutate(
        { id, how: "done" },
        {
          onSuccess: () => {
            toast.show(t("notifications.toast.done"), "info", {
              label: t("notifications.toast.undo"),
              run: () => settle.mutate({ id, how: "undo" }),
            });
            after?.();
          },
          onError,
        },
      ),
    later: () =>
      settle.mutate(
        { id, how: "tomorrow" },
        {
          onSuccess: () => {
            toast.show(t("notifications.snoozeMenu.toastTomorrow"));
            after?.();
          },
          onError,
        },
      ),
  };
}
