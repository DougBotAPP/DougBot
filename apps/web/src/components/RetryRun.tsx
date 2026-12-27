import type { Agent, LiveRun } from "@dougbot/client";
import { ApiError, useAgentBrain } from "@dougbot/client";
import { managesAgent } from "@dougbot/client/lib/audience";
import { errorText } from "@dougbot/client/lib/errors";
import { Button } from "@dougbot/ui";
import { useMutation } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import type { BrainTarget } from "@/components/ai/ModelPicker";
import { useOrg } from "@/components/org-context";
import { useAgentThinks } from "@/hooks/useAgentThinks";
import { useToast } from "@/lib/toast";
import { useDismissRun } from "@/realtime/context";

const LazyModelPickerPopover = lazy(() =>
  import("@/components/ai/ModelPicker").then((m) => ({ default: m.ModelPickerPopover })),
);

type Choice = { model?: string; accountId?: string };

/** "Tentar novamente" on a failed turn: a new run retries it (`POST …/runs/{runId}/retry`), and its failure row goes. */
function useRetryRun(runId: string) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const toast = useToast();
  const dismiss = useDismissRun();
  return useMutation({
    mutationFn: (choice: Choice) => api.agents.retryRun(org.id, runId, choice),
    onSuccess: () => dismiss(runId),
    onError: (err) => {
      // Already retried (by someone else, or before a reload): the row has no job left.
      if (err instanceof ApiError && err.status === 409 && err.code === "run.not_retryable") dismiss(runId);
      toast.show(errorText(t, err), "error");
    },
  });
}

/**
 * The failed turn's way back: "Tentar novamente" on the same AI, and for the agent's owner or managers "Tentar em outro
 * modelo", the agent's own picker whose pick retries the run on that model or account, never saving it on the agent.
 */
export function RetryRunActions({ run, agent }: { run: LiveRun; agent: Agent | undefined }) {
  const { t } = useTranslation();
  const { me } = useOrg();
  const retry = useRetryRun(run.runId);
  const mayChoose = Boolean(agent && (agent.ownerUserId === me.user.id || managesAgent(agent)));
  return (
    <span className="ac-msg__retry">
      <Button
        size="sm"
        variant="default"
        icon="refresh"
        loading={retry.isPending}
        disabled={retry.isPending}
        onClick={() => retry.mutate({})}
      >
        {t("channel.retry")}
      </Button>
      {agent && mayChoose && <RetryOtherModel agent={agent} retry={(c) => retry.mutateAsync(c)} />}
    </span>
  );
}

function RetryOtherModel({ agent, retry }: { agent: Agent; retry: (choice: Choice) => Promise<unknown> }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const brain = useAgentBrain(org.id, agent.id);
  const thinks = useAgentThinks(agent);
  const [loaded, setLoaded] = useState(false);
  if (!brain.data) return null;
  if (!loaded) {
    return (
      <Button size="sm" variant="ghost" icon="sparkle" aria-expanded={false} onClick={() => setLoaded(true)}>
        {t("channel.retryOther")}
      </Button>
    );
  }
  const target: BrainTarget = {
    view: brain.data,
    apiModel: agent.model,
    // The same kind of AI: a retry changes the model or the account, never the brain.
    kinds: [brain.data.brain],
    thinks: thinks?.text ? thinks : null,
    once: true,
    apply: async (pick, model) => {
      const chosen = model ?? pick?.model ?? undefined;
      const account = pick?.account ?? undefined;
      await retry({ ...(chosen ? { model: chosen } : {}), ...(account ? { accountId: account } : {}) });
    },
    saved: (model) => t("channel.retryWith", { model }),
  };
  return (
    <Suspense
      fallback={
        <Button size="sm" variant="ghost" icon="sparkle" loading>
          {t("channel.retryOther")}
        </Button>
      }
    >
      <LoadedRetryPicker agent={agent} target={target} label={t("channel.retryOther")} />
    </Suspense>
  );
}

/** Mounts the lazy picker popover and opens it once on arrival so the first click opens in one step. */
function LoadedRetryPicker({ agent, target, label }: { agent: Agent; target: BrainTarget; label: string }) {
  const hostRef = useRef<HTMLSpanElement>(null);
  const openedRef = useRef(false);
  useEffect(() => {
    if (openedRef.current) return;
    const btn = hostRef.current?.querySelector<HTMLButtonElement>("button");
    if (!btn || btn.getAttribute("aria-expanded") === "true") return;
    openedRef.current = true;
    btn.click();
  }, []);
  return (
    <span ref={hostRef} style={{ display: "contents" }}>
      <LazyModelPickerPopover
        agent={agent}
        target={target}
        trigger={(open) => (
          <Button size="sm" variant="ghost" icon="sparkle" aria-expanded={open}>
            {label}
          </Button>
        )}
      />
    </span>
  );
}
