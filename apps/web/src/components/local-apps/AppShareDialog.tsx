import {
  type AppAccessEntry,
  type AppAuthPolicy,
  type AppManifestV1,
  type AppScanReport,
  type AppVisibility,
  isValidSlug,
  type LocalApp,
  normalizeAppSlug,
  useAuthConfig,
  useChannels,
  useLocalAppAccess,
  useLocalAppSlugCheck,
  usePublishLocalApp,
  useRoles,
  useScanLocalApp,
  useUnpublishLocalApp,
  useUpdateLocalAppAccess,
} from "@dougbot/client";
import { isEveryone, sortRoles } from "@dougbot/client/lib/roles";
import {
  AccessDialog,
  type AccessLevel,
  type AccessSubject,
  Alert,
  Avatar,
  Button,
  Checkbox,
  Chip,
  Dialog,
  DialogBody,
  DialogFooter,
  Field,
  Icon,
  Input,
  RoleMark,
  Segmented,
  Spinner,
} from "@dougbot/ui";
import { useEffect, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDirectory } from "@/hooks/useDirectory";
import { useToast } from "@/lib/toast";
import { appLiveUrl, useLocalAppError } from "./words";

function defaultSlugFromName(name: string): string {
  const cleaned = name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  if (cleaned.length >= 3 && isValidSlug(cleaned)) return cleaned;
  return `app-${cleaned || "live"}`.slice(0, 36);
}

/**
 * Share & Publish modal for DougBot Apps:
 * - "Share with teammates" (`workspace`, plus fine-grained team access via `@dougbot/ui` `AccessDialog`)
 * - "Share with the world" (`public`, plus "Invited people only")
 * - Live debounced slug check, sign-in policy, anonymous inbox opt-in, and mandatory security scan preflight.
 */
export function AppShareDialog({
  open,
  orgId,
  app,
  rev,
  manifest,
  onClose,
}: {
  open: boolean;
  orgId: string;
  app: LocalApp;
  rev: number;
  manifest?: AppManifestV1;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const say = useLocalAppError();
  const auth = useAuthConfig().data;
  const hostingEnabled = Boolean(auth && auth.appsHosting !== false);
  const appsDomain = auth?.appsDomain ?? null;
  const appsHostPrefix = auth?.appsHostPrefix ?? null;

  const initialVisibility: AppVisibility =
    app.site?.visibility && app.site.visibility !== "private" ? app.site.visibility : "workspace";
  const [visibility, setVisibility] = useState<AppVisibility>(initialVisibility);
  const [authPolicy, setAuthPolicy] = useState<AppAuthPolicy>(app.site?.authPolicy ?? "optional");
  const [slugInput, setSlugInput] = useState<string>(() => app.site?.slug ?? defaultSlugFromName(app.name));
  const [debouncedSlug, setDebouncedSlug] = useState<string>(() => app.site?.slug ?? defaultSlugFromName(app.name));
  const [allowAnonInbox, setAllowAnonInbox] = useState<boolean>(app.site?.allowAnonInbox ?? false);
  const [searchable, setSearchable] = useState<boolean>(app.site?.searchable ?? false);
  const [ackWarnings, setAckWarnings] = useState(false);
  const [accessOpen, setAccessOpen] = useState(false);
  const [scanReport, setScanReport] = useState<AppScanReport | null>(null);

  const anonId = useId();
  const searchId = useId();
  const ackId = useId();
  const slugFieldId = useId();

  const scan = useScanLocalApp(orgId, app.id);
  const { mutateAsync: runScan } = scan;
  const publish = usePublishLocalApp(orgId, app.id);
  const unpublish = useUnpublishLocalApp(orgId, app.id);

  // Debounce slug availability lookups.
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSlug(normalizeAppSlug(slugInput)), 220);
    return () => clearTimeout(timer);
  }, [slugInput]);

  // Run security preflight scan whenever dialog opens or visibility/revision changes.
  useEffect(() => {
    if (!open || !hostingEnabled) return;
    setScanReport(null);
    setAckWarnings(false);
    let active = true;
    void runScan({ rev, visibility })
      .then((res) => {
        if (active) setScanReport(res.report);
      })
      .catch(() => {
        if (active) setScanReport(null);
      });
    return () => {
      active = false;
    };
  }, [open, hostingEnabled, rev, visibility, runScan]);

  const normalizedSlug = normalizeAppSlug(slugInput);
  const slugSyntaxOk = isValidSlug(normalizedSlug);
  const slugCheck = useLocalAppSlugCheck(
    orgId,
    debouncedSlug,
    app.id,
    open && hostingEnabled && debouncedSlug.length > 0,
  );

  const hasInboxCollection = Boolean(manifest?.collections?.some((c) => c.preset === "inbox"));
  const isPublished = Boolean(app.site?.currentReleaseId);
  const liveUrl = normalizedSlug ? appLiveUrl(normalizedSlug, appsDomain, appsHostPrefix) : "";
  const findings = scanReport?.findings ?? [];
  const blockedFindings = findings.filter((f) => f.severity === "block");
  const warnFindings = findings.filter((f) => f.severity === "warn");

  const slugReady =
    slugSyntaxOk &&
    debouncedSlug === normalizedSlug &&
    slugCheck.data?.slug === normalizedSlug &&
    slugCheck.data.available;

  const canPublishNow =
    hostingEnabled &&
    app.canPublish !== false &&
    Boolean(scanReport) &&
    !scanReport?.blocked &&
    slugReady &&
    (warnFindings.length === 0 || ackWarnings) &&
    !publish.isPending &&
    !scan.isPending;

  const findingLabel = (code: string, fallback: string): string =>
    String(t(`localApps.findings.${code}` as never, { defaultValue: fallback }));

  const handleCopyLink = async () => {
    if (!liveUrl) return;
    try {
      await navigator.clipboard.writeText(liveUrl);
      toast.show(t("localApps.share.copiedUrl"), "success");
    } catch {
      toast.show(liveUrl, "neutral");
    }
  };

  const handlePublish = async () => {
    if (!scanReport || !canPublishNow) return;
    const payload = {
      rev,
      htmlSha256: scanReport.htmlSha256,
      slug: normalizedSlug,
      visibility,
      authPolicy,
      allowAnonInbox: visibility === "public" && authPolicy === "optional" && allowAnonInbox,
      searchable: visibility === "public" && searchable,
      acknowledgeWarnings: warnFindings.length > 0 ? ackWarnings : true,
    };
    try {
      await publish.mutateAsync(payload);
      toast.show(t("localApps.share.publishedToast"), "success");
      onClose();
    } catch (error) {
      toast.show(say(error), "error");
    }
  };

  const handleUnpublish = async () => {
    try {
      await unpublish.mutateAsync();
      toast.show(t("localApps.share.unpublishedToast"), "neutral");
      onClose();
    } catch (error) {
      toast.show(say(error), "error");
    }
  };

  const slugHint = useMemo(() => {
    if (!normalizedSlug) return t("localApps.share.slugInvalid");
    if (!slugSyntaxOk) return t("localApps.share.slugInvalid");
    if (slugCheck.isFetching || debouncedSlug !== normalizedSlug) return t("localApps.share.slugChecking");
    if (slugCheck.data?.available) return t("localApps.share.slugAvailable");
    if (slugCheck.data?.reason === "taken") return t("localApps.share.slugTaken");
    return t("localApps.share.slugInvalid");
  }, [normalizedSlug, slugSyntaxOk, slugCheck.isFetching, slugCheck.data, debouncedSlug, t]);

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next) onClose();
        }}
        title={t("localApps.share.title", { name: app.name })}
        description={t("localApps.share.subtitle")}
        closeLabel={t("common.close")}
        width={560}
      >
        <DialogBody>
          {!hostingEnabled ? (
            <Alert tone="neutral" icon="info">
              {t("localApps.share.hostingDisabled")}
            </Alert>
          ) : (
            <div className="la-share">
              <div className="la-share__choices">
                <button
                  type="button"
                  aria-pressed={visibility === "workspace"}
                  className="la-share-choice"
                  data-selected={visibility === "workspace" || undefined}
                  onClick={() => setVisibility("workspace")}
                >
                  <span className="la-share-choice__head ac-iconline">
                    <Icon name="members" size={18} />
                    <span className="la-share-choice__title">{t("localApps.share.teammatesTitle")}</span>
                  </span>
                  <span className="la-share-choice__desc">{t("localApps.share.teammatesDesc")}</span>
                </button>

                <button
                  type="button"
                  aria-pressed={visibility === "public"}
                  className="la-share-choice"
                  data-selected={visibility === "public" || undefined}
                  onClick={() => setVisibility("public")}
                >
                  <span className="la-share-choice__head ac-iconline">
                    <Icon name="globe" size={18} />
                    <span className="la-share-choice__title">{t("localApps.share.worldTitle")}</span>
                  </span>
                  <span className="la-share-choice__desc">{t("localApps.share.worldDesc")}</span>
                </button>

                <button
                  type="button"
                  aria-pressed={visibility === "invited"}
                  className="la-share-choice"
                  data-selected={visibility === "invited" || undefined}
                  onClick={() => setVisibility("invited")}
                >
                  <span className="la-share-choice__head ac-iconline">
                    <Icon name="mail" size={18} />
                    <span className="la-share-choice__title">{t("localApps.share.invitedOption")}</span>
                  </span>
                  <span className="la-share-choice__desc">{t("localApps.share.invitedDesc")}</span>
                </button>
              </div>

              {visibility === "workspace" && (
                <div className="la-share__row">
                  <Button type="button" size="sm" variant="default" icon="members" onClick={() => setAccessOpen(true)}>
                    {t("localApps.share.teamAccessButton")}
                  </Button>
                </div>
              )}

              <Field
                label={t("localApps.share.urlLabel")}
                id={slugFieldId}
                error={normalizedSlug && (!slugSyntaxOk || slugCheck.data?.available === false) ? slugHint : undefined}
                example={
                  slugReady || slugCheck.isFetching ? (
                    <span className="la-share__slug-status">
                      {slugCheck.isFetching ? <Spinner /> : <Icon name="check" size={14} />}
                      <span>{slugHint}</span>
                    </span>
                  ) : undefined
                }
              >
                <div className="la-share__slug-row">
                  <Input
                    id={slugFieldId}
                    value={slugInput}
                    placeholder={t("localApps.share.slugPlaceholder")}
                    onChange={(e) => setSlugInput(e.target.value)}
                  />
                  <Button
                    type="button"
                    size="md"
                    variant="default"
                    icon="copy"
                    disabled={!slugSyntaxOk}
                    onClick={() => void handleCopyLink()}
                  >
                    {t("localApps.share.copyUrl")}
                  </Button>
                  {isPublished && app.site?.slug && (
                    <Button
                      type="button"
                      size="md"
                      variant="ghost"
                      icon="external"
                      onClick={() => {
                        const slug = app.site?.slug;
                        if (slug) window.open(appLiveUrl(slug, appsDomain, appsHostPrefix), "_blank", "noopener");
                      }}
                    >
                      {t("localApps.share.openLive")}
                    </Button>
                  )}
                </div>
                {liveUrl && <p className="la-share__preview-url">{liveUrl}</p>}
              </Field>

              {(visibility === "public" || visibility === "invited") && (
                <div className="la-share__section">
                  <span className="la-share__label">{t("localApps.share.authPolicyLabel")}</span>
                  <Segmented<AppAuthPolicy>
                    value={authPolicy}
                    onValueChange={setAuthPolicy}
                    label={t("localApps.share.authPolicyLabel")}
                    options={[
                      { value: "optional", label: t("localApps.share.authOptional") },
                      { value: "required", label: t("localApps.share.authRequired") },
                    ]}
                  />
                </div>
              )}

              {visibility === "public" && authPolicy === "optional" && hasInboxCollection && (
                <label htmlFor={anonId} className="la-share__check">
                  <Checkbox id={anonId} checked={allowAnonInbox} onCheckedChange={setAllowAnonInbox} />
                  <span className="la-share__check-text">
                    <span>{t("localApps.share.anonInboxLabel")}</span>
                    <span className="la-share__check-hint">{t("localApps.share.anonInboxHint")}</span>
                  </span>
                </label>
              )}

              {visibility === "public" && (
                <label htmlFor={searchId} className="la-share__check">
                  <Checkbox id={searchId} checked={searchable} onCheckedChange={setSearchable} />
                  <span className="la-share__check-text">
                    <span>{t("localApps.share.searchableLabel")}</span>
                  </span>
                </label>
              )}

              <div className="la-share__scan" aria-live="polite">
                {scan.isPending ? (
                  <div className="la-share__scan-line">
                    <Spinner />
                    <span>{t("localApps.share.scanRunning")}</span>
                  </div>
                ) : scanReport?.blocked ? (
                  <Alert tone="danger" icon="shield">
                    <strong>{t("localApps.share.scanBlockedTitle")}</strong>
                    <p className="la-share__scan-note">{t("localApps.share.scanBlockedText")}</p>
                    <ul className="la-share__findings">
                      {blockedFindings.map((f) => (
                        <li key={f.code}>{findingLabel(f.code, f.message)}</li>
                      ))}
                    </ul>
                  </Alert>
                ) : warnFindings.length > 0 ? (
                  <div className="la-share__warn-box">
                    <Alert tone="neutral" icon="alert">
                      <strong>{t("localApps.share.scanWarnTitle")}</strong>
                      <ul className="la-share__findings">
                        {warnFindings.map((f) => (
                          <li key={f.code}>{findingLabel(f.code, f.message)}</li>
                        ))}
                      </ul>
                    </Alert>
                    <label htmlFor={ackId} className="la-share__check">
                      <Checkbox id={ackId} checked={ackWarnings} onCheckedChange={setAckWarnings} />
                      <span className="la-share__check-text">
                        <span>{t("localApps.share.acknowledgeWarnings")}</span>
                      </span>
                    </label>
                  </div>
                ) : scanReport ? (
                  <div className="la-share__scan-line">
                    <Chip tone="done" icon="shield">
                      {t("localApps.share.scanPassed")}
                    </Chip>
                  </div>
                ) : null}
              </div>
            </div>
          )}
        </DialogBody>

        <DialogFooter>
          {isPublished && (
            <Button
              type="button"
              variant="ghost"
              disabled={unpublish.isPending}
              loading={unpublish.isPending}
              onClick={() => void handleUnpublish()}
            >
              {t("localApps.share.unpublishAction")}
            </Button>
          )}
          <Button type="button" variant="default" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          {hostingEnabled && (
            <Button
              type="button"
              variant="primary"
              disabled={!canPublishNow}
              loading={publish.isPending}
              onClick={() => void handlePublish()}
            >
              {publish.isPending
                ? t("localApps.share.publishing")
                : isPublished
                  ? t("localApps.share.republishAction", { rev })
                  : t("localApps.share.publishAction")}
            </Button>
          )}
        </DialogFooter>
      </Dialog>

      {accessOpen && <AppTeamAccessDialog orgId={orgId} appId={app.id} onClose={() => setAccessOpen(false)} />}
    </>
  );
}

function AppTeamAccessDialog({ orgId, appId, onClose }: { orgId: string; appId: string; onClose: () => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const say = useLocalAppError();
  const roles = useRoles(orgId);
  const channels = useChannels(orgId);
  const dir = useDirectory(orgId);
  const accessQuery = useLocalAppAccess(orgId, appId);
  const updateAccess = useUpdateLocalAppAccess(orgId, appId);

  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    if (!accessQuery.data || hydrated) return;
    const next = new Set<string>();
    for (const entry of accessQuery.data) {
      const prefix = entry.subjectType === "role" ? "r:" : entry.subjectType === "channel" ? "c:" : "u:";
      next.add(`${prefix}${entry.subjectId}`);
    }
    setPicked(next);
    setHydrated(true);
  }, [accessQuery.data, hydrated]);

  const useLevel: AccessLevel<"use"> = { value: "use", label: t("localApps.openInWorkspace") };

  const subjects: AccessSubject[] = [
    ...sortRoles((roles.data?.roles ?? []).filter((r) => !isEveryone(r))).map((r) => ({
      id: `r:${r.id}`,
      name: r.name,
      detail: t("editors.access.roleDetail"),
      group: t("editors.access.roles"),
      lead: <RoleMark color={r.color} icon={r.icon} size={24} />,
    })),
    ...(channels.data ?? []).map((ch) => ({
      id: `c:${ch.id}`,
      name: `#${ch.name}`,
      detail: ch.visibility,
      group: t("common.channels", { defaultValue: "Channels" }),
      lead: <Icon name="channel" size={18} />,
    })),
    ...dir.members.map((m) => ({
      id: `u:${m.userId}`,
      name: m.name,
      detail: m.email,
      group: t("editors.access.people"),
      lead: <Avatar kind="person" size="sm" name={m.name} imageUrl={m.image} />,
    })),
  ];

  const handleSave = () => {
    const entries: AppAccessEntry[] = [...picked].map((token) => {
      if (token.startsWith("r:")) return { subjectType: "role", subjectId: token.slice(2), role: "use" };
      if (token.startsWith("c:")) return { subjectType: "channel", subjectId: token.slice(2), role: "use" };
      return { subjectType: "user", subjectId: token.slice(2), role: "use" };
    });
    updateAccess.mutate(entries, {
      onSuccess: () => {
        toast.show(t("localApps.share.teamAccessSaved"), "success");
        onClose();
      },
      onError: (err) => toast.show(say(err), "error"),
    });
  };

  return (
    <AccessDialog<"use">
      title={t("localApps.share.teamAccessTitle")}
      description={t("localApps.share.teamAccessSubtitle")}
      base={[]}
      subjects={subjects}
      levelOf={(s) => (picked.has(s.id) ? "use" : undefined)}
      levelsFor={() => [useLevel]}
      onLevelChange={(s, next) => {
        setPicked((prev) => {
          const out = new Set(prev);
          if (next) out.add(s.id);
          else out.delete(s.id);
          return out;
        });
      }}
      labels={{
        add: t("editors.access.add"),
        addList: t("editors.access.add"),
        addSearch: t("editors.access.addSearch"),
        noResults: t("editors.access.noMatch"),
        removeOf: (name) => t("common.removeName", { name }),
        levelOf: (name) => t("editors.access.levelOf", { name }),
        close: t("common.close"),
        cancel: t("common.cancel"),
        save: t("common.save"),
      }}
      saving={updateAccess.isPending}
      onSave={handleSave}
      onClose={onClose}
    />
  );
}
