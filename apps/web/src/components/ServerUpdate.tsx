import {
  catchUpWorkspace,
  instanceQuery,
  keys,
  type ServerUpdate,
  type ServerUpdateNotice,
  useRequestServerUpdate,
  useServerUpdate,
} from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { CLOUD_SERVER, originOf } from "@dougbot/client/lib/server";
import {
  canOneClickServerUpdate,
  isServerUpdateBusy,
  latestLabel,
  resolveServerUpdatePhase,
  type ServerUpdatePhase,
  versionLabel,
} from "@dougbot/client/lib/server-outdated";
import { Alert, Button, Dialog, DialogBody, DialogFooter, GroupHeading, Spinner } from "@dougbot/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { checkAppVersion } from "@/lib/app-version";
import { useToast } from "@/lib/toast";
import { useRealtimeConnection } from "@/realtime/live-context";
import { CommandBlock } from "./machine-bits";

/**
 * What the owner runs once in DougBot's folder on the server to turn the button on (`/install/doug-update.sh`). The
 * download too under `sudo`: an install made as the administrator keeps its folder (`/opt/dougbot`) to root.
 */
export function updaterCommand(serverOrigin?: string | null): string {
  const base = originOf(serverOrigin ?? "") ?? CLOUD_SERVER;
  return `sudo curl -fsSL ${base}/install/doug-update.sh -o doug-update.sh && sudo sh doug-update.sh install`;
}

const short = (commit: string | null) => (commit ? commit.slice(0, 7) : "");

/** The button shows while there is something to install or an update to follow. */
export const updateShown = (u: ServerUpdate | null | undefined): u is ServerUpdate =>
  Boolean(u && (u.available || u.state === "requested" || u.state === "updating" || u.state === "failed"));

interface ServerUpdateFlowState {
  watching: boolean;
  startedFromCommit: string | null;
  completed: boolean;
  reconnected: boolean;
}

const initialFlow = (): ServerUpdateFlowState => ({
  watching: false,
  startedFromCommit: null,
  completed: false,
  reconnected: false,
});

function createServerUpdateFlowStore() {
  let state: ServerUpdateFlowState = initialFlow();
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
  };
  const set = (next: ServerUpdateFlowState) => {
    state = next;
    emit();
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get: () => state,
    start(fromCommit: string | null) {
      if (state.watching && !state.completed) return;
      set({
        watching: true,
        startedFromCommit: fromCommit,
        completed: false,
        reconnected: false,
      });
    },
    stopWatching() {
      if (!state.watching) return;
      set({ ...state, watching: false });
    },
    markReconnected() {
      if (state.reconnected && state.completed) return;
      set({ ...state, watching: false, completed: true, reconnected: true });
    },
    dismissCompleted() {
      if (!state.completed) return;
      set({ ...state, completed: false });
    },
    reset() {
      set(initialFlow());
    },
  };
}

export const serverUpdateFlow = createServerUpdateFlowStore();

/** Test hook: clear in-memory server update session tracking. */
export function resetServerUpdateFlow() {
  serverUpdateFlow.reset();
}

const defaultReload = () => window.location.reload();

/**
 * Shared client controller for one-click self-hosted server updates across the top banner and sidebar button:
 * tracks progress through `requested` -> `updating` -> `reconnecting` -> `done` / `failed`, and automatically
 * reconnects realtime and refreshes queries once the updated server answers back.
 */
export function useServerUpdateFlow(options: { reload?: () => void } = {}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const toast = useToast();
  const connection = useRealtimeConnection();
  const query = useServerUpdate();
  const ask = useRequestServerUpdate();
  const flow = useSyncExternalStore(serverUpdateFlow.subscribe, serverUpdateFlow.get, serverUpdateFlow.get);
  const reload = options.reload ?? defaultReload;

  const update = query.data ?? null;
  const updateState = update?.state;
  const updateCurrent = update?.current ?? null;

  // Observe updates already in flight (e.g. triggered from Android or another window).
  useEffect(() => {
    if (updateState === "requested" || updateState === "updating") {
      serverUpdateFlow.start(updateCurrent);
    }
  }, [updateState, updateCurrent]);

  const rawPhase: ServerUpdatePhase = resolveServerUpdatePhase({
    update,
    watching: flow.watching,
    startedFromCommit: flow.startedFromCommit,
    pollError: query.isError,
    requestPending: ask.isPending,
    requestError: ask.isError,
  });
  const phase: ServerUpdatePhase = flow.completed && rawPhase === "idle" ? "done" : rawPhase;

  // Clear watching flag if the updater rolled back so a retry starts cleanly.
  useEffect(() => {
    if (rawPhase === "failed" && flow.watching) {
      serverUpdateFlow.stopWatching();
    }
  }, [rawPhase, flow.watching]);

  // Automatic reconnection and cache refresh once the updated server comes back online.
  useEffect(() => {
    if (rawPhase !== "done" || flow.reconnected) return;
    serverUpdateFlow.markReconnected();
    connection?.reconnectNow();
    void qc.invalidateQueries({ queryKey: keys.me });
    void qc.invalidateQueries({ queryKey: keys.instance });
    void qc.invalidateQueries({ queryKey: keys.health });
    void catchUpWorkspace(qc, true);
    void checkAppVersion();
    toast.show(t("serverUpdate.done"), "info", {
      label: t("common.reload"),
      run: reload,
    });
  }, [rawPhase, flow.reconnected, connection, qc, toast, t, reload]);

  const trigger = () => {
    if (!update?.updater || !update.available || ask.isPending) return;
    ask.reset();
    serverUpdateFlow.start(update.current);
    ask.mutate(undefined, {
      onSuccess: (next) => {
        if (!isServerUpdateBusy(next)) serverUpdateFlow.stopWatching();
      },
      onError: () => {
        serverUpdateFlow.stopWatching();
      },
    });
  };

  const busy = phase === "requested" || phase === "updating" || phase === "reconnecting";
  const canOneClick = canOneClickServerUpdate(update);

  return {
    update,
    phase,
    busy,
    canOneClick,
    completed: flow.completed,
    dismissCompleted: () => serverUpdateFlow.dismissCompleted(),
    ask,
    trigger,
    reload,
  };
}

/**
 * The owner's update button (docs/adr/doug-0063-update-from-the-app.md): at the sidebar's foot when a newer DougBot is
 * published, opening what it brings and "Atualizar agora". Nothing for anyone else (the server answers 404).
 */
export function ServerUpdateButton({ className }: { className?: string }) {
  const { t } = useTranslation();
  const flow = useServerUpdateFlow();
  const [open, setOpen] = useState(false);
  const { update, phase } = flow;
  if (!update) return null;
  if (!updateShown(update) && !open && phase !== "done" && phase !== "reconnecting") return null;
  return (
    <>
      <Button
        variant="ghost"
        iconOnly
        icon="update"
        className={className}
        data-state={phase === "reconnecting" ? "updating" : phase}
        aria-label={t("serverUpdate.title")}
        title={t("serverUpdate.title")}
        onClick={() => setOpen(true)}
      />
      <ServerUpdateDialog open={open} onClose={() => setOpen(false)} update={update} />
    </>
  );
}

export function ServerUpdateDialog({
  open,
  onClose,
  update,
  notice,
  reload = defaultReload,
}: {
  open: boolean;
  onClose: () => void;
  update: ServerUpdate;
  notice?: ServerUpdateNotice | null;
  reload?: () => void;
}) {
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  if (!mounted) return null;
  return <ServerUpdateDialogOpen open={open} onClose={onClose} update={update} notice={notice} reload={reload} />;
}

function ServerUpdateDialogOpen({
  open,
  onClose,
  update,
  notice,
  reload = defaultReload,
}: {
  open: boolean;
  onClose: () => void;
  update: ServerUpdate;
  notice?: ServerUpdateNotice | null;
  reload?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const flow = useServerUpdateFlow({ reload });
  const instance = useQuery(instanceQuery(useApi())).data;
  const command = updaterCommand(instance?.url ?? (typeof window === "undefined" ? null : window.location.origin));
  const currentUpdate = flow.update ?? update;
  const phase = flow.phase;
  const busy = flow.busy;
  const from = (notice ? versionLabel(notice.current) : null) ?? short(currentUpdate.current);
  const to = notice ? latestLabel(notice, i18n.language) : short(currentUpdate.latest);
  const version = from ? t("serverUpdate.from", { from, to }) : t("serverUpdate.to", { to });
  const notes = notice && notice.notes.length > 0 ? notice.notes : currentUpdate.changes;
  const stateLine =
    phase === "requested"
      ? t("serverUpdate.requested")
      : phase === "updating"
        ? t("serverUpdate.updating")
        : phase === "reconnecting"
          ? t("channel.serverReconnecting")
          : null;
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={t("serverUpdate.title")}
      subtitle={to ? version : undefined}
      description={t("serverUpdate.what")}
      closeLabel={t("common.close")}
      width={440}
    >
      <DialogBody className="server-update">
        {stateLine && (
          <div className="ac-alert ac-alert--neutral ac-iconline" role="status" aria-live="polite">
            <Spinner size={16} />
            <span>{stateLine}</span>
          </div>
        )}
        {phase === "done" && (
          <Alert tone="neutral" icon="check">
            {t("serverUpdate.done")}
          </Alert>
        )}
        {phase === "failed" && !flow.ask.error && <Alert>{t("serverUpdate.failed")}</Alert>}
        {flow.ask.error && <Alert>{errorText(t, flow.ask.error)}</Alert>}
        {notes.length > 0 && phase !== "done" && (
          <section className="server-update__changes">
            <GroupHeading title={t("serverUpdate.changes")} level={3} />
            <ul>
              {notes.map((line, i) => (
                // Commit subjects repeat across merges at times: the place keeps the key unique.
                // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list read once
                <li key={i}>{line}</li>
              ))}
            </ul>
          </section>
        )}
        {!currentUpdate.updater && phase !== "done" && (
          <section className="server-update__setup">
            <p>{t("serverUpdate.setup")}</p>
            <CommandBlock command={command} labelled />
          </section>
        )}
      </DialogBody>
      <DialogFooter>
        <Button type="button" onClick={onClose}>
          {phase === "idle" && currentUpdate.updater && currentUpdate.available
            ? t("common.cancel")
            : t("common.close")}
        </Button>
        {phase === "done" ? (
          <Button type="button" variant="primary" icon="refresh" onClick={reload}>
            {t("common.reload")}
          </Button>
        ) : (
          <Button
            type="button"
            variant="primary"
            icon="update"
            disabled={!currentUpdate.updater || !currentUpdate.available || busy || flow.ask.isPending}
            loading={busy || flow.ask.isPending}
            onClick={flow.trigger}
          >
            {t("serverUpdate.now")}
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  );
}
