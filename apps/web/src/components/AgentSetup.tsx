import type { Agent, AgentSetupStep } from "@dougbot/client";
import {
  keys,
  useAgentAccess,
  useAgentDetail,
  useAiStatus,
  useApi,
  useCatalog,
  useCloseSetup,
  useConfirmSetup,
  useCredentials,
  useModels,
  usePlatformKey,
  useUpdateAgent,
} from "@dougbot/client";
import {
  type AccessResource,
  asksAt,
  type Level,
  type LevelState,
  leavesGmailOut,
  levelOf,
  resourcesOf,
} from "@dougbot/client/lib/access-levels";
import { channelsAfter } from "@dougbot/client/lib/agent-edit";
import { editsAgent, managesAgent } from "@dougbot/client/lib/audience";
import { channelTitle } from "@dougbot/client/lib/channel-name";
import { errorText } from "@dougbot/client/lib/errors";
import { formatTime, NAMES_SHOWN, namesText, roleInSentence } from "@dougbot/client/lib/format";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import { aiStateOf } from "@dougbot/client/lib/no-ai";
import { addsAgentsTo, can } from "@dougbot/client/lib/permissions";
import { AUTO, modelChoices } from "@dougbot/client/lib/providers";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import { connectorName } from "@dougbot/client/lib/scopes";
import {
  askedLine,
  nextStep,
  setupApps,
  setupDone,
  setupRole,
  setupRow,
  setupSteps,
  suggestedChannels,
} from "@dougbot/client/lib/setup-checklist";
import { modeKey } from "@dougbot/client/lib/workspace-mode";
import {
  AffixInput,
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogFooter,
  Field,
  Icon,
  type IconName,
  Message,
  MessageText,
  sparkTones,
  Textarea,
} from "@dougbot/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  LevelRow,
  ResourceIcon,
  resourceName,
  toolLabel,
  useConnectedById,
  useSetLevels,
} from "@/components/AccessLevels";
import { AgentAvatar } from "@/components/AgentAvatar";
import { ModelSelect, modelOptions } from "@/components/AgentFields";
import { usePlanHold } from "@/components/ai/plan-hold";
import { useConnectAi } from "@/components/ConnectAi";
import { ConnectFlow, type FlowState } from "@/components/ConnectFlow";
import { ConnectorIcon } from "@/components/connector-icon";
import { SetupBand } from "@/components/new-agent/SetupBand";
import { PersonalChip } from "@/components/OwnerScope";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { usePersonalView } from "@/hooks/usePersonalView";
import { useToast } from "@/lib/toast";
import { useVisibleChannels } from "@/pages/agent/pieces";
import "./agent-setup.css";

/*
 * A new agent's setup checklist (ADR 0155 §2): the top of its chat, drawn by the app and never stored, in its voice.
 * Four steps (think, apps, channels, how it works); each button opens a small dialog with the
 * suggestion marked, nothing changes without confirming. Only who may set the agent up sees it (`setupSteps`): who
 * manages it all the steps, its owner the ones they may change. Its profile shows the same card while one is left.
 */

const STEP_ICON: Record<AgentSetupStep, IconName> = {
  ai: "bolt",
  apps: "plug",
  where: "channel",
  how: "document",
};

/**
 * The steps this person sees for this agent (none: the checklist isn't theirs, or the agent has none). Alone in a
 * personal workspace there are no group conversations in sight (ADR 0164): "where" waits until someone joins.
 */
export function useSetupSteps(agent: Agent | undefined): AgentSetupStep[] {
  const { me } = useOrg();
  const { solo } = usePersonalView();
  const steps = agent
    ? setupSteps(agent, { meId: me.user.id, admin: managesAgent(agent), edits: editsAgent(agent) })
    : [];
  return solo ? steps.filter((s) => s !== "where") : steps;
}

/**
 * What its checklist reads for this person (ADR 0155 §2): their steps, the ones done (confirmed, or done as its data
 * says), and whether everything it reads has loaded.
 */
function useSetupProgress(agent: Agent) {
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const admin = managesAgent(agent);
  const steps = useSetupSteps(agent);
  const status = useAiStatus(org.id);
  const access = useAgentAccess(org.id, agent.id, admin && steps.includes("apps"));
  const detail = useAgentDetail(org.id, agent.id);
  const visible = useVisibleChannels();
  const connectors = access.data ? resourcesOf(access.data).filter((r) => r.kind === "connector") : [];
  const granted = connectors.filter((r) => levelOf(r) !== "none");
  const visibleIds = new Set(visible.list.map((c) => c.id));
  const inChannels = (detail.data?.channels ?? []).filter((c) => visibleIds.has(c.id));
  const aiState = aiStateOf(status.data, agent.id);
  // On a billing hold nothing thinks, a saved key included: the AI row leads to the plan.
  const held = usePlanHold() !== null;
  // "Agora não" to apps on the right hand's card is for the team: its agents don't ask again.
  const appsLater = dir.agents.find(isRightHand)?.setup?.done.includes("apps") ?? false;
  const done = agent.setup
    ? setupDone(agent.setup, {
        ai: !held && (aiState === "ready" || aiState === "waiting"),
        apps: granted.length > 0 || appsLater,
        where: inChannels.length > 0,
      })
    : new Set<AgentSetupStep>();
  const doneHere = steps.filter((s) => done.has(s));
  return {
    steps,
    done,
    doneHere,
    all: doneHere.length === steps.length,
    // Everything it reads has loaded: a step that turns done after this was done now (its line and the burst).
    ready: status.isSuccess && detail.isSuccess && visible.ready && (!steps.includes("apps") || !access.isPending),
    held,
    connectors,
    granted,
    inChannels,
    visible,
  };
}

/**
 * The top of a new agent's DM: its greeting and the checklist, as its first message. The greeting asks for help only
 * when something is left as the conversation first shows its checklist loaded; done meanwhile, the ask stays as asked.
 */
export function AgentSetupIntro({ agent }: { agent: Agent }) {
  const { t, i18n } = useTranslation();
  const { me } = useOrg();
  const progress = useSetupProgress(agent);
  const [asks, setAsks] = useState<boolean | null>(null);
  if (asks === null && progress.ready) setAsks(!progress.all);
  const g = agentGrammar(agent.name);
  const role = setupRole(agent.setup);
  const person = me.user.name.split(/\s+/)[0] ?? me.user.name;
  // A ready-made role's name, else the role it was given (a template's "Atendimento"); only an agent with neither
  // says back what it was asked.
  const own = agent.role.trim();
  // Made from its card (ADR 0164): it says what it said there, in its own voice.
  const hello = agent.setup?.hello?.trim() || null;
  const asked = hello || role || own ? null : askedLine(agent.instructions);
  const roleName = role
    ? roleInSentence(t(`newAgent.roles.${role}.name`), i18n.language)
    : own
      ? roleInSentence(own, i18n.language)
      : null;
  return (
    <Message
      agent
      avatar={<AgentAvatar agentId={agent.id} name={agent.name} />}
      author={agent.name}
      time={<time dateTime={agent.createdAt}>{formatTime(i18n.language, agent.createdAt)}</time>}
    >
      <MessageText>
        {/* A typed message's Markdown wrapper (MessageBody): without it, a paragraph keeps the browser's margins. */}
        <div className="md md--message">
          <p>
            {roleName
              ? t("agentSetup.greetingRole", { ...g, person, role: roleName })
              : t("agentSetup.greeting", { ...g, person })}
            {hello && ` ${/[.!?…]$/.test(hello) ? hello : `${hello}.`}`}
            {asked && ` ${t("agentSetup.asked", { what: asked })}`}
            {asks && !agent.setup?.closed && ` ${t("agentSetup.lead")}`}
          </p>
        </div>
      </MessageText>
      <AgentSetupCard agent={agent} place="dm" />
    </Message>
  );
}

/**
 * The checklist card. `dm`: under the agent's greeting, in its voice ("Pra eu começar"); `profile`: on its page
 * ("Para o Leo começar"), gone once everything is done.
 */
export function AgentSetupCard({ agent, place }: { agent: Agent; place: "dm" | "profile" }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const connect = useConnectAi();
  const { steps, done, doneHere, all, ready, held, connectors, granted, inChannels, visible } = useSetupProgress(agent);
  const catalog = useCatalog();
  const items = useConnectedById();
  const [open, setOpen] = useState<AgentSetupStep | null>(null);
  const burstRef = useRef<HTMLCanvasElement>(null);
  const closeSetup = useCloseSetup(org.id, agent.id);
  const g = agentGrammar(agent.name);
  const role = setupRole(agent.setup);
  const next = nextStep(steps, done);
  const said = useDoneSay(ready, doneHere, steps.length, agent.appearance?.color, burstRef, (step) =>
    t(`agentSetup.say.${step}`, agentGrammar(agent.name)),
  );

  // Closed by a person (ADR 0155 §2, addendum 2026-12-08): it never asks again, on its page or in its chat.
  if (steps.length === 0 || agent.setup?.closed || (place === "profile" && all)) return null;

  const names = (list: AccessResource[]) =>
    namesText(
      t,
      list.map((r) => resourceName(t, r, items)),
      NAMES_SHOWN,
    );
  // The apps its card chose (ADR 0164), else its role's: the connected ones by name, else the catalog's names.
  const cardApps = setupApps(agent.setup);
  const suggestedApps = connectors.filter((r) => r.connector && cardApps[r.connector]);
  const unconnected = Object.keys(cardApps).filter((id) => !connectors.some((r) => r.connector === id));
  const catalogNames = unconnected.flatMap((id) => {
    const def = catalog.data?.connectors.find((d) => d.id === id);
    return def ? [connectorName(t, def)] : [];
  });
  const placeable = visible.list.filter((c) => addsAgentsTo(c, me.user.id, org));
  const firstChannel = placeable.find((c) => suggestedChannels(role, placeable).includes(c.id));

  const rowOf = (step: AgentSetupStep) =>
    setupRow(t, step, done.has(step), {
      org: org.name,
      role,
      granted: granted.length ? names(granted) : null,
      suggested: suggestedApps.length
        ? names(suggestedApps)
        : catalogNames.length
          ? namesText(t, catalogNames, NAMES_SHOWN)
          : null,
      channels: inChannels.length
        ? namesText(
            t,
            // The names people see ("Café Aurora"), never the slugs (docs/adr/doug-0055-redesign-vidro.md).
            inChannels.map((c) => channelTitle(c)),
            NAMES_SHOWN,
          )
        : null,
      firstChannel: firstChannel ? channelTitle(firstChannel) : null,
    });

  const act = (step: AgentSetupStep) => {
    if (step === "ai") connect?.open({ agentId: agent.id, chat: true, overDraft: place === "dm" });
    else setOpen(step);
  };
  const confirmed = () => setOpen(null);

  // In its chat (ADR 0164) "how it works" starts done and stays on its page.
  const inChat = place === "dm";
  const shown = inChat ? steps.filter((s) => s !== "how") : steps;
  const allHere = shown.every((s) => done.has(s));
  const title =
    place === "dm" ? (allHere ? t("agentSetup.ready", g) : t("agentSetup.title")) : t("agentSetup.titleProfile", g);
  return (
    <SetupCardView
      title={title}
      done={shown.filter((s) => done.has(s)).length}
      total={shown.length}
      place={place}
      burstRef={burstRef}
      onClose={() => closeSetup.mutate()}
      band={
        inChat && (
          <SetupBand
            agent={agent}
            ready={ready}
            thinks={done.has("ai")}
            needsAi={steps.includes("ai")}
            apps={Object.keys(cardApps)
              .slice(0, 4)
              .map((id) => ({ id, granted: granted.some((r) => r.connector === id) }))}
          />
        )
      }
      rows={shown.map((s) => {
        const row = rowOf(s);
        const isDone = done.has(s);
        const acts = s !== "ai" || Boolean(connect);
        // On a hold it waits for the plan, whose one button is the hold's banner.
        if (s === "ai" && held && !isDone) {
          return {
            key: s,
            icon: STEP_ICON[s],
            done: false,
            title: row.title,
            desc: t("agentSetup.firstRun.afterPlan"),
            dim: true,
          };
        }
        const connectFirst = s === "apps" && !isDone && suggestedApps.length === 0 && catalogNames.length > 0;
        return {
          key: s,
          icon: STEP_ICON[s],
          done: isDone,
          title: row.title,
          desc: row.desc,
          saying: said?.step === s ? said.text : null,
          ...(acts
            ? {
                action: {
                  label: connectFirst ? t("agentSetup.firstRun.apps.connect") : row.action,
                  primary: s === next,
                  onClick: () => act(s),
                },
              }
            : {}),
        };
      })}
      // No ready-made first tasks under it (docs/adr/doug-0055-redesign-vidro.md): the composer is where to start.
    >
      {open === "apps" && (
        <AppsDialog agent={agent} connectors={connectors} onClose={() => setOpen(null)} onSaved={confirmed} />
      )}
      {open === "where" && <WhereDialog agent={agent} onClose={() => setOpen(null)} onSaved={confirmed} />}
      {open === "how" && <HowDialog agent={agent} onClose={() => setOpen(null)} onSaved={confirmed} />}
    </SetupCardView>
  );
}

/** One row of a checklist card, as drawn: its button, a second one ("Agora não"), or a link once done. */
export interface SetupCardRow {
  key: string;
  icon: IconName;
  done: boolean;
  title: string;
  desc?: string | undefined;
  /** Its line just after it was done, in the agent's voice. */
  saying?: string | null;
  /** Its button (a link once done); none: nothing to press for this person, or the row waits (`dim`). */
  action?: { label: string; primary?: boolean; onClick: () => void };
  /** In place of its button: a link elsewhere (the plan's page). */
  actionNode?: ReactNode;
  skip?: { label: string; onClick: () => void; busy?: boolean };
  /** It waits for something else (the plan): drawn quieter, with no button. */
  dim?: boolean;
  /** What the row asks for in place (an address to invite), at its full width under its text. */
  form?: ReactNode;
}

/**
 * A checklist card's drawing, the one for a new agent (ADR 0155 §2) and the right hand's first run (§6): the head and
 * its count, the segmented bar, the rows, a foot of asks. The data and dialogs are its users'.
 */
export function SetupCardView({
  title,
  done,
  total,
  place,
  rows,
  foot,
  band,
  burstRef,
  onClose,
  children,
}: {
  title: string;
  done: number;
  total: number;
  place: "dm" | "profile";
  rows: SetupCardRow[];
  foot?: ReactNode;
  /** Closes the card for good (ADR 0155 §2, addendum 2026-12-08); none: it has no close. */
  onClose?: () => void;
  /** On top of the card: a new agent's sky in its chat (`SetupBand`, ADR 0164). */
  band?: ReactNode;
  burstRef?: RefObject<HTMLCanvasElement | null>;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <section className="setup-cl" aria-label={title} data-place={place}>
      <canvas ref={burstRef} className="setup-cl__burst" aria-hidden="true" tabIndex={-1} />
      {band}
      <div className="setup-cl__head">
        <b>{title}</b>
        <small>{t("agentSetup.count", { done, total })}</small>
        {onClose && (
          <Button
            className="setup-cl__close"
            variant="ghost"
            size="sm"
            iconOnly
            icon="close"
            aria-label={t("common.close")}
            onClick={onClose}
          />
        )}
      </div>
      <div className="setup-cl__meter" aria-hidden="true">
        {rows.map((r, i) => (
          <i key={r.key} data-on={i < done || undefined} />
        ))}
      </div>
      <ul className="setup-cl__rows" aria-live="polite">
        {rows.map((r) => (
          <li
            key={r.key}
            className="setup-row ac-mediarow ac-mediarow--row"
            data-done={r.done || undefined}
            data-new={r.saying ? true : undefined}
            data-dim={r.dim || undefined}
          >
            <span className="ac-mediarow__face">
              {r.done ? (
                <span className="setup-row__check">
                  <Icon name="check" size={14} />
                </span>
              ) : (
                <Icon name={r.icon} size={20} />
              )}
            </span>
            <span className="ac-mediarow__head">
              <b className="setup-row__title">{r.title}</b>
              {r.done && r.action && (
                <>
                  {" "}
                  <button type="button" className="setup-row__link" onClick={r.action.onClick}>
                    {r.action.label}
                  </button>
                </>
              )}
            </span>
            {(r.saying || (!r.done && r.desc)) && (
              <>
                {" "}
                <span className="ac-mediarow__body setup-row__text">
                  {r.saying ? <span className="setup-row__say">{r.saying}</span> : <span>{r.desc}</span>}
                </span>
              </>
            )}
            {!r.done && r.form && <span className="ac-mediarow__body setup-row__form">{r.form}</span>}
            {!r.done && (r.action || r.actionNode || r.skip) && (
              <>
                {" "}
                <span className="ac-mediarow__end ac-mediarow__end--wrap setup-row__act">
                  {r.skip && (
                    <Button size="sm" variant="ghost" disabled={r.skip.busy} onClick={r.skip.onClick}>
                      {r.skip.label}
                    </Button>
                  )}
                  {r.actionNode ??
                    (r.action && (
                      <Button
                        size="sm"
                        variant={r.action.primary ? "primary" : undefined}
                        disabled={r.skip?.busy}
                        onClick={r.action.onClick}
                      >
                        {r.action.label}
                      </Button>
                    ))}
                </span>
              </>
            )}
          </li>
        ))}
      </ul>
      {foot}
      {children}
    </section>
  );
}

/**
 * A step done while the card is in view (after everything it reads has loaded): its line for a moment, and a burst of
 * pixels in the agent's colors, a bigger one when it was the last. `celebrates`: whether its line comes with the burst
 * (an invitation only sent says so, quietly).
 */
export function useDoneSay<S extends string>(
  ready: boolean,
  doneNow: readonly S[],
  total: number,
  color: string | undefined,
  burstRef: RefObject<HTMLCanvasElement | null>,
  sayOf: (step: S) => string,
  celebrates: (step: S) => boolean = () => true,
) {
  const [said, setSaid] = useState<{ step: S; text: string } | null>(null);
  const seen = useRef<Set<S> | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const say = useRef(sayOf);
  say.current = sayOf;
  const party = useRef(celebrates);
  party.current = celebrates;
  const doneKey = doneNow.join();
  useEffect(() => {
    if (!ready) return;
    const now = new Set(doneKey ? (doneKey.split(",") as S[]) : []);
    const before = seen.current;
    seen.current = now;
    if (!before) return;
    const fresh = [...now].find((s) => !before.has(s));
    const text = fresh ? say.current(fresh) : "";
    if (!fresh || !text) return;
    setSaid({ step: fresh, text });
    if (party.current(fresh)) burst(burstRef.current, color, now.size === total);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setSaid(null), 2600);
  }, [ready, doneKey, total, color, burstRef]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return said;
}

/**
 * A few soft sparks in the identity's colors (lime, silver, white) burst from the card when a step is done, drawn at
 * the screen's resolution (none with reduced motion). `_color` is kept for callers: the sparks are the same for every
 * agent.
 */
function burst(cv: HTMLCanvasElement | null, _color: string | undefined, big: boolean) {
  if (!cv || typeof matchMedia === "undefined" || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const r = cv.getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = Math.round(r.width);
  const H = Math.round(r.height);
  const g = cv.getContext("2d");
  if (!W || !H || !g) return;
  cv.width = Math.round(W * dpr);
  cv.height = Math.round(H * dpr);
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  const tones = sparkTones();
  const ps = Array.from({ length: big ? 90 : 34 }, () => ({
    x: W / 2,
    y: H * 0.62,
    vx: (Math.random() - 0.5) * (big ? 9.6 : 6.6),
    vy: -Math.random() * (big ? 10.2 : 7.2) - 1.8,
    c: tones[Math.floor(Math.random() * tones.length)] ?? "#ffffff",
    s: 1.2 + Math.random() * 1.6,
  }));
  let frame = 0;
  const step = () => {
    if (!cv.isConnected) return;
    g.clearRect(0, 0, W, H);
    frame++;
    g.globalAlpha = Math.max(0, 1 - frame / 70);
    for (const p of ps) {
      p.x += p.vx;
      p.y += p.vy;
      p.vy += 0.27;
      g.fillStyle = p.c;
      g.beginPath();
      g.arc(p.x, p.y, p.s, 0, Math.PI * 2);
      g.fill();
    }
    if (frame < 70) requestAnimationFrame(step);
    else g.clearRect(0, 0, W, H);
  };
  requestAnimationFrame(step);
}

/* ---------- The small dialogs behind the buttons: one step each, the suggestion marked ---------- */

export function StepDialog({
  title,
  description,
  wide,
  ok,
  okDisabled,
  busy,
  onOk,
  onClose,
  note,
  cancel = true,
  children,
}: {
  title: string;
  description?: string;
  wide?: boolean;
  ok: string;
  okDisabled?: boolean;
  busy: boolean;
  onOk: () => void;
  onClose: () => void;
  note?: ReactNode;
  /** False when its one button already closes it (nothing to save): no Cancelar beside it. */
  cancel?: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && !busy && onClose()}
      title={title}
      description={description}
      closeLabel={t("common.close")}
      width={wide ? 560 : 480}
      className="setup-dlg"
    >
      <DialogBody className="setup-dlg__body">{children}</DialogBody>
      <DialogFooter note={note}>
        {cancel && (
          <Button onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </Button>
        )}
        <Button variant="primary" onClick={onOk} disabled={okDisabled} loading={busy}>
          {ok}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** Saves a step's choice, then confirms the step; a failure says why and keeps the dialog. */
export function useStepSave(agent: Agent, step: AgentSetupStep, onSaved: () => void) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const confirm = useConfirmSetup(org.id, agent.id);
  const [busy, setBusy] = useState(false);
  const run = async (save: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await save();
      await confirm.mutateAsync(step);
      onSaved();
    } catch (e) {
      toast.show(errorText(t, e), "error");
    } finally {
      setBusy(false);
    }
  };
  return { busy, run };
}

/** "O que o Leo pode usar": the workspace's apps, its role's marked; reading never changes anything. */
function AppsDialog({
  agent,
  connectors,
  onClose,
  onSaved,
}: {
  agent: Agent;
  connectors: AccessResource[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const navigate = useNavigate();
  const items = useConnectedById();
  const setLevels = useSetLevels();
  const g = agentGrammar(agent.name);
  const suggested = setupApps(agent.setup);
  const suggestionOf = (r: AccessResource) => (r.connector ? suggested[r.connector] : undefined);
  // The role's apps first, each at its suggestion while it has none yet; the rest as they are.
  const ordered = [...connectors.filter(suggestionOf), ...connectors.filter((r) => !suggestionOf(r))];
  const [levels, setLevelsDraft] = useState<Record<string, LevelState>>(() =>
    Object.fromEntries(
      connectors.map((r) => {
        const now = levelOf(r);
        const wish = suggestionOf(r);
        return [r.id, now === "none" && wish && r.levels.includes(wish) ? wish : now];
      }),
    ),
  );
  const { busy, run } = useStepSave(agent, "apps", onSaved);
  const level = (r: AccessResource) => levels[r.id] ?? "none";
  const count = connectors.filter((r) => level(r) !== "none").length;
  const save = () =>
    run(async () => {
      const changes: Record<string, Level> = {};
      for (const r of connectors) {
        const l = level(r);
        if (l !== "custom" && l !== levelOf(r)) changes[r.id] = l;
      }
      if (Object.keys(changes).length > 0) await setLevels.mutateAsync({ agentId: agent.id, changes });
    });
  const toConnectors = () =>
    void navigate({ to: "/org/$orgId/settings/$section", params: { orgId: org.id, section: "connectors" } });
  // The card's apps not connected here yet (ADR 0164): each connects right here, then shows above at its level.
  const catalog = useCatalog();
  const [flow, setFlow] = useState<FlowState | null>(null);
  const toConnect = Object.keys(suggested)
    .filter((id) => !connectors.some((r) => r.connector === id))
    .flatMap((id) => {
      const def = catalog.data?.connectors.find((d) => d.id === id && d.available && !d.soon);
      return def ? [def] : [];
    });
  return (
    <>
      <StepDialog
        title={t("agentSetup.apps.title", g)}
        description={t("agentSetup.apps.desc")}
        wide
        ok={count ? t("agentSetup.apps.ok", { count }) : t("agentSetup.apps.okNone")}
        busy={busy}
        onOk={() => void save()}
        onClose={onClose}
      >
        {toConnect.length > 0 && (
          <ul className="setup-apps" aria-label={t("agentSetup.suggested")}>
            {toConnect.map((def) => (
              <li key={def.id} className="setup-apps__row">
                <ConnectorIcon def={def} label={connectorName(t, def)} />
                <b>{connectorName(t, def)}</b>
                <small>{t("agentSetup.suggested")}</small>
                <Button size="sm" onClick={() => setFlow({ step: 0, def })}>
                  {t("agentSetup.firstRun.apps.connect")}
                </Button>
              </li>
            ))}
          </ul>
        )}
        {ordered.length === 0 ? (
          toConnect.length === 0 && (
            <p className="small muted">{t(modeKey(org, "agentSetup.apps.empty"), { org: org.name })}</p>
          )
        ) : (
          <ul className="level-list setup-dlg__apps" aria-label={t("access.kind.connectors")}>
            {ordered.map((r) => {
              const name = resourceName(t, r, items);
              const personal = Boolean(r.connectionId && items.get(r.connectionId)?.ownerUserId);
              return (
                <LevelRow
                  key={r.id}
                  icon={<ResourceIcon resource={r} items={items} name={name} />}
                  name={name}
                  {...(personal || leavesGmailOut(r)
                    ? {
                        hint: [
                          ...(personal ? [t("connectors.personal.worksWhenAsked")] : []),
                          ...(leavesGmailOut(r) ? [t("connectors.googleGmailAccess.hint")] : []),
                        ].join(" "),
                      }
                    : {})}
                  asks={asksAt(r, level(r)).map((x) => toolLabel(t, r, x))}
                  levels={r.levels}
                  value={level(r)}
                  onChange={(l) => setLevelsDraft((d) => ({ ...d, [r.id]: l }))}
                  tag={
                    personal ? (
                      <PersonalChip />
                    ) : suggestionOf(r) ? (
                      <span className="setup-tag">{t("agentSetup.suggested")}</span>
                    ) : undefined
                  }
                />
              );
            })}
          </ul>
        )}
        <Button variant="ghost" size="sm" icon="plus" className="setup-dlg__add" onClick={toConnectors}>
          {t("agentSetup.apps.connectOther")}
        </Button>
      </StepDialog>
      {/* Signing in elsewhere comes back to this conversation. */}
      <ConnectFlow
        flow={flow}
        onChange={setFlow}
        onClose={() => setFlow(null)}
        returnTo={typeof window === "undefined" ? undefined : window.location.pathname}
      />
    </>
  );
}

/** "Onde o Leo trabalha": the channels this person may put it in, its role's marked; its DM always counts. */
function WhereDialog({ agent, onClose, onSaved }: { agent: Agent; onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const detail = useAgentDetail(org.id, agent.id);
  const visible = useVisibleChannels();
  const g = agentGrammar(agent.name);
  const role = setupRole(agent.setup);
  const placeable = visible.list.filter((c) => addsAgentsTo(c, me.user.id, org));
  const placeableIds = new Set(placeable.map((c) => c.id));
  const current = (detail.data?.channels ?? []).filter((c) => placeableIds.has(c.id)).map((c) => c.id);
  const suggested = new Set(suggestedChannels(role, placeable));
  const [picked, setPicked] = useState<Set<string>>(() => new Set(current.length ? current : suggested));
  const { busy, run } = useStepSave(agent, "where", onSaved);
  const save = () =>
    run(async () => {
      const wanted = [...picked];
      if (wanted.length === current.length && wanted.every((id) => current.includes(id))) return;
      // The PUT replaces the list: start from what the server has now (its DMs, channels this person can't see).
      const now = await api.agents.channels(org.id, agent.id);
      await api.agents.setChannels(org.id, agent.id, channelsAfter(now, current, wanted));
      await qc.invalidateQueries({ queryKey: keys.agentDetail(org.id, agent.id) });
    });
  const only = placeable.find((c) => picked.has(c.id));
  const ok =
    picked.size === 0
      ? t("agentSetup.where.okNone")
      : picked.size === 1 && only
        ? t("agentSetup.where.okOne", { channel: channelTitle(only) })
        : t("agentSetup.where.ok", { count: picked.size });
  const order = [...placeable.filter((c) => suggested.has(c.id)), ...placeable.filter((c) => !suggested.has(c.id))];
  return (
    <StepDialog
      title={t("agentSetup.where.title", g)}
      description={t("agentSetup.where.desc")}
      ok={ok}
      busy={busy}
      okDisabled={!detail.isSuccess}
      onOk={() => void save()}
      onClose={onClose}
    >
      {order.length === 0 ? (
        <p className="small muted">{t("newAgent.noChannels")}</p>
      ) : (
        // biome-ignore lint/a11y/useSemanticElements: checkboxes that read their group's name, not a fieldset
        <div className="setup-dlg__list" role="group" aria-label={t("newAgent.channels")}>
          {order.map((c) => {
            const id = `setup-ch-${c.id}`;
            return (
              <label key={c.id} htmlFor={id} className="setup-check">
                <Checkbox
                  id={id}
                  checked={picked.has(c.id)}
                  onCheckedChange={(on) =>
                    setPicked((p) => {
                      const next = new Set(p);
                      if (on) next.add(c.id);
                      else next.delete(c.id);
                      return next;
                    })
                  }
                />
                <span className="setup-check__text">
                  <b>
                    {`#${c.name}`}
                    {suggested.has(c.id) && <span className="setup-tag">{t("agentSetup.suggested")}</span>}
                  </b>
                  {c.topic && <span>{c.topic}</span>}
                </span>
              </label>
            );
          })}
        </div>
      )}
    </StepDialog>
  );
}

/** "Como o Leo trabalha": its instructions, its monthly limit when it pays per use, its model under "Mais opções". */
function HowDialog({ agent, onClose, onSaved }: { agent: Agent; onClose: () => void; onSaved: () => void }) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const update = useUpdateAgent(org.id, agent.id);
  const models = useModels();
  const credentials = useCredentials(org.id, can(org, "manage_credentials"));
  const platform = usePlatformKey(org.id);
  const detail = useAgentDetail(org.id, agent.id);
  const g = agentGrammar(agent.name);
  const onApi = !agent.brain || agent.brain.kind === "model";
  // Whoever edits it saves its instructions; its budget and model as the server's `updateAgent` takes them (ADR 0085
  // addendum of 2026-11-17): money only from who manages it (its own limit, else the workspace's), its API model also
  // from its owner. A save with a field the person may not change would be refused whole.
  const manages = managesAgent(agent);
  const seesBudget = onApi && manages && agent.monthlyBudgetUsd !== undefined;
  const picksModel = onApi && (manages || agent.ownerUserId === me.user.id);
  const [instructions, setInstructions] = useState(agent.instructions);
  const [budget, setBudget] = useState(agent.monthlyBudgetUsd == null ? "" : String(agent.monthlyBudgetUsd));
  const [model, setModel] = useState(agent.model);
  const { busy, run } = useStepSave(agent, "how", onSaved);
  const typed = budget.trim().replace(",", ".");
  const amount = typed === "" ? null : Number(typed);
  const budgetOk = amount === null || (Number.isFinite(amount) && amount >= 0);
  const list = modelOptions(
    t,
    i18n.language,
    modelChoices(models.data?.models ?? [], credentials.data ?? [], platform.data ?? false),
  );
  const save = () =>
    run(async () => {
      const patch: Parameters<typeof update.mutateAsync>[0] = {};
      if (instructions !== agent.instructions) patch.instructions = instructions;
      if (seesBudget && amount !== (agent.monthlyBudgetUsd ?? null)) patch.monthlyBudgetUsd = amount;
      if (picksModel && model !== agent.model) patch.model = model;
      if (Object.keys(patch).length > 0) await update.mutateAsync(patch);
    });
  const fallback = detail.data?.defaultBudgetUsd;
  return (
    <StepDialog
      title={t("agentSetup.how.title", g)}
      description={t(modeKey(org, "agentSetup.how.desc"))}
      ok={t("common.save")}
      busy={busy}
      okDisabled={!budgetOk}
      onOk={() => void save()}
      onClose={onClose}
    >
      <Field label={t("agentSetup.how.instructions")}>
        <Textarea
          className="setup-dlg__instr"
          rows={6}
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
        />
      </Field>
      {seesBudget && (
        <Field
          label={t("agentSetup.how.budget")}
          hint={{
            name: t("common.about", { label: t("agentSetup.how.budget") }),
            text: t("agentSetup.how.budgetHelp", g),
          }}
          error={budgetOk ? undefined : t("agent.budgetInvalid")}
        >
          <AffixInput
            prefix="US$"
            inputMode="decimal"
            className="setup-dlg__budget"
            value={budget}
            placeholder={fallback !== undefined ? String(fallback) : undefined}
            onChange={(e) => setBudget(e.target.value)}
          />
        </Field>
      )}
      {picksModel && (
        <details className="setup-dlg__more">
          <summary>
            <Icon name="chevronDown" size={16} />
            {t("agentSetup.how.more")}
          </summary>
          <Field
            label={t("agentSetup.how.model")}
            hint={{ name: t("common.about", { label: t("agentSetup.how.model") }), text: t("brain.auto.hint") }}
          >
            <ModelSelect
              aria-label={t("agentSetup.how.model")}
              value={model}
              onChange={setModel}
              options={[
                { value: AUTO, label: t("brain.auto.label"), description: t("brain.auto.hint") },
                ...(model === AUTO || list.some((o) => o.value === model) ? [] : [{ value: model, label: model }]),
                ...list,
              ]}
            />
          </Field>
        </details>
      )}
    </StepDialog>
  );
}
