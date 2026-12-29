import { DOUG_CENTRAL_TARGETS_MAX as MAX_DISPATCH } from "@dougbot/ui/doug-central";
import type { TFunction } from "i18next";
import { useEffect, useMemo, useState } from "react";
import { ApiError } from "../api/http";
import { useDispatchDougCentral, useDougCentralRoute } from "../doug-central/queries";
import {
  type DougCentralRoute,
  type DougCentralSendResult,
  type DougCentralWorkspace,
  routeSelection,
  talkableWorkspaces,
} from "./doug-central";
import { type DougCentralTarget, dougCentralClientId, targetOrgIds } from "./doug-central-view";
import { errorText } from "./errors";

export { MAX_DISPATCH };
export interface DispatchShown {
  body: string;
  results: DougCentralSendResult[];
}

export interface PendingSend {
  body: string;
  clientId: string;
  route: DougCentralRoute | null;
  picked: string[];
}

export const codeText = (t: TFunction, code: string, locale: string) =>
  errorText(t, new ApiError(400, code, ""), locale);

/** A refresh may remove recipients, never add or reorder them. Keep the same id for retries. */
export function currentSend(draft: PendingSend | null, open: readonly Pick<DougCentralWorkspace, "orgId">[]) {
  if (!draft?.picked.length) return draft;
  const available = new Set(open.map((w) => w.orgId));
  const picked = draft.picked.filter((id) => available.delete(id));
  return picked.length === draft.picked.length ? draft : { ...draft, picked };
}

export function useCentralCommand<W extends DougCentralWorkspace>(
  t: TFunction,
  workspaces: W[],
  actions: {
    sent: (shown: DispatchShown) => void;
    failed: (error: unknown, body: string) => void;
    unavailable: () => void;
    trim?: boolean;
    restore?: (text: string) => void;
    start?: () => void;
  },
) {
  const [target, setTarget] = useState<DougCentralTarget>({ mode: "auto" });
  const [draft, setDraft] = useState<PendingSend | null>(null);
  const route = useDougCentralRoute();
  const dispatch = useDispatchDougCentral();
  const busy = dispatch.isPending || route.isPending;
  const open = useMemo(() => talkableWorkspaces(workspaces), [workspaces]);
  const one = target.mode === "one" ? workspaces.find((w) => w.orgId === target.orgId) : undefined;
  const pending = useMemo(() => currentSend(draft, open), [draft, open]);
  // A removed choice must stay off even if its workspace becomes available again.
  useEffect(() => {
    if (pending !== draft) setDraft((d) => (d === draft ? pending : d));
  }, [pending, draft]);
  const send = (orgIds: string[], body: string, clientId: string) =>
    dispatch.mutate(
      { orgIds, body, clientId },
      {
        onSuccess: (results) => {
          setDraft(null);
          actions.sent({ body, results });
        },
        onError: (error) => actions.failed(error, body),
      },
    );
  const onSend = (text: string) => {
    const body = actions.trim ? text.trim() : text;
    if (!body.trim() || busy) {
      if (body) actions.restore?.(text);
      return;
    }
    actions.start?.();
    const clientId = dougCentralClientId();
    if (target.mode === "auto") {
      route.mutate(body, {
        onSuccess: (suggested) =>
          setDraft({ body, clientId, route: suggested, picked: routeSelection(suggested, workspaces) }),
        onError: () => setDraft({ body, clientId, route: null, picked: [] }),
      });
      return;
    }
    const ids = targetOrgIds(target, workspaces);
    if (target.mode !== "one") setDraft({ body, clientId, route: null, picked: ids });
    else if (ids.length === 1) send(ids, body, clientId);
    else {
      actions.unavailable();
      actions.restore?.(text);
    }
  };
  const chip =
    target.mode === "auto"
      ? t("dougCentral.composer.auto")
      : target.mode === "all"
        ? t("dougCentral.composer.all")
        : target.mode === "one"
          ? (one?.name ?? t("dougCentral.composer.auto"))
          : target.orgIds.length
            ? t("dougCentral.composer.severalCount", { count: target.orgIds.length })
            : t("dougCentral.composer.several");
  const confirm = {
    pending,
    workspaces,
    sending: dispatch.isPending,
    onChange: (picked: string[]) => {
      if (pending) setDraft({ ...pending, picked });
    },
    onCancel: () => {
      if (pending) actions.restore?.(pending.body);
      setDraft(null);
    },
    onConfirm: () => {
      if (!pending || busy) return;
      const ids = pending.picked;
      if (!ids.length || ids.length > MAX_DISPATCH) return;
      if (target.mode === "several") setTarget({ mode: "several", orgIds: ids });
      send(ids, pending.body, pending.clientId);
    },
  };
  return { target, setTarget, one, open, chip, busy, onSend, confirm };
}

export type SendConfirmation = ReturnType<typeof useCentralCommand>["confirm"];
export function confirmationView({ picked: ids, route }: PendingSend, change: SendConfirmation["onChange"]) {
  const picked = new Set(ids);
  return {
    picked,
    reasons: new Map(route?.candidates.map((c) => [c.orgId, c.reasons])),
    tooMany: picked.size > MAX_DISPATCH,
    suggested: route && route.mode !== "none",
    toggle: (orgId: string) => change(picked.has(orgId) ? ids.filter((id) => id !== orgId) : [...ids, orgId]),
  };
}
