import type { Agent, Mission, MissionAiView, RoutineBrainInput } from "@dougbot/client";
import { keys, useMissionAi, useModels, useSetMissionExecutor } from "@dougbot/client";
import { agentThinks } from "@dougbot/client/lib/brain";
import { effortOf } from "@dougbot/client/lib/brain-advanced";
import { draftedBrain, pickedInto } from "@dougbot/client/lib/brain-draft";
import { errorText } from "@dougbot/client/lib/errors";
import { executorName, programmerMark } from "@dougbot/client/lib/missions";
import { isAuto, providerLabel } from "@dougbot/client/lib/providers";
import { BrainIcon, Icon, Popover, ProviderLogo } from "@dougbot/ui";
import { useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { lazy, Suspense, useState } from "react";
import { useTranslation } from "react-i18next";
import { brainModelLabel } from "@/components/AgentBrain";
import { pillWords } from "@/components/ai/LabModelPicker";
import type { BrainTarget } from "@/components/ai/ModelPicker";
import { useConnectAi } from "@/components/ConnectAi";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import "./mission-ai-picker.css";

const LazyLabPickerBody = lazy(() =>
  import("@/components/ai/LabModelPickerBody").then((m) => ({ default: m.LabPickerBody })),
);

/**
 * "Quem programa" (docs/adr/doug-0217-dev-area.md): every AI the lead can program with, each plan and account
 * connected and each API key, its models and its effort, in the picker the conversations have. It reads as a field: the
 * AI's logo and name, then the model and the effort. The pick is the request's alone, the agent's own AI stays.
 */
export function MissionAiPicker({
  agent,
  missionId,
  draft,
  onChange,
  onClosed,
  size,
  disabled = false,
}: {
  agent: Agent;
  /** The mission that exists already; none: a new one. */
  missionId?: string;
  draft: RoutineBrainInput | null;
  onChange: (next: RoutineBrainInput) => void;
  /** The card closed: where a pick is saved at once, both choices (the model, its effort) go in one save. */
  onClosed?: () => void;
  size?: "sm";
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const qc = useQueryClient();
  const connect = useConnectAi();
  const models = useModels();
  const [open, setOpen] = useState(false);
  const read = useMissionAi(org.id, agent.id, missionId);
  const all = models.data?.models ?? [];
  const now = read.data ? draftedBrain(read.data, read.data.apiModel, draft) : null;
  const label = t("missions.new.who");
  const face = now ? programmerFace(t, agent, now, all) : null;
  const change = (next: boolean) => {
    setOpen(next);
    if (!next) onClosed?.();
  };
  const target: BrainTarget | null = now && {
    view: now.view,
    apiModel: now.apiModel,
    thinks: face?.thinks ?? null,
    apply: async (pick, model) => onChange(pickedInto(now.view, draft, pick, model)),
    saved: (model) => model,
    quiet: true,
  };
  return (
    <span className={size === "sm" ? "ac-select ac-select--sm mi-ai" : "ac-select mi-ai"}>
      <Popover
        open={open}
        onOpenChange={change}
        side="bottom"
        align="start"
        sideOffset={4}
        label={label}
        className="mpl"
        trigger={
          <button
            type="button"
            className="ac-select__trigger"
            disabled={disabled || !target}
            aria-busy={read.isPending || undefined}
            aria-expanded={open}
            aria-label={face ? `${label}: ${[face.name, face.detail].filter(Boolean).join(", ")}` : label}
          >
            <span className="ac-select__value">
              <span>
                {face ? (
                  <>
                    <span className="ac-select__lead">
                      {face.mark ? <ProviderLogo id={face.mark} size="xs" /> : <BrainIcon kind="agent" size={16} />}
                    </span>
                    <span className="ac-select__text">
                      {face.name}
                      {face.detail && <span className="mi-ai__detail">{face.detail}</span>}
                    </span>
                  </>
                ) : (
                  <span className="ac-select__text">{read.isError ? t("brain.auto.label") : "…"}</span>
                )}
              </span>
            </span>
            <Icon name="chevronDown" size={16} className="ac-select__chev" />
          </button>
        }
      >
        {open && target && (
          <Suspense fallback={<div className="mpl__loading" aria-busy="true" />}>
            <LazyLabPickerBody
              agent={agent}
              view={target.view}
              target={target}
              onConnect={() =>
                connect?.open({
                  overDraft: true,
                  onConnected: () => void qc.invalidateQueries({ queryKey: keys.missions(org.id) }),
                })
              }
              onClose={() => change(false)}
            />
          </Suspense>
        )}
      </Popover>
    </span>
  );
}

/** What the field says: the AI by the name people know ("Claude Code"), then its model and effort ("Opus 5.5 · Alto"). */
function programmerFace(
  t: TFunction,
  agent: Agent,
  { view, apiModel }: { view: MissionAiView; apiModel: string },
  models: Parameters<typeof agentThinks>[2]["models"],
) {
  const provider = view.accounts.find((a) => a.id === view.account)?.provider ?? null;
  const shown = view.brain === "model" ? null : (view.model ?? view.effectiveModel);
  const option = view.options.find((o) => o.kind === view.brain);
  const label = shown && !isAuto(shown) ? brainModelLabel(option, shown) : shown;
  const thinks = agentThinks(
    t,
    {
      id: agent.id,
      brain:
        view.brain === "model"
          ? { kind: "model", model: null, ...(agent.brain?.maker ? { maker: agent.brain.maker } : {}) }
          : { kind: view.brain, model: label, provider },
      model: apiModel,
    } as Parameters<typeof agentThinks>[1],
    { models: models ?? [] },
  );
  const ai = { brain: view.brain, model: view.model, provider: view.brain === "model" ? thinks.mark : provider };
  const mark = programmerMark(ai);
  const name = executorName("agent", agent.name, ai);
  const model = pillWords(thinks.short, mark ? providerLabel(mark) : null, t("brain.auto.label"));
  const effort = view.brain === "model" || isAuto(shown) ? null : (thinks.level ?? effortOf(view.brain, view.effort));
  const detail = [model === name ? null : model, effort ? t(`agentPage.work.brain.efforts.${effort}`) : null]
    .filter(Boolean)
    .join(" · ");
  return { thinks, mark, name, detail };
}

/** The same on a mission that exists, before Start: what was picked is saved when the card closes, and planning restarts. */
export function MissionAiSwitch({
  mission,
  agent,
  size,
  disabled = false,
  onSwitched,
}: {
  mission: Mission;
  agent: Agent;
  size?: "sm";
  disabled?: boolean;
  /** Who programs now, by name. */
  onSwitched: (name: string) => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const switchTo = useSetMissionExecutor(org.id);
  const [draft, setDraft] = useState<RoutineBrainInput | null>(null);
  const save = () => {
    if (!draft) return;
    switchTo.mutate(
      { missionId: mission.id, ai: draft },
      {
        onSuccess: (m) => onSwitched(executorName(m.executor, agent.name, m.ai)),
        onError: (error) => toast.show(errorText(t, error), "error"),
        onSettled: () => setDraft(null),
      },
    );
  };
  return (
    <MissionAiPicker
      agent={agent}
      missionId={mission.id}
      draft={draft}
      onChange={setDraft}
      onClosed={save}
      {...(size ? { size } : {})}
      disabled={disabled || switchTo.isPending}
    />
  );
}
