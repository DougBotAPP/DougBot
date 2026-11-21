import type { Agent } from "@dougbot/client";
import { useApplyTeamTemplate, useDougTemplate, useRoutines, useTeamTemplates } from "@dougbot/client";
import type { PlanOffer } from "@dougbot/client/lib/billing";
import { errorText } from "@dougbot/client/lib/errors";
import { type CompanyAnswers, firstJob } from "@dougbot/client/lib/onboarding";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import { shownName } from "@dougbot/client/lib/shown-name";
import {
  aboutContext,
  BUSINESS_TYPES,
  type BusinessType,
  teamFailureText,
  templateFor,
} from "@dougbot/client/lib/team-plan";
import {
  Button,
  Chip,
  Field,
  HintLine,
  Icon,
  type IconName,
  Input,
  Locked,
  Select,
  Skeleton,
  Spinner,
  Textarea,
} from "@dougbot/ui";
import type { TFunction } from "i18next";
import { useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useOpenBilling } from "@/components/BillingLinkButton";
import { TeamAsleepSky } from "@/components/Sky";
import { TeamPlanBody } from "@/components/TeamPlan";
import { lookOf } from "@/lib/look";
import "./company-step.css";

/**
 * The templates, the one step 3 shows (`business`'s, else the first), and the person's pick among them. `doug`: the
 * Doug team, its card first on how a team starts (docs/adr/doug-0030-time-doug.md), null on an older server.
 *
 * The gallery never holds the Doug team: it is asked for apart, by the call with Doug (`useDougTemplate`), so neither
 * the select nor the "time pronto" step falls on it, and the two calls' cache keys stay separate.
 */
export function useTemplate(orgId: string | null, business: BusinessType | null, enabled: boolean) {
  const { i18n } = useTranslation();
  const on = orgId !== null && enabled;
  const list = useTeamTemplates(orgId ?? "", i18n.language, on);
  const withDoug = useDougTemplate(orgId ?? "", i18n.language, on);
  const [picked, pick] = useState<string | null>(null);
  const templates = list.data ?? [];
  return {
    templates,
    chosen: templateFor(templates, picked, business),
    doug: withDoug.data ?? null,
    pick,
    failed: list.isError,
    // Both calls: the doug's card is the first one drawn, so the step waits for it as it waits for the gallery.
    loading: list.isPending || withDoug.isPending,
  };
}

/** The company step's files: picked before the workspace exists, sent to its Drive with the step's Continue. */
export type CompanyFile = File;

/**
 * The company step's own fields (docs/adr/doug-0042-onboarding-curto.md), under the name: the business types to tap
 * and one optional sentence ("Outra coisa" asks for it), its site or Instagram, and "Anexar arquivos (opcional)",
 * which picks files the step's Continue sends to the Drive. What it does, the site and the files' names are saved
 * together as the workspace's context (`companyContext`), which every agent reads. Controlled by the page: the step's
 * one button saves the name and these.
 */
export function CompanyFields({
  value,
  onChange,
  files,
  onFiles,
}: {
  value: CompanyAnswers;
  onChange: (next: CompanyAnswers) => void;
  /** Picked here and not sent yet. */
  files: readonly CompanyFile[];
  onFiles: (next: CompanyFile[]) => void;
}) {
  const { t } = useTranslation();
  const pick = useRef<HTMLInputElement>(null);
  const other = value.business === "other";
  const any = files.length > 0 || value.files.length > 0;
  return (
    <div className="onb-company">
      <div className="tp-chips__row">
        {BUSINESS_TYPES.map((b) => (
          <button
            key={b}
            type="button"
            className="tp-chip"
            aria-pressed={b === value.business}
            onClick={() => onChange({ ...value, business: b === value.business ? null : b })}
          >
            <Icon name={BUSINESS_ICONS[b]} size={14} />
            <span>{t(`teamPlan.business.${b}`)}</span>
          </button>
        ))}
      </div>
      <Field
        label={t("agentSetup.firstRun.about.line")}
        hint={{
          name: t("common.about", { label: t("agentSetup.firstRun.about.line") }),
          text: other ? undefined : t("agentSetup.firstRun.about.optional"),
        }}
      >
        <Textarea
          className="onb__line"
          rows={1}
          autoGrow
          value={value.line}
          onChange={(e) => onChange({ ...value, line: e.target.value })}
          maxLength={500}
          required={other}
        />
      </Field>
      <Field label={t("onboarding.company.site")}>
        <Input
          value={value.site}
          onChange={(e) => onChange({ ...value, site: e.target.value })}
          placeholder={t("onboarding.company.sitePlaceholder")}
          inputMode="url"
          autoComplete="url"
          spellCheck={false}
          maxLength={200}
        />
      </Field>
      <div className="onb-company__files-box">
        <div className="onb-company__drop">
          <span className="onb-company__drop-mark" aria-hidden="true">
            <Icon name="upload" size={16} />
          </span>
          <div className="onb-company__drop-text">
            <b>{t("onboarding.company.files")}</b>
            <span>{t("onboarding.company.filesText")}</span>
          </div>
          <span className="onb-company__drop-acts">
            <Button size="sm" onClick={() => pick.current?.click()}>
              {t("onboarding.company.filesPick")}
            </Button>
          </span>
        </div>
        {any && (
          <ul className="onb-company__files" aria-label={t("onboarding.company.files")}>
            {value.files.map((name) => (
              <li key={`kept:${name}`} className="onb-company__file">
                <Icon name="document" size={14} />
                <span className="onb-company__file-name">{name}</span>
                <span className="onb-company__file-state">{t("onboarding.company.inDrive")}</span>
                <button
                  type="button"
                  className="onb-company__file-x"
                  aria-label={t("common.removeName", { name })}
                  onClick={() => onChange({ ...value, files: value.files.filter((f) => f !== name) })}
                >
                  <Icon name="close" size={14} />
                </button>
              </li>
            ))}
            {files.map((file) => (
              <li key={`new:${file.name}:${file.size}:${file.lastModified}`} className="onb-company__file">
                <Icon name="document" size={14} />
                <span className="onb-company__file-name">{file.name}</span>
                <button
                  type="button"
                  className="onb-company__file-x"
                  aria-label={t("common.removeName", { name: file.name })}
                  onClick={() => onFiles(files.filter((f) => f !== file))}
                >
                  <Icon name="close" size={14} />
                </button>
              </li>
            ))}
          </ul>
        )}
        <input
          ref={pick}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            const picked = [...(e.target.files ?? [])];
            if (picked.length > 0) onFiles([...files, ...picked].slice(0, COMPANY_FILES_MAX));
            e.target.value = "";
          }}
        />
      </div>
    </div>
  );
}

/** At most this many files on the company step: the rest wait for the Drive, where any number goes. */
export const COMPANY_FILES_MAX = 10;

/** The company step can go on: a name, and what the company does (a type tapped, or the sentence "Outra coisa" asks). */
export const companyReady = (t: TFunction, name: string, value: CompanyAnswers) =>
  name.trim() !== "" && aboutContext(t, value.business, value.line) !== "";

/**
 * The team step once the team exists (docs/adr/doug-0042-onboarding-curto.md): who is in it, and Continuar. Its
 * template view (a business's ready-made team, made in one click) is kept for a template passed in with no team.
 */
export function TeamStep({
  orgId,
  team,
  waiting = false,
  template,
  reviewer,
  onContinue,
}: {
  orgId: string;
  team: Agent[];
  /** The team made, the page still reading where it goes next: the template stays, its button pending. */
  waiting?: boolean;
  template: ReturnType<typeof useTemplate>;
  reviewer: string;
  onContinue: () => void;
}) {
  const { t, i18n } = useTranslation();
  // Pending until the team is in the agents' list, then while the page places the next step: a second press never
  // makes a second team.
  const use = useApplyTeamTemplate(orgId);
  const pending = use.isPending || waiting;
  const [failed, setFailed] = useState<string | null>(null);
  const { chosen } = template;
  if (team.length > 0)
    return (
      <>
        <ul className="tp-agents onb__team">
          {team.map((a) => (
            <li key={a.id} className="tp-agent ac-mediarow">
              <span className="ac-mediarow__face">
                <AgentAvatar name={a.name} appearance={lookOf(a)} size="md" />
              </span>
              <span className="ac-mediarow__head">
                <b>{shownName(a.name)}</b>
                <span className="ac-mediarow__meta">{a.role}</span>
              </span>
            </li>
          ))}
        </ul>
        <div className="onb__actions">
          <Button variant="primary" block kbd={["↵"]} data-enter="" onClick={onContinue}>
            {t("onboarding.actions.continue")}
          </Button>
        </div>
      </>
    );
  return (
    <>
      <Locked when={pending}>
        <div className="onb__answer">
          <Field label={t("teamPlan.templates.title")} id="onb-template">
            <Select
              id="onb-template"
              value={chosen?.id}
              onValueChange={(id) => {
                template.pick(id);
                setFailed(null);
              }}
              options={template.templates.map((x) => ({ value: x.id, label: x.name }))}
              disabled={!chosen}
            />
          </Field>
          {chosen ? (
            <TeamPlanBody plan={chosen.team} reviewer={reviewer} />
          ) : template.failed ? (
            <p className="onb__error" role="alert">
              {t("common.loadFailed")}
            </p>
          ) : (
            // The team's final shape while the templates load, so nothing moves when they arrive.
            <ul className="tp-agents onb__team-wait" aria-hidden="true">
              {[0, 1, 2].map((i) => (
                <li key={i} className="tp-agent ac-mediarow">
                  <span className="ac-mediarow__face">
                    <Skeleton shape="square" width={32} height={32} />
                  </span>
                  <span className="ac-mediarow__head">
                    <Skeleton width="40%" />
                  </span>
                  <span className="ac-mediarow__body">
                    <Skeleton width="80%" />
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Locked>
      <div className="onb__actions">
        {failed && (
          <p className="onb__error" role="alert">
            {failed}
          </p>
        )}
        <Button
          variant="primary"
          block
          kbd={["↵"]}
          data-enter=""
          disabled={!chosen}
          loading={pending}
          onClick={() =>
            chosen &&
            use.mutate(
              { templateId: chosen.id, locale: i18n.language },
              {
                onSuccess: (out) => {
                  // A step that failed: its reason here, and the same button tries again.
                  if (out.state !== "created")
                    return setFailed(
                      out.error ? teamFailureText(t, out.error, i18n.language) : t("teamPlan.templates.failed"),
                    );
                  setFailed(null);
                },
                onError: (e) => setFailed(errorText(t, e)),
              },
            )
          }
        >
          {t(failed ? "teamPlan.card.retry" : "teamPlan.templates.create")}
        </Button>
      </div>
    </>
  );
}

/**
 * Step 4, "Turn the team on" (agentes.chat Cloud, a workspace waiting for its first plan): the team asleep until it,
 * what each one does (its first routine, else its role; the right hand, what it is to the person), the plan the
 * billing service recommends with its price when it says one, what comes after it (`next`: connecting an AI, ADR
 * 0162), and the way in without it, where the right hand's card keeps the plan. Back from paying (`confirming`), the
 * payment said as received until the hold lifts.
 */
export function PlanStep({
  orgId,
  team,
  offer,
  skipping,
  onSkip,
  next,
  confirming,
  personal,
}: {
  orgId: string;
  team: Agent[];
  offer: PlanOffer | null;
  skipping: boolean;
  onSkip: () => void;
  next: boolean;
  confirming: boolean;
  personal: boolean;
}) {
  const { t } = useTranslation();
  const routines = useRoutines(orgId).data;
  const turnOn = useOpenBilling(orgId, "onboarding", offer?.key);
  const allPlans = useOpenBilling(orgId, "onboarding");
  return (
    <>
      <section
        className="onb__plan"
        aria-label={t(personal ? "onboarding.flow.steps.planPersonal" : "onboarding.flow.steps.plan")}
      >
        {/* A picture of the list under it (each name, then what it does first): read once, from the list. */}
        <div className="onb__plan-faces" aria-hidden="true">
          <TeamAsleepSky />
          {team.map((a) => (
            <span key={a.id} className="onb__plan-face">
              <AgentAvatar name={a.name} appearance={lookOf(a)} size="lg" state="sleeping" />
              <Chip className="sky-chip">{shownName(a.name)}</Chip>
            </span>
          ))}
          <Chip className="sky-chip onb__plan-zz">
            {t(personal ? "onboarding.flow.plan.asleepPersonal" : "onboarding.flow.plan.asleep")}
          </Chip>
        </div>
        <ul className="onb__plan-week">
          {team.map((a) => {
            // The right hand has no role of its own: it is said as what it is to the person. Nothing to say, no dot.
            const job = firstJob(a, routines) || (isRightHand(a) ? t("rightHand.labelCapitalized") : "");
            return (
              <li key={a.id} className="ac-iconline">
                <Icon name="check" size={14} />
                <span>
                  <b>{shownName(a.name)}</b>
                  {job && ` · ${job}`}
                </span>
              </li>
            );
          })}
        </ul>
        <div className="onb__plan-price">
          {/* Why the Cloud costs, where the price is: one's own server is free, said here and nowhere louder. */}
          <HintLine name={t("hosting.whyPaid")} hint={t("hosting.whyPaidText")}>
            {offer ? (
              <Trans
                i18nKey={offer.price ? "onboarding.flow.plan.price" : "onboarding.flow.plan.name"}
                values={{ name: offer.name, price: offer.price }}
                components={{ b: <b /> }}
              />
            ) : (
              t("onboarding.flow.plan.generic")
            )}
          </HintLine>
          <span className="muted">{t("onboarding.flow.plan.cancel")}</span>
        </div>
        {confirming ? (
          // Back from paying: the billing service lifts the hold on its next pass, and the next step opens then. A line
          // of the card in place of its buttons, never a box inside it.
          <p className="onb__paid ac-iconline" role="status">
            <Spinner size={14} />
            <span>{t("standing.billing.paid")}</span>
          </p>
        ) : (
          <div className="onb__plan-acts">
            <Button variant="primary" loading={turnOn.isPending} disabled={skipping} onClick={() => turnOn.mutate()}>
              {t(personal ? "onboarding.flow.plan.ctaPersonal" : "onboarding.flow.plan.cta")}
            </Button>
            {offer && (
              <button
                type="button"
                className="ac-link"
                disabled={allPlans.isPending || skipping}
                onClick={() => allPlans.mutate()}
              >
                {t("onboarding.flow.plan.all")}
              </button>
            )}
            {next && <span className="muted">{t("onboarding.flow.plan.next")}</span>}
          </div>
        )}
      </section>
      {!confirming && (
        <p className="onb__skip">
          <button type="button" className="ac-link" disabled={skipping || turnOn.isPending} onClick={onSkip}>
            {t("onboarding.flow.plan.skip")}
          </button>
        </p>
      )}
    </>
  );
}

/** Each business type's chip leads with its icon, chosen or not (the chip darkens when chosen). */
const BUSINESS_ICONS: Record<BusinessType, IconName> = {
  agency: "bulb",
  store: "archiveBox",
  clinic: "calendar",
  software: "code",
  support: "message",
  services: "document",
  realestate: "home",
  infoproduct: "book",
  creator: "video",
  other: "more",
};
