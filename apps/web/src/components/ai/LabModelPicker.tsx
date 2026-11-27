import type { Agent, AgentBrain } from "@dougbot/client";
import { useAgentBrain } from "@dougbot/client";
import { managesAgent } from "@dougbot/client/lib/audience";
import { type EffortLevel, effortLevelsOf, effortOf } from "@dougbot/client/lib/brain-advanced";
import { mayPickModel, modelPickerModels, type PickerAccount } from "@dougbot/client/lib/brain-picker";
import { planMeterText } from "@dougbot/client/lib/plan-usage";
import { isAuto, providerLabel } from "@dougbot/client/lib/providers";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import { BrainIcon, cx, Icon, Input, Popover, ProviderLogo, planLevel, planLine, Select, UsageRing } from "@dougbot/ui";
import { type KeyboardEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { useConnectAi } from "@/components/ConnectAi";
import { useOrg } from "@/components/org-context";
import { useAgentThinks } from "@/hooks/useAgentThinks";
import { usePicker } from "./ModelPicker";
import "./lab-model-picker.css";

/**
 * The lab's header picker (docs/adr/doug-0045-simple-mode.md, the lab's shape): one pill saying "<AI>/<model> ·
 * <effort>", opening a two-column card under it, the AIs the agent can use as a strip of logos on the left and the
 * chosen one's models on the right, grouped by account, with the effort under them. A pick saves at once
 * (`usePicker`, the same save and Desfazer as every picker). Whoever can't change the agent reads the same pill,
 * with nothing to press and why in its tip.
 */
export function LabModelPickerButton({ agent, className }: { agent: Agent; className?: string }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const thinks = useAgentThinks(agent);
  const mayPick = mayPickModel(agent, me.user.id, managesAgent(agent));
  const brain = useAgentBrain(org.id, agent.id, mayPick);
  const [open, setOpen] = useState(false);
  if (!thinks?.text) return null;
  // `brainLine`'s short line is "<AI> · <model>" (its `beside`): the lab writes it "<AI>/<model>".
  const [ai, ...rest] = thinks.short.split(" · ");
  const words = rest.length ? `${ai}/${rest.join(" · ")}` : (ai ?? thinks.short);
  const view = brain.data;
  const effort =
    view && !isAuto(view.brain === "model" ? agent.model : view.model) ? effortOf(view.brain, view.effort) : null;
  const effortText = effort ? t(`agentPage.work.brain.efforts.${effort}`) : null;
  const named = [thinks.text, effortText].filter(Boolean).join(" · ");
  const face = (
    <>
      {thinks.mark ? <ProviderLogo id={thinks.mark} size="xs" /> : <BrainIcon kind={thinks.kind} size={14} />}
      <span className="mpl-trigger__text">{words}</span>
      {effortText && <span className="mpl-trigger__effort">· {effortText}</span>}
    </>
  );
  if (!mayPick)
    return (
      <span
        className={cx("mpl-trigger", className)}
        data-readonly=""
        title={isRightHand(agent) ? named : `${named}\n${t("brain.picker.readOnly")}`}
      >
        {face}
      </span>
    );
  return (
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
          {face}
          <Icon name={open ? "chevronUp" : "chevronDown"} size={14} className="mpl-trigger__chevron" />
        </button>
      }
    >
      {open &&
        (view ? (
          <LabPickerBody agent={agent} view={view} onClose={() => setOpen(false)} />
        ) : (
          <div className="mpl__loading" aria-busy="true" />
        ))}
    </Popover>
  );
}

/** Up and down (and left and right) move focus along `selector` inside the list the key was pressed in. */
function moveAlong(e: KeyboardEvent<HTMLElement>, selector: string, keys: readonly string[]) {
  const step = e.key === keys[0] ? -1 : e.key === keys[1] ? 1 : 0;
  if (!step) return null;
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>(selector)].filter((x) => !x.hasAttribute("disabled"));
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next = items[(at + step + items.length) % items.length];
  if (!next) return null;
  e.preventDefault();
  next.focus();
  return next;
}

function LabPickerBody({ agent, view, onClose }: { agent: Agent; view: AgentBrain; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const connect = useConnectAi();
  const { tiles, choices, apiModel, busy, effort, pick, setEffort } = usePicker(agent, view, onClose);
  const [tileKey, setTileKey] = useState(() => (tiles.find((x) => x.current) ?? tiles[0])?.key);
  const tile = tiles.find((x) => x.key === tileKey) ?? tiles[0];
  const [q, setQ] = useState("");
  const meterText = planMeterText(t, i18n.language);

  // One group per account of a plan (its name as the heading), one for an API provider's key.
  const groups = !tile
    ? []
    : (tile.kind === "model"
        ? [{ key: "key", name: providerLabel(tile.provider ?? ""), account: undefined as PickerAccount | undefined }]
        : tile.accounts.map((a) => ({ key: a.id ?? "own", name: a.label, account: a as PickerAccount | undefined }))
      ).map((g) => ({
        ...g,
        rows: modelPickerModels(t, i18n.language, view, tile, g.account, choices, apiModel),
      }));
  const needle = q.trim().toLowerCase();
  const shown = groups
    .map((g) => ({ ...g, rows: needle ? g.rows.filter((r) => r.label.toLowerCase().includes(needle)) : g.rows }))
    .filter((g) => g.rows.length);
  const checked = groups.flatMap((g) => g.rows).find((r) => r.checked);
  const effortOn = Boolean(tile?.current && checked && !checked.auto);
  // Under the AI's name: the use of the account it thinks with (or would take), as the plan reports it.
  const inUse = tile?.accounts.find((a) => (a.id ?? null) === (view.account ?? null)) ?? tile?.accounts[0];
  const meter = inUse?.usage ? planLine(inUse.usage, meterText) : null;
  const sub = meter?.line ? [meter.line, meter.alert].filter(Boolean).join(" · ") : null;

  return (
    <div className="mpl__body" aria-busy={busy || undefined}>
      <div className="mpl__rail">
        <div
          className="mpl__tabs"
          role="tablist"
          aria-orientation="vertical"
          aria-label={t("brain.picker.open", { agent: agent.name })}
          onKeyDown={(e) => {
            const to = moveAlong(e, '[role="tab"]', ["ArrowUp", "ArrowDown"]);
            if (to?.dataset.key) {
              setTileKey(to.dataset.key);
              setQ("");
            }
          }}
        >
          {tiles.map((x) => {
            const of = x.key === tile?.key ? inUse : x.accounts[0];
            const line = of?.usage ? planLine(of.usage, meterText) : null;
            const used = line?.top?.used;
            return (
              <button
                key={x.key}
                type="button"
                role="tab"
                data-key={x.key}
                className="mpl__tab"
                aria-selected={x.key === tile?.key}
                tabIndex={x.key === tile?.key ? 0 : -1}
                aria-label={line?.line ? `${x.name}, ${line.line}` : x.name}
                title={x.name}
                onClick={() => {
                  setTileKey(x.key);
                  setQ("");
                }}
              >
                <ProviderLogo id={x.mark} size="sm" />
                {used !== undefined && <UsageRing used={used} level={planLevel(used, line?.state === "limited")} />}
              </button>
            );
          })}
        </div>
        {connect && (
          <button
            type="button"
            className="mpl__tab mpl__add"
            aria-label={t("brain.picker.connect")}
            title={t("brain.picker.connect")}
            onClick={() => {
              onClose();
              connect.open({ agentId: agent.id, chat: true });
            }}
          >
            <Icon name="plus" size={18} />
          </button>
        )}
      </div>
      <div className="mpl__panel" role="tabpanel" aria-label={tile?.name}>
        {tile && (
          <div className="mpl__head">
            <b className="mpl__title">{tile.name}</b>
            {sub && (
              <span className="mpl__sub" data-state={meter?.state} title={meter?.title}>
                {sub}
              </span>
            )}
          </div>
        )}
        <Input
          className="mpl__search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t("brain.picker.search")}
          aria-label={t("brain.picker.search")}
          onKeyDown={(e) => {
            if (e.key !== "ArrowDown") return;
            e.preventDefault();
            e.currentTarget.closest(".mpl__panel")?.querySelector<HTMLElement>('[role="option"]')?.focus();
          }}
        />
        <div
          className="mpl__models"
          role="listbox"
          aria-label={tile?.name ?? ""}
          onKeyDown={(e) => void moveAlong(e, '[role="option"]', ["ArrowUp", "ArrowDown"])}
        >
          {shown.map((g) => (
            // biome-ignore lint/a11y/useSemanticElements: a group of options inside the listbox, not a fieldset.
            <div key={g.key} className="mpl__group" role="group" aria-label={g.name}>
              <div className="mpl__group-name" aria-hidden="true">
                {g.name}
              </div>
              {g.rows.map((r) => (
                <button
                  key={r.value}
                  type="button"
                  role="option"
                  aria-selected={r.checked}
                  className="mpl__model"
                  data-refused={r.refused || undefined}
                  disabled={busy}
                  title={r.refused ? t("brain.picker.refused") : r.auto ? r.sub : undefined}
                  onClick={() => tile && void pick(tile, g.account, r)}
                >
                  <span className="mpl__check" aria-hidden="true">
                    {r.checked && (
                      <svg viewBox="0 0 20 20" aria-hidden="true">
                        <circle cx="10" cy="10" r="9" />
                        <path d="m6 10.2 2.7 2.7L14 7.6" />
                      </svg>
                    )}
                  </span>
                  <span className="mpl__model-name">{r.label}</span>
                </button>
              ))}
            </div>
          ))}
        </div>
        {effortOn && tile && (
          <div className="mpl__foot">
            <span className="mpl__foot-label">{t("agentPage.work.brain.effort")}</span>
            <Select<EffortLevel>
              size="sm"
              align="end"
              className="mpl__effort"
              aria-label={t("agentPage.work.brain.effort")}
              value={effort ?? undefined}
              placeholder={t("agentPage.work.brain.efforts.none")}
              onValueChange={(e) => void setEffort(tile, e)}
              options={effortLevelsOf(tile.kind).map((e) => ({
                value: e,
                label: t(`agentPage.work.brain.efforts.${e}`),
              }))}
            />
          </div>
        )}
      </div>
    </div>
  );
}
