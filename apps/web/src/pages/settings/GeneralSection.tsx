import type { OrgSettings } from "@dougbot/client";
import { useServerTelemetry, useSetServerTelemetry, useSettings, useUpdateSettings } from "@dougbot/client";
import { FIELD_LIMITS } from "@dougbot/client/lib/field-limits";
import { can } from "@dougbot/client/lib/permissions";
import { settingsSectionNameKey, settingsSectionTextKey } from "@dougbot/client/lib/personal-view";
import { isPersonal, modeKey } from "@dougbot/client/lib/workspace-mode";
import {
  Button,
  Card,
  CardHeader,
  Dialog,
  DialogBody,
  Icon,
  InfoHint,
  Input,
  overLimit,
  PageHeader,
  Switch,
  Textarea,
} from "@dougbot/ui";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { WorkspaceApprovalsRow } from "@/components/ApprovalsLevelDialog";
import { ChannelLeadCard } from "@/components/ChannelLeadCard";
import { CommonInstructionsCard } from "@/components/CommonInstructionsCard";
import { DeleteWorkspaceDialog } from "@/components/DeleteWorkspace";
import { InstinctModeCard } from "@/components/InstinctModeCard";
import { MemoryReviewCard } from "@/components/MemoryReviewCard";
import { useOrg } from "@/components/org-context";
import { OrgLogoDialog, OrgMark } from "@/components/ProfilePhoto";
import { ProjectManagementCard } from "@/components/ProjectManagementCard";
import { SeparateOperationCard } from "@/components/SeparateOperationCard";
import { TeamMemoryCard } from "@/components/TeamMemory";
import { OpenPrefsButton, useLocalServerHere } from "@/components/ThisMac";
import { WorkspaceModeDialog } from "@/components/WorkspaceModeDialog";
import { WorkspaceToolsCard } from "@/components/WorkspaceTools";
import { ZoneSelect } from "@/components/ZoneSelect";
import { useTextLimit } from "@/hooks/useTextLimit";
import { useOpenParam } from "@/lib/open-param";

/**
 * Geral: the org's rows, the context every agent reads, then a
 * tile per area with how it is now. Every change saves by itself: name on blur, zone on pick, context
 * while typing. In a personal workspace it is About you (ADR 0159 §3): the context first, in the person's words, then
 * the time zone, name, checks and mode, and no tiles.
 */
export function GeneralSection() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const settings = useSettings(org.id);
  const update = useUpdateSettings(org.id);
  const editable = can(org, "configure");
  const personal = isPersonal(org);
  const [name, setName] = useState("");
  const [context, setContext] = useState("");
  const [timezone, setTimezone] = useState("");
  const [logo, setLogo] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [saved, setSaved] = useState(false);
  const loaded = useRef<string | null>(null);
  const contextTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const savedTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const contextRef = useRef<HTMLTextAreaElement>(null);
  const contextLimit = useTextLimit(FIELD_LIMITS.workspaceContext);
  // Filled once per org: a refetch after a save must not undo what is being typed.
  useEffect(() => {
    if (!settings.data || loaded.current === org.id) return;
    loaded.current = org.id;
    setName(settings.data.name);
    setContext(settings.data.context);
    setTimezone(settings.data.timezone);
  }, [settings.data, org.id]);
  useEffect(
    () => () => {
      clearTimeout(contextTimer.current);
      clearTimeout(savedTimer.current);
    },
    [],
  );

  const save = (patch: Partial<OrgSettings>) => {
    if (!editable) return;
    update.mutate(patch, {
      onSuccess: () => {
        setSaved(true);
        clearTimeout(savedTimer.current);
        savedTimer.current = setTimeout(() => setSaved(false), 1800);
      },
    });
  };
  const saveName = () => {
    const next = name.trim();
    if (!next) {
      setName(settings.data?.name ?? "");
      return;
    }
    if (next !== settings.data?.name) save({ name: next });
  };
  const changeContext = (value: string) => {
    setContext(value);
    clearTimeout(contextTimer.current);
    if (overLimit(value, contextLimit)) return;
    contextTimer.current = setTimeout(() => save({ context: value }), 800);
  };
  const flushContext = () => {
    clearTimeout(contextTimer.current);
    if (settings.data && context !== settings.data.context && !overLimit(context, contextLimit)) save({ context });
  };
  const addIdea = (label: string) => {
    const value = `${context.replace(/\s*$/, "")}${context.trim() ? "\n\n" : ""}${label}: `;
    changeContext(value);
    requestAnimationFrame(() => {
      const el = contextRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(value.length, value.length);
    });
  };
  const ideas = (["who", "now", "never"] as const).map((k) => t(modeKey(org, `settings.contextIdeas.${k}` as const)));
  const orgName = name.trim() || org.name;
  const contextTitle = t(modeKey(org, "settings.contextTitle"), { name: orgName });
  const missing = ideas.filter((label) => !context.toLowerCase().includes(label.toLowerCase()));
  const actionCheck = t(modeKey(org, "settings.actionCheck"));

  // Personal (ADR 0159 §3): About you, the context first; the logo, which a personal workspace shows nowhere it
  // matters, stays a team's row (switching to team brings it back).
  const logoRow = !personal && (
    <div className="settings-row ac-actrow" data-setting="org-logo">
      <div className="settings-row__text ac-actrow__text">
        <span className="settings-row__label">{t("orgLogo.label")}</span>
      </div>
      <div className="settings-row__control">
        <OrgMark logo={org.logo} size={32} className="settings__org-logo" />
        {editable && (
          <Button size="sm" type="button" onClick={() => setLogo(true)}>
            {org.logo ? t("orgLogo.change") : t("orgLogo.add")}
          </Button>
        )}
      </div>
    </div>
  );
  const nameRow = (
    <div className="settings-row ac-actrow">
      <div className="settings-row__text ac-actrow__text">
        <label className="settings-row__label" htmlFor="set-name">
          {t(modeKey(org, "settings.name"))}
        </label>
      </div>
      <div className="settings-row__control">
        <Input
          id="set-name"
          spellCheck={false}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onBlur={saveName}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
          readOnly={!editable}
        />
      </div>
    </div>
  );
  const zoneRow = (
    <div className="settings-row ac-actrow" data-setting="org-timezone">
      <div className="settings-row__text ac-actrow__text">
        <span className="ac-hintline">
          <span className="settings-row__label">{t("settings.timezone")}</span>
          <InfoHint name={t("common.about", { label: t("settings.timezone") })}>{t("settings.timezoneHelp")}</InfoHint>
        </span>
      </div>
      <div className="settings-row__control">
        <ZoneSelect
          value={timezone || "UTC"}
          onChange={(zone) => {
            setTimezone(zone);
            if (zone !== settings.data?.timezone) save({ timezone: zone });
          }}
          disabled={!editable}
          aria-label={t("settings.timezone")}
        />
      </div>
    </div>
  );
  const checkRow = (
    <div className="settings-row ac-actrow">
      <div className="settings-row__text ac-actrow__text">
        <span className="ac-hintline">
          <label className="settings-row__label" htmlFor="set-action-check">
            {actionCheck}
          </label>
          <InfoHint name={t("common.about", { label: actionCheck })} id="set-action-check-hint">
            {t(modeKey(org, "settings.actionCheckHelp"))}
          </InfoHint>
        </span>
      </div>
      <div className="settings-row__control">
        <Switch
          id="set-action-check"
          checked={settings.data?.actionCheck ?? true}
          onCheckedChange={(on) => save({ actionCheck: on })}
          disabled={!editable || !settings.data}
          aria-describedby="set-action-check-hint"
        />
      </div>
    </div>
  );
  // Who the workspace is for (ADR 0159 §4): the mode it is in now and, for who configures it, the switch to the other.
  const modeRow = (
    <div className="settings-row ac-actrow" data-setting="org-mode">
      <div className="settings-row__text ac-actrow__text">
        <span className="ac-hintline">
          <span className="settings-row__label">{t("settings.mode.label")}</span>
          <InfoHint name={t("common.about", { label: t("settings.mode.label") })}>
            {t(personal ? "settings.mode.personalHelp" : "settings.mode.teamHelp")}
          </InfoHint>
        </span>
      </div>
      <div className="settings-row__control">
        <span className="settings-row__value">{t(personal ? "settings.mode.personal" : "settings.mode.team")}</span>
        {editable && (
          <Button size="sm" type="button" onClick={() => setSwitching(true)}>
            {t(personal ? "settings.mode.toTeam" : "settings.mode.toPersonal")}
          </Button>
        )}
      </div>
    </div>
  );
  const workspaceCard = (
    <Card aria-label={t(modeKey(org, "settings.orgTitle"))}>
      <div className="settings-rows">
        {personal ? zoneRow : logoRow}
        {nameRow}
        {!personal && zoneRow}
        {checkRow}
        <WorkspaceApprovalsRow />
        {modeRow}
      </div>
    </Card>
  );
  const contextCard = (
    <Card aria-labelledby="sec-context">
      <CardHeader
        id="sec-context"
        icon="agent"
        title={contextTitle}
        hint={{
          name: t("common.about", { label: contextTitle }),
          text: t("common.joinSentences", {
            a: t("settings.contextSubtitle"),
            b: t(modeKey(org, "settings.contextHelp"), { name: orgName }),
          }),
        }}
      />
      <Textarea
        ref={contextRef}
        rows={7}
        limit={contextLimit}
        value={context}
        onChange={(e) => changeContext(e.target.value)}
        onBlur={flushContext}
        readOnly={!editable}
        placeholder={t(modeKey(org, "settings.contextPlaceholder"))}
        aria-label={t(modeKey(org, "settings.context"))}
      />
      {editable && missing.length > 0 && (
        <div className="settings-ideas">
          <span>{t("settings.contextMissing")}</span>
          {missing.map((label) => (
            <Button key={label} size="sm" variant="ghost" icon="plus" onClick={() => addIdea(label)}>
              {label}
            </Button>
          ))}
        </div>
      )}
    </Card>
  );

  return (
    <>
      <PageHeader
        level={2}
        title={<span className="settings__tabtitle">{t(settingsSectionNameKey(org, "general"))}</span>}
        meta={t(settingsSectionTextKey(org, "general"))}
        actions={
          <span className="settings__saved" data-on={saved || undefined} role="status">
            {saved && (
              <>
                <Icon name="check" size={16} />
                {t("settings.savedShort")}
              </>
            )}
          </span>
        }
      />
      {!editable && <p className="page__note">{t("settings.readOnly")}</p>}

      {personal ? contextCard : workspaceCard}
      {personal ? workspaceCard : contextCard}
      <CommonInstructionsCard />
      <InstinctModeCard />
      <ProjectManagementCard />
      <MemoryReviewCard />
      {!personal && <ChannelLeadCard />}
      <WorkspaceToolsCard />

      <TeamMemoryCard />
      {!personal && <SeparateOperationCard />}

      <UsageStatisticsCard />
      {org.role === "owner" && !org.deletion && <DeleteWorkspaceCard />}
      <OrgLogoDialog open={logo} onClose={() => setLogo(false)} />
      <WorkspaceModeDialog
        open={switching}
        to={personal ? "team" : "personal"}
        onClose={() => setSwitching(false)}
        onSwitched={(next) => setName(next.name)}
      />
    </>
  );
}

/**
 * Owners, at the bottom of Geral: deleting the workspace. Its dialog is kept in the address (`?delete=1`), which the
 * phone, the account's blockers and a sign-in again open.
 */
function DeleteWorkspaceCard() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const [open, setOpen] = useOpenParam("delete");
  return (
    <Card aria-labelledby="sec-delete" className="settings-danger">
      <CardHeader
        id="sec-delete"
        icon="trash"
        title={t("deleteOrg.card.title")}
        subtitle={t("deleteOrg.card.text", { name: org.name })}
        action={
          <Button size="sm" variant="danger" onClick={() => setOpen(1)}>
            {t("deleteOrg.card.button")}
          </Button>
        }
      />
      <DeleteWorkspaceDialog org={org} open={open !== null} onClose={() => setOpen(null)} />
    </Card>
  );
}

/**
 * The usage report's switch (ADR 0060 §5): the title, the switch and "Ver o que é enviado". Only the
 * installation's owner gets it (the API answers `null` to everyone else, and on DougBot itself).
 */
function UsageStatisticsCard() {
  const { t } = useTranslation();
  const telemetry = useServerTelemetry();
  const set = useSetServerTelemetry();
  const [open, setOpen] = useState(false);
  const here = useLocalServerHere();
  const data = telemetry.data;
  if (!data) return null;
  // Switched off in the app that runs this server: on that very computer, its Preferences › Servers one click away.
  const inApp = data.envOff && data.report.install === "desktop" && here;
  return (
    <Card aria-labelledby="sec-telemetry">
      <CardHeader
        id="sec-telemetry"
        icon="chart"
        title={t("settings.telemetry.title")}
        action={
          <Button
            variant="link"
            onClick={() => {
              setOpen(true);
              void telemetry.refetch();
            }}
          >
            {t("settings.telemetry.see")}
          </Button>
        }
      />
      <div className="settings-rows">
        <div className="settings-row ac-actrow">
          <div className="settings-row__text ac-actrow__text">
            <span className="ac-hintline">
              <label className="settings-row__label" htmlFor="set-telemetry">
                {t("settings.telemetry.label")}
              </label>
              <InfoHint name={t("common.about", { label: t("settings.telemetry.label") })} id="set-telemetry-hint">
                {t("settings.telemetry.help")}
              </InfoHint>
            </span>
            {inApp ? (
              <span className="settings-row__status ac-actline">
                <span id="set-telemetry-help">{t("settings.telemetry.envOffHere")}</span>
                <OpenPrefsButton tab="servers">{t("machines.thisMac.openServers")}</OpenPrefsButton>
              </span>
            ) : (
              data.envOff && (
                <span className="settings-row__status" id="set-telemetry-help">
                  {t(
                    data.report.install === "desktop"
                      ? "settings.telemetry.envOffDesktop"
                      : "settings.telemetry.envOff",
                  )}
                </span>
              )
            )}
          </div>
          <div className="settings-row__control">
            <Switch
              id="set-telemetry"
              checked={data.enabled && !data.envOff}
              onCheckedChange={(on) => set.mutate(on)}
              disabled={data.envOff || set.isPending}
              aria-describedby={data.envOff ? "set-telemetry-hint set-telemetry-help" : "set-telemetry-hint"}
            />
          </div>
        </div>
      </div>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title={t("settings.telemetry.dialogTitle")}
        description={t("settings.telemetry.dialogText")}
        closeLabel={t("common.close")}
        width={560}
      >
        <DialogBody>
          <pre className="md__code" style={{ margin: 0, maxHeight: 420 }}>
            {JSON.stringify(data.report, null, 2)}
          </pre>
        </DialogBody>
      </Dialog>
    </Card>
  );
}
