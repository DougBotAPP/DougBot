import type { DougTeamTemplate, TeamTemplate } from "@dougbot/client";
import { shownName } from "@dougbot/client/lib/shown-name";
import {
  BUSINESS_TYPES,
  type BusinessType,
  dougLeadHere,
  dougPickHandles,
  dougPickList,
} from "@dougbot/client/lib/team-plan";
import { AgentSticker, Button, Chip, Dialog, DialogBody, Icon, Select, Spinner, type StickerMood } from "@dougbot/ui";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import "./first-run.css";

/*
 * The first run's pieces (docs/adr/doug-0042-onboarding-curto.md, addendum 2026-11-26): the same screen as DougBot's
 * desktop first run, the team in a row over a big title, one short line and one or two choices to tap, with dots for
 * the steps after the first and the team again, with a scribble, while the workspace opens.
 */

/** The house's bots, the Doug in the middle and tallest: the identity's own faces (`BOTS_DO_TIME`). */
const TEAM = ["rosa", "sony", "mark", "doug", "chess", "kiara", "junin"] as const;
const bot = (handle: string) => ({
  name: handle.toUpperCase(),
  handle,
  builtin: handle === "doug" ? "right_hand" : null,
});

/** The team in a row, sizes rising to the Doug in the middle. Decorative: the title says it. */
export function FirstRunTeam({
  small = false,
  beat = 0,
  mood = "wave",
}: {
  small?: boolean;
  /** Counts the steps taken: each new one makes the team hop, one after the other. */
  beat?: number;
  mood?: StickerMood;
}) {
  return (
    <div className="frun__crew" data-small={small ? "" : undefined} aria-hidden="true">
      <div className="frun__team">
        {TEAM.map((handle, i) => (
          <span key={handle} className="frun__member" style={{ animationDelay: `${i * 60}ms` }}>
            {/* Two names for one hop: switching between them on each beat plays it again, nothing remounted. */}
            <span
              className="frun__bob"
              data-beat={beat === 0 ? undefined : beat % 2 === 0 ? "a" : "b"}
              style={{ animationDelay: `${i * 50}ms` }}
            >
              <AgentSticker who={bot(handle)} mood={mood} size={SIZES[i] ?? 52} seed={handle} />
            </span>
          </span>
        ))}
      </div>
    </div>
  );
}
const SIZES = [40, 52, 68, 104, 68, 52, 40];

/** How long the team cheers a step taken before it goes back to waving. */
const CHEER_MS = 1400;

/**
 * What stays on screen while the steps change under it: the team (big on the first screen, smaller after), which hops
 * and cheers each step taken, and the dots, which slide to the step on screen instead of being drawn again.
 */
export function FirstRunHead({
  screen,
  big,
  dots,
}: {
  /** The screen on view: a new one is a step taken. */
  screen: string;
  big: boolean;
  /** The steps after the first, as the desktop's dots: `at` is 0-based. */
  dots?: { at: number; total: number; label: string };
}) {
  const [beat, setBeat] = useState(0);
  const [cheer, setCheer] = useState(false);
  const last = useRef(screen);
  useEffect(() => {
    if (last.current === screen) return;
    last.current = screen;
    setBeat((b) => b + 1);
    setCheer(true);
    const done = window.setTimeout(() => setCheer(false), CHEER_MS);
    return () => window.clearTimeout(done);
  }, [screen]);
  return (
    <div className="frun__head">
      {(big || screen === "company") && <FirstRunTeam small={!big} beat={beat} mood={cheer ? "celebrate" : "wave"} />}
      {dots && (
        <div className="frun__dots" role="img" aria-label={dots.label}>
          {Array.from({ length: dots.total }, (_, i) => (
            <span
              // biome-ignore lint/suspicious/noArrayIndexKey: the dots are positions, nothing else.
              key={i}
              data-state={i === dots.at ? "on" : i < dots.at ? "done" : undefined}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** The page's column: the title and its line, the step's answer, its notes and actions. */
export function FirstRunStep({
  title,
  lead,
  big = false,
  wide = false,
  titleRef,
  children,
}: {
  title: string;
  lead?: string;
  /** The first screen's title, bigger. */
  big?: boolean;
  /** A step whose answer is a list or a grid: the column grows to it. */
  wide?: boolean;
  titleRef?: React.Ref<HTMLHeadingElement>;
  children: ReactNode;
}) {
  return (
    <section className="frun__step" data-wide={wide ? "" : undefined}>
      <h1 className="frun__title" data-big={big ? "" : undefined} ref={titleRef} tabIndex={-1}>
        {title}
      </h1>
      {lead && <p className="frun__lead">{lead}</p>}
      {children}
    </section>
  );
}

/** Pessoal or Profissional (ADR 0159's `mode`), two big cards, one tap each. */
export function TypeCards({
  disabled,
  pending,
  onPick,
}: {
  disabled: boolean;
  /** The card being made into a workspace: its spinner. */
  pending: "personal" | "team" | null;
  onPick: (mode: "personal" | "team") => void;
}) {
  const { t } = useTranslation();
  const card = (mode: "personal" | "team") => (
    <button
      type="button"
      className="frun__card"
      disabled={disabled}
      aria-busy={pending === mode ? true : undefined}
      onClick={() => onPick(mode)}
    >
      <span className="frun__card-art" data-mode={mode} aria-hidden="true">
        <Icon name={mode === "personal" ? "person" : "members"} size={20} />
      </span>
      <span className="frun__card-text">
        <b>{t(mode === "personal" ? "onboarding.first.personal" : "onboarding.first.pro")}</b>
        <span>{t(mode === "personal" ? "onboarding.setup.personalText" : "onboarding.setup.proText")}</span>
      </span>
      {pending === mode ? <Spinner size={16} /> : <Icon name="arrowRight" className="frun__card-end" />}
    </button>
  );
  return (
    <div className="frun__cards">
      {card("personal")}
      {card("team")}
    </div>
  );
}

export function BusinessSelect({
  value,
  onChange,
}: {
  value: BusinessType | null;
  onChange: (next: BusinessType) => void;
}) {
  const { t } = useTranslation();
  return (
    <Select
      value={value ?? undefined}
      placeholder={t("onboarding.setup.chooseBusiness")}
      onValueChange={onChange}
      options={BUSINESS_TYPES.map((b) => ({ value: b, label: t(`teamPlan.business.${b}`) }))}
    />
  );
}

/** The right hand already belongs to the workspace, even when no team template is available. */
export function IncludedDoug() {
  const { t } = useTranslation();
  return (
    <div className="frun__included ac-mediarow">
      <span className="ac-mediarow__face">
        <AgentAvatar name="Doug" agent={bot("doug")} size="md" />
      </span>
      <span className="ac-mediarow__head">
        <b>Doug</b>
      </span>
      <span className="ac-mediarow__end">
        <span className="frun__badge">
          <Icon name="check" size={14} />
          {t("onboarding.setup.included")}
        </span>
      </span>
      <span className="ac-mediarow__body frun__pick-copy">{t("onboarding.setup.doug")}</span>
    </div>
  );
}

export function BackButton({ onBack, disabled }: { onBack: () => void; disabled: boolean }) {
  const { t } = useTranslation();
  return (
    <Button variant="ghost" icon="chevronLeft" disabled={disabled} onClick={onBack}>
      {t("onboarding.back")}
    </Button>
  );
}

/** One ready-made team to tap: its faces, its name, what it is for, how many agents. */
export interface TemplateChoice {
  id: string;
  name: string;
  sub: string;
  agents: { name: string; handle: string; role: string }[];
  recommended: boolean;
  /** Kept in code, shown as such: the Doug team that should make it is away on this server. */
  basic?: boolean;
}

/** Ready-made teams, separate from the Doug team offered agent by agent. */
export function templateChoices(gallery: readonly TeamTemplate[], business: BusinessType | null): TemplateChoice[] {
  const fromGallery = gallery
    .filter((x) => x.id !== "doug")
    .map((x) => ({
      id: x.id,
      name: x.name,
      sub: x.sub,
      agents: x.team.agents.map((a) => ({ name: a.name, handle: a.handle, role: a.role })),
      // A stand-in is nobody's recommendation.
      recommended: !x.basic && business !== null && x.id === business,
      ...(x.basic ? { basic: true } : {}),
    }));
  // The one for this business first, so it is the first card the eye meets.
  return [...fromGallery.filter((c) => c.recommended), ...fromGallery.filter((c) => !c.recommended)];
}

/** How many faces a card shows before "+N". */
const FACES = 4;
/** How many teams show before "Ver todos os times": the one for the business, the Doug team and a few more. */
const FIRST_TEAMS = 6;

export function TemplateGrid({
  choices,
  pending,
  disabled,
  onPick,
  away,
}: {
  choices: readonly TemplateChoice[];
  pending: string | null;
  disabled: boolean;
  onPick: (id: string) => void;
  /** The Doug team's card while it can't be picked (`DougUnavailable`): first, where the team would be. */
  away?: ReactNode;
}) {
  const { t } = useTranslation();
  const [all, setAll] = useState(false);
  const shown = all ? choices : choices.slice(0, FIRST_TEAMS);
  return (
    <>
      <div className="frun__grid">
        {away}
        {shown.map((c) => (
          <button
            key={c.id}
            type="button"
            className="frun__tpl"
            data-recommended={c.recommended ? "" : undefined}
            disabled={disabled}
            aria-busy={pending === c.id ? true : undefined}
            onClick={() => onPick(c.id)}
          >
            <span className="frun__tpl-faces" aria-hidden="true">
              {c.agents.slice(0, FACES).map((a) => (
                <AgentAvatar key={a.handle} name={a.name} agent={a} size="md" />
              ))}
              {c.agents.length > FACES && <span className="frun__tpl-more">+{c.agents.length - FACES}</span>}
            </span>
            <span className="frun__tpl-text">
              <b>{c.name}</b>
              <span>{c.sub}</span>
              {c.basic && <span className="frun__tpl-basic">{t("dougTeam.unavailable.basic")}</span>}
            </span>
            <span className="frun__tpl-foot">
              <span className="muted">{t("onboarding.first.agents", { count: c.agents.length })}</span>
              {pending === c.id ? <Spinner size={14} /> : c.recommended && <Chip>{t("hosting.recommended")}</Chip>}
            </span>
          </button>
        ))}
      </div>
      {shown.length < choices.length && (
        <div className="frun__actions">
          <Button variant="default" block onClick={() => setAll(true)} disabled={disabled}>
            {t("onboarding.first.allTeams")}
          </Button>
        </div>
      )}
    </>
  );
}

/**
 * The Doug team agent by agent (docs/adr/doug-0051-team-by-business.md, addendum 2026-12-06): each one a card to check,
 * the business's checked first and first in the list, the ones the workspace has already shown as such and not
 * pressable. "Criar" makes the checked ones (with the right hand's role); the rest wait in the Marketplace's highlight.
 */
export function DougTeamPick({
  doug,
  business,
  personal,
  pending,
  disabled,
  onCreate,
  onAlone,
  onBack,
  current,
}: {
  doug: DougTeamTemplate;
  business: BusinessType | null;
  personal: boolean;
  pending: boolean;
  disabled: boolean;
  onCreate: (handles: string[]) => void;
  onAlone: () => void;
  onBack?: (() => void) | undefined;
  current: number;
}) {
  const { t } = useTranslation();
  const list = dougPickList(doug, personal ? null : business);
  const [checked, setChecked] = useState<ReadonlySet<string>>(() => new Set(personal || current ? [] : list.checked));
  const free = list.members.filter((m) => !dougLeadHere(list, m.handle)).map((m) => m.handle);
  const [inspecting, setInspecting] = useState<string | null>(null);
  const detail = list.members.find((member) => member.handle === inspecting);
  const specialists = detail ? (list.crew[detail.handle] ?? []) : [];
  const allOn = free.length > 0 && free.every((h) => checked.has(h));
  const toggle = (h: string) =>
    setChecked((now) => {
      const next = new Set(now);
      if (next.has(h)) next.delete(h);
      else next.add(h);
      return next;
    });
  const handles = dougPickHandles(list, checked);
  const added = handles.length - list.rightHand.length;
  const count = 1 + current + added;
  return (
    <>
      <fieldset className="frun__grid frun__picks" aria-label={t("onboarding.first.pickGroup")}>
        {list.members.map((m) => {
          const here = dougLeadHere(list, m.handle);
          const crew = list.crew[m.handle]?.filter((a) => !list.present.has(a.handle)).length ?? 0;
          const on = here || checked.has(m.handle);
          const handle = examples.find((h) => h === m.handle);
          return (
            <div className="frun__tpl frun__pick-row" key={m.handle}>
              <button
                type="button"
                className="frun__pick ac-mediarow"
                aria-pressed={on}
                data-here={here ? "" : undefined}
                disabled={disabled || here}
                onClick={() => toggle(m.handle)}
              >
                <span className="ac-mediarow__face">
                  <AgentAvatar name={m.name} agent={m} size="md" />
                </span>
                <span className="ac-mediarow__head">
                  <b>{shownName(m.name)}</b>
                  <span className="ac-mediarow__meta">{handle ? t(`onboarding.setup.roles.${handle}`) : m.role}</span>
                </span>
                <span className="ac-mediarow__end" aria-hidden="true">
                  <span className="frun__pick-mark">{on && <Icon name="check" size={14} />}</span>
                </span>
                <span className="ac-mediarow__body frun__pick-copy">
                  <span>{handle ? t(`onboarding.setup.examples.${handle}`) : m.line}</span>
                  {crew > 0 && <span className="frun__pick-extra">{t("onboarding.setup.crew", { count: crew })}</span>}
                  {here && <span className="frun__pick-extra">{t("onboarding.first.pickHere")}</span>}
                </span>
              </button>
              <Button
                variant="ghost"
                icon="info"
                className="frun__pick-info"
                aria-label={t("common.about", { label: m.name })}
                aria-haspopup="dialog"
                disabled={disabled}
                onClick={() => setInspecting(m.handle)}
              >
                {crew > 0 ? `+${crew}` : null}
              </Button>
            </div>
          );
        })}
        {free.length > 1 && (
          <Button variant="ghost" disabled={disabled} onClick={() => setChecked(new Set(allOn ? [] : free))}>
            {t(allOn ? "onboarding.first.pickClear" : "onboarding.first.pickAll")}
          </Button>
        )}
      </fieldset>
      <div className="frun__footer">
        {onBack && <BackButton onBack={onBack} disabled={disabled} />}
        {current === 0 && added > 0 && (
          <Button variant="link" disabled={disabled} onClick={onAlone}>
            {t("onboarding.setup.alone")}
          </Button>
        )}
        <Button
          variant="primary"
          disabled={disabled}
          loading={pending}
          onClick={() => (added ? onCreate(handles) : onAlone())}
        >
          {t("onboarding.setup.continue", { count })}
          <Icon name="arrowRight" size={16} />
        </Button>
      </div>
      {detail && (
        <Dialog
          open
          title={detail.name}
          subtitle={detail.role}
          leading={<AgentAvatar name={detail.name} agent={detail} size="lg" />}
          closeLabel={t("common.close")}
          width={440}
          onOpenChange={(open) => !open && setInspecting(null)}
        >
          <DialogBody className="frun__brief">
            <p>{detail.line}</p>
            {specialists.length > 0 && (
              <>
                <h3>{t("onboarding.first.pickCrew", { count: specialists.length })}</h3>
                <ul>
                  {specialists.map((member) => (
                    <li className="ac-faceline" key={member.handle}>
                      <AgentAvatar name={member.name} agent={member} size="md" />
                      <span className="frun__tpl-text">
                        <b className="ac-captop">{member.name}</b>
                        <span>{member.role}</span>
                      </span>
                      {list.present.has(member.handle) && <Chip>{t("onboarding.first.pickHere")}</Chip>}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </DialogBody>
        </Dialog>
      )}
    </>
  );
}

const examples = ["rosa", "sony", "mark", "chess", "kiara", "junin", "social-media"] as const;

/** The scribble the desktop's launch screen fills while it opens. */
const SCRIBBLE =
  "3 10 10 4 13 10 21 4 24 10 32 4 35 10 43 4 46 10 54 4 57 10 65 4 68 10 76 4 79 10 87 4 90 10 98 4 101 10 109 4";

/** The team, and the scribble under it, while the workspace opens: the last screen before the conversation. */
export function FirstRunLaunch() {
  const { t } = useTranslation();
  return (
    <div className="frun-launch">
      <FirstRunTeam mood="celebrate" />
      <div className="frun-launch__loader">
        <svg className="frun-launch__scribble" viewBox="0 0 112 14" aria-hidden="true">
          <polyline className="frun-launch__track" points={SCRIBBLE} pathLength={1} />
          <polyline className="frun-launch__fill" points={SCRIBBLE} pathLength={1} />
        </svg>
        <p className="frun-launch__label" role="status">
          {t("onboarding.first.opening")}
        </p>
      </div>
    </div>
  );
}
