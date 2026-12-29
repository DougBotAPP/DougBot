import {
  type Routine,
  type RoutineTarget,
  useChannels,
  useDms,
  useMailAccounts,
  useRoutineAction,
} from "@dougbot/client";
import { dmOfChannel } from "@dougbot/client/lib/dm-tabs";
import { knownErrorText } from "@dougbot/client/lib/errors";
import { toYmd } from "@dougbot/client/lib/format";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import { routineControls } from "@dougbot/client/lib/routine-controls";
import { routineWhen } from "@dougbot/client/lib/routine-labels";
import type { Words } from "@dougbot/client/lib/routine-view";
import { browserTimezone, routineHookUrl } from "@dougbot/client/lib/routines";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Alert } from "react-native";
import { useToast } from "@/ui";
import { router } from "@/ui/navigation";
import { routineHref, widgetHref } from "../links/logic";
import { type MenuItem, useActionMenu } from "../shared/ActionMenu";
import { useDirectory, useMeId, useOrgId } from "../shared/hooks";
import { copyText, errorHaptic, successHaptic } from "../shared/parts";
import { isRunning, routineTitle, toastParts } from "./logic";

/** Rotinas' words and actions, shared by the list, a routine's screen and the form. */

/** A routine's form to edit it ("Nova rotina"'s screen, with the routine). */
export const editRoutineHref = (id: string) => `/routines/new?edit=${id}`;

/** Says the routine's words (`lib/routine-view`): its key and values, else its fallback key. */
export function useSay() {
  const { t } = useTranslation();
  return useCallback(
    (w: Words) => {
      const tt = t as unknown as (key: string, options?: Record<string, unknown>) => string;
      return tt(w.key, { ...w.values, ...(w.fallback ? { defaultValue: tt(w.fallback) } : {}) });
    },
    [t],
  );
}

/** My time zone: my profile's in this workspace, else the phone's. */
export function useMyZone(fallback = "UTC"): string {
  const dir = useDirectory();
  const meId = useMeId();
  return (meId ? dir.memberById.get(meId)?.timezone : null) || browserTimezone() || fallback;
}

/** "Quando" in words, in the routine's zone (the zone shows only when it isn't mine). */
export function useWhenText(hasEmail = true) {
  const { t, i18n } = useTranslation();
  const orgId = useOrgId();
  const mailboxes = useMailAccounts(orgId, hasEmail).data;
  const myZone = useMyZone();
  const today = toYmd(new Date());
  const language = i18n.language;
  return useMemo(() => routineWhen(t, language, myZone, today, mailboxes), [t, language, myZone, today, mailboxes]);
}

/** Where it delivers, short: "#produto", "na DM com a Infra", "no #produto (thread)", "Drive". */
export function useTargetLabel() {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const channels = useChannels(orgId);
  const dms = useDms(orgId);
  return useCallback(
    (target: RoutineTarget) => {
      if (target.type === "channel") {
        const c = channels.data?.find((x) => x.id === target.channelId);
        return c ? `#${c.name}` : "#";
      }
      // From the chat: "na DM com o Dev", "no #produto (thread)".
      if (target.type === "conversation") {
        const dm = dmOfChannel(dms.data, target.channelId);
        if (dm) return t("routines.inDm", agentGrammar(dm.with.name));
        const c = channels.data?.find((x) => x.id === target.channelId);
        if (!c) return t("routines.inConversation");
        return target.threadId
          ? t("routines.inThread", { channel: c.name })
          : t("routines.inChannel", { channel: c.name });
      }
      // A widget's own routine (ADR 0135): it redoes its widget, with no message.
      if (target.type === "widget") return t("mobile.dashboards.routineTarget");
      return target.type === "dm" ? t("routines.target.dmShort") : t("routines.target.artifactShort");
    },
    [t, channels.data, dms.data],
  );
}

/**
 * A failed write: "Não deu certo", with the server's reason in the person's words when it is a known one, and the
 * error haptic, so a write that didn't take is felt as well as read.
 */
export function useFailed() {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  return useCallback(
    (error: unknown) => {
      errorHaptic();
      const known = knownErrorText(t, error, i18n.language);
      toast({ title: t("mobile.app.failed"), ...(known ? { subtitle: known } : {}), icon: "x" });
    },
    [t, i18n.language, toast],
  );
}

/** Pause, resume, run, stop and the one-tap fixes: one place for the toasts they say (as the web's). */
export function useRoutineControls(r: Routine) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const dir = useDirectory();
  const toast = useToast();
  const failed = useFailed();
  const action = useRoutineAction(orgId);
  const controls = routineControls(r, action, t, {
    say: (text) => toast({ ...toastParts(text), agentId: r.agentId }),
    name: () => dir.nameOf({ type: "agent", id: r.agentId }),
    failed,
    ran: successHaptic,
  });
  return { ...controls, setActive: (active: boolean, undo?: () => void) => controls.setActive(active, { undo }) };
}

/**
 * The routine's "…": Editar, Ver execuções (from the list), Duplicar, Copiar URL do webhook and Apagar (with a
 * confirmation), only what the viewer may do. iOS shows the system's action sheet; Android's alert takes three
 * buttons at most, so there it is the app's own list in a sheet (the screen hosts it: `SheetHostProvider`).
 * `onDeleted`: after Apagar worked (a routine's screen goes back).
 */
export function useRoutineMenu(r: Routine, from: "list" | "screen", onDeleted?: () => void) {
  const { t } = useTranslation();
  const toast = useToast();
  const failed = useFailed();
  const showMenu = useActionMenu();
  const action = useRoutineAction(useOrgId());
  const title = routineTitle(r);
  const remove = () =>
    Alert.alert(
      t("routines.deleteTitle", { name: title }),
      t("common.joinSentences", {
        a: isRunning(r) ? t("routines.deleteBodyRunning") : t("routines.deleteBody"),
        b: t("common.cantUndo"),
      }),
      [
        { text: t("mobile.common.cancel"), style: "cancel" },
        {
          text: t("routines.deleteConfirm"),
          style: "destructive",
          onPress: () =>
            action.mutate(
              { type: "delete", id: r.id },
              {
                onSuccess: () => {
                  successHaptic();
                  toast({ title: t("routines.deleted") });
                  onDeleted?.();
                },
                onError: failed,
              },
            ),
        },
      ],
    );
  const duplicate = () =>
    action.mutate(
      { type: "duplicate", id: r.id, name: t("routines.copyName", { name: r.name }) },
      {
        onSuccess: (copy) => {
          const name = (copy as Routine | undefined)?.name ?? r.name;
          toast({ ...toastParts(t("routines.duplicated", { name })), agentId: r.agentId });
        },
        onError: failed,
      },
    );
  const hookUrl = routineHookUrl(r);
  const copyWebhook = async () => {
    const ok = await copyText(hookUrl ?? "");
    toast(ok ? { title: t("routines.webhookCopied") } : { title: t("mobile.app.failed"), icon: "x" });
  };
  const items: MenuItem[] = [];
  // A widget's routine is changed from its widget (ADR 0135): "Open widget" stands for Edit, and it isn't duplicated.
  const widget = r.target.type === "widget" ? r.target : null;
  if (widget)
    items.push({
      key: "widget",
      icon: "chart",
      label: t("widgets.notice.openWidget"),
      run: () => router.push(widgetHref(widget.widgetId, widget.dashboardId)),
    });
  else if (r.canManage)
    items.push({
      key: "edit",
      icon: "pen",
      label: t("routines.edit"),
      run: () => router.push(editRoutineHref(r.id)),
    });
  // Everyone sees the runs ("Ver execuções" opens the routine's screen).
  if (from === "list")
    items.push({
      key: "runs",
      icon: "list",
      label: t("routines.runs"),
      run: () => router.push(routineHref(r.id)),
    });
  if (r.canManage && !widget)
    items.push({ key: "duplicate", icon: "copy", label: t("routines.duplicate"), run: duplicate });
  if (r.canManage && hookUrl)
    items.push({
      key: "webhook",
      icon: "share",
      label: t("routines.copyWebhook"),
      run: () => void copyWebhook(),
    });
  if (r.canManage) items.push({ key: "delete", icon: "x", label: t("routines.delete"), danger: true, run: remove });
  const open = () => showMenu(title, items);
  return { open, any: items.length > 0, label: t("routines.more", { name: title }) };
}
