import type { Agent } from "@dougbot/client";
import { useAgentBrain } from "@dougbot/client";
import { managesAgent } from "@dougbot/client/lib/audience";
import { effortOf } from "@dougbot/client/lib/brain-advanced";
import { mayChangeAi, mayPickModel } from "@dougbot/client/lib/brain-picker";
import { isAuto, providerLabel } from "@dougbot/client/lib/providers";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import { BrainIcon, cx, Icon, Popover, ProviderLogo } from "@dougbot/ui";
import { lazy, Suspense, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useAgentThinks } from "@/hooks/useAgentThinks";
import "./lab-model-picker.css";

const LazyLabPickerBody = lazy(() => import("./LabModelPickerBody").then((m) => ({ default: m.LabPickerBody })));
const LazyChangeAiDialog = lazy(() =>
  import("@/components/ai/ChangeAiDialog").then((m) => ({ default: m.ChangeAiDialog })),
);

/**
 * The lab's header picker (docs/adr/doug-0045-simple-mode.md, the lab's shape): at rest the maker's logo alone,
 * expanding inline on hover, keyboard focus or while open to show "<model> <effort>" and its chevron, opening the wide
 * dropdown under it on click: on the left the AIs the agent can use as a grid of logos, the account it thinks with and
 * its use; on the right the chosen AI's models, grouped by account. The dropdown body and workspace dialog load on
 * demand when opened.
 */
export function LabModelPickerButton({ agent, className }: { agent: Agent; className?: string }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const thinks = useAgentThinks(agent);
  const mayPick = isRightHand(agent) || mayPickModel(agent, me.user.id, managesAgent(agent));
  const brain = useAgentBrain(org.id, agent.id, mayPick);
  const [open, setOpen] = useState(false);
  const [changing, setChanging] = useState(false);
  // The right hand's workspace AI is changed from here too, by whoever the server lets (`mayChangeAi`).
  const changesWorkspace = isRightHand(agent) && mayChangeAi(agent, me.user.id, managesAgent(agent));
  if (!thinks?.text) return null;
  // `brainLine`'s short line is "<AI> · <model>" (its `beside`). With the maker's logo in front, the pill says the
  // model alone and its effort beside it, "Opus 5.5 Alto" (the owner's reference, 9 December 2026); without a logo
  // it keeps "<AI>/<model>", so the AI is still named. The full line stays in its tip and label.
  const words = pillWords(thinks.short, thinks.mark ? providerLabel(thinks.mark) : null, t("brain.auto.label"));
  const view = brain.data;
  // A Gemini slug's own level is the effort that runs ("Gemini 4 Neon Alto"), never the stored one (`brainLine`).
  const effort =
    thinks.level ??
    (view && !isAuto(view.brain === "model" ? agent.model : view.model) ? effortOf(view.brain, view.effort) : null);
  const effortText = effort ? t(`agentPage.work.brain.efforts.${effort}`) : null;
  const named = [thinks.text, thinks.level ? null : effortText].filter(Boolean).join(" · ");
  const mark = (
    <span className="mpl-trigger__mark" aria-hidden="true">
      {thinks.mark ? <ProviderLogo id={thinks.mark} size="xs" /> : <BrainIcon kind={thinks.kind} size={14} />}
    </span>
  );
  const details = (showChevron: boolean) => (
    <span className="mpl-trigger__track">
      <span className="mpl-trigger__reveal">
        <span className="mpl-trigger__text">{words}</span>
        {effortText && <span className="mpl-trigger__effort">{effortText}</span>}
        {showChevron && <Icon name="chevronDown" size={14} className="mpl-trigger__chevron" />}
      </span>
    </span>
  );
  if (!mayPick)
    return (
      <span className={cx("mpl-trigger", className)} data-readonly="" title={`${named}\n${t("brain.picker.readOnly")}`}>
        {mark}
        {details(false)}
      </span>
    );
  return (
    <>
      {changing && (
        <Suspense fallback={null}>
          <LazyChangeAiDialog agent={agent} onClose={() => setChanging(false)} />
        </Suspense>
      )}
      <Popover
        open={open}
        onOpenChange={setOpen}
        side="bottom"
        align="end"
        sideOffset={8}
        label={t("brain.picker.open", { agent: agent.name })}
        className="mpl"
        trigger={
          <button
            type="button"
            className={cx("mpl-trigger", className)}
            aria-label={`${t("brain.picker.open", { agent: agent.name })}: ${named}`}
            aria-expanded={open}
            title={named}
          >
            {mark}
            {details(true)}
          </button>
        }
      >
        {open &&
          (view ? (
            <Suspense fallback={<div className="mpl__loading" aria-busy="true" />}>
              <LazyLabPickerBody
                agent={agent}
                view={view}
                onClose={() => setOpen(false)}
                onChangeWorkspace={
                  changesWorkspace
                    ? () => {
                        setOpen(false);
                        setChanging(true);
                      }
                    : undefined
                }
              />
            </Suspense>
          ) : (
            <div className="mpl__loading" aria-busy="true" />
          ))}
      </Popover>
    </>
  );
}

/**
 * The pill's words from `brainLine`'s short line ("<AI> · <model>", "Automático · <AI>" or an API model's label).
 * Beside the maker's logo (`maker`, its name) the AI goes unsaid: the model alone ("Opus 5.5"), "Automático", or an
 * API model's label without the maker's name in front ("Claude Sonnet 5.5" reads "Sonnet 5.5"). With no logo the AI
 * stays named, "<AI>/<model>".
 */
export function pillWords(short: string, maker: string | null, auto: string) {
  const [first = short, ...rest] = short.split(" · ");
  if (!maker) return rest.length ? `${first}/${rest.join(" · ")}` : first;
  if (first === auto) return auto;
  if (rest.length) return rest.join(" · ");
  return first.startsWith(`${maker} `) ? first.slice(maker.length + 1) : first;
}
