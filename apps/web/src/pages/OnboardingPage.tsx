import {
  ApiError,
  keys,
  type Me,
  meQuery,
  useAiStatus,
  useApplyTeamTemplate,
  useAuthConfig,
  useDougTemplate,
  useDougUnavailable,
  useTeamTemplates,
} from "@dougbot/client";
import { billingHoldOf } from "@dougbot/client/lib/billing";
import { accountOutOfReach } from "@dougbot/client/lib/deletion";
import { errorCode, errorText } from "@dougbot/client/lib/errors";
import { settingUp } from "@dougbot/client/lib/guards";
import { sendsEmail } from "@dougbot/client/lib/join-requests";
import { type AiChoice, teamThinks } from "@dougbot/client/lib/no-ai";
import {
  type CompanyAnswers,
  companyContext,
  companyOf,
  type OnboardingStepId,
  railState,
  stepIndex,
} from "@dougbot/client/lib/onboarding";
import { can } from "@dougbot/client/lib/permissions";
import { finishOnboarding, isRightHand } from "@dougbot/client/lib/right-hand";
import { browserTimezone } from "@dougbot/client/lib/routines";
import { aboutContext, teamFailureText } from "@dougbot/client/lib/team-plan";
import { suggestTunnelName, validTunnelName } from "@dougbot/client/lib/tunnel-name";
import { isPersonal } from "@dougbot/client/lib/workspace-mode";
import { Avatar, Button, Field, Icon, Input, Locked, Logo, Menu, MenuItem, Textarea } from "@dougbot/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useAuth } from "@/auth/context";
import { BillingLinkButton } from "@/components/BillingLinkButton";
import { DeleteAccountDialog } from "@/components/DeleteAccount";
import { DeleteWorkspaceDialog } from "@/components/DeleteWorkspace";
import { BootSplash } from "@/components/DougScreens";
import { DougUnavailable } from "@/components/DougUnavailable";
import { LanguageSelect } from "@/components/LanguageSelect";
import { ErrorState } from "@/components/Loading";
import { OrgProvider } from "@/components/org-context";
import { useSignOut } from "@/hooks/useSignOut";
import { localePatch, rememberLocale } from "@/i18n";
import { ARRIVAL_BETA_ONLY, ARRIVAL_PARAM } from "@/lib/arrival";
import { showWorkspaceReady } from "@/lib/doug-moments";
import { sendNewLink } from "@/lib/email-confirmation";
import { useOpenParam } from "@/lib/open-param";
import { usePaidReturn } from "@/lib/paid-return";
import { usePlanOffer } from "@/lib/plan-offer";
import { returnPlace } from "@/lib/return-to";
import { STORAGE_KEYS, sessionStore, storage } from "@/lib/storage";
import { useToast } from "@/lib/toast";
import { AiHost, AiStep, FirstComputer } from "./onboarding/AiStep";
import {
  BackButton,
  BusinessSelect,
  DougTeamPick,
  FirstRunHead,
  FirstRunLaunch,
  FirstRunStep,
  IncludedDoug,
  TemplateGrid,
  TypeCards,
  templateChoices,
} from "./onboarding/FirstRun";
import { PeopleStep } from "./onboarding/PeopleStep";
import { PlanStep } from "./onboarding/steps";
import "./onboarding.css";

/** Back from paying, `/me` is asked again this often until the hold lifts (as the hold's banner does). */
const PAID_POLL_MS = 5000;
/** On the AI step, its status is read this often: a connection made in another tab moves it on. */
const AI_POLL_MS = 10_000;

/** The screens, in order: what the workspace is for, the company, a ready-made team, the plan, the AI, the people. */
type Screen = "type" | "company" | "template" | "plan" | "ai" | "people";

/**
 * The first run (docs/adr/doug-0042-onboarding-curto.md, addendum 2026-11-26): DougBot's desktop first run on the web,
 * one question a screen, centered under the team, with what a workspace on a shared server needs besides.
 *
 * 1. **Pessoal or Profissional**, two cards (ADR 0159's `mode`). Pessoal makes the workspace at once: the person and
 *    the Doug, no company to describe, no invitations.
 * 2. **The company** (Profissional only): its name, what it does in one tap, its site or Instagram if it has one,
 *    saved as the workspace's context (`companyContext`).
 * 3. **Agents**, optional: the Doug team one by one (docs/adr/doug-0051-team-by-business.md), or a ready-made
 *    team. Personal spaces start with just Doug selected.
 * 4. **The plan**, only where the workspace waits for its first one (DougBot Cloud).
 * 5. **The AI**: the arrival's choices (ADR 0160) and "Conectar depois". A workspace that thinks already skips it.
 * 6. **The people** (Profissional only), optional.
 *
 * Then the team again while it opens, and the conversation with the Doug, where its first task waits
 * (docs/adr/doug-0041-doug-defaults.md). Each screen is read from the workspace's own data and the furthest stored
 * step (`railState`, `onboardingStepOf`), so a workspace left anywhere, by this page or by an older one, resumes there.
 */
export function OnboardingPage() {
  const { t, i18n } = useTranslation();
  const api = useApi();
  const auth = useAuth();
  const { signOut } = useSignOut();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();

  // Back only revisits saved answers. The server keeps the furthest step for a reload.
  const [review, setReview] = useState<"company" | "template" | "ai" | null>(null);
  const [picked, setPicked] = useState<AiChoice | null>(null);
  const [showGallery, setShowGallery] = useState(false);
  const [pro, setPro] = useState(false);
  const [nameTyped, setName] = useState<string | null>(null);
  const [companyTyped, setCompany] = useState<CompanyAnswers | null>(null);
  // Made here; else the one this person is setting up (another tab, a visit cut short), which resumes.
  const [created, setCreated] = useState<{ orgId: string; generalChannelId: string } | null>(null);
  const createdRef = useRef<{ orgId: string; generalChannelId: string } | null>(null);
  const [deleting, setDeleting] = useOpenParam("delete");
  const [account, setAccount] = useOpenParam("account");
  const titleRef = useRef<HTMLHeadingElement>(null);
  // Which way the last step went: forward slides the next screen in from the end, back from the start.
  const moved = useRef<{ screen: string; at: number; dir: "fwd" | "back" }>({ screen: "", at: -1, dir: "fwd" });

  const me = useQuery({ ...meQuery(api), refetchOnWindowFocus: "always" });
  const config = useAuthConfig();
  const authConfig = config.data;
  const unfinished = me.data?.organizations.find(settingUp);
  // Finished and on its way into the workspace, `/me` no longer says a step: the workspace stays until it opens.
  const leaving = useRef(false);
  const lastTarget = useRef<{ orgId: string; generalChannelId: string } | null>(null);
  const target =
    created ??
    (unfinished?.onboarding
      ? { orgId: unfinished.id, generalChannelId: unfinished.onboarding.generalChannelId }
      : leaving.current
        ? lastTarget.current
        : null);
  lastTarget.current = target;
  const orgId = target?.orgId ?? null;
  const mine = me.data?.organizations.find((o) => o.id === orgId);
  const personal = isPersonal(mine);
  const settings = useQuery({
    queryKey: keys.settings(orgId ?? ""),
    queryFn: () => api.orgs.settings(orgId ?? ""),
    enabled: orgId !== null,
    refetchOnWindowFocus: "always",
  });
  const agents = useQuery({
    queryKey: keys.agents(orgId ?? ""),
    queryFn: () => api.agents.list(orgId ?? ""),
    enabled: orgId !== null,
    refetchOnWindowFocus: "always",
  });
  const lodi = agents.data?.find(isRightHand);
  const team = (agents.data ?? []).filter((a) => !isRightHand(a));
  const context = settings.data?.context?.trim() ?? "";
  const company = companyTyped ?? companyOf(t, context);
  const name = nameTyped ?? mine?.name ?? "";
  const [customLabel, setCustomLabel] = useState<string | null>(null);
  const shortcut = customLabel ?? suggestTunnelName(name);
  const reserve = useMutation({
    meta: { silent: true },
    mutationFn: (label: string) => api.account.reserveTunnelAlias(label),
  });
  const passed = mine?.onboarding?.step;
  const held = billingHoldOf(mine?.standing) === "payment";
  const paid = usePaidReturn(orgId ?? "", held);
  useQuery({ ...meQuery(api), enabled: paid, refetchInterval: PAID_POLL_MS });

  // Whether the Doug and its team think: the AI step's answer, read again when the agents change.
  const ids = lodi ? [lodi.id, ...team.map((a) => a.id)] : [];
  const [polling, setPolling] = useState(false);
  const status = useAiStatus(orgId ?? "", orgId !== null && lodi !== undefined, polling ? AI_POLL_MS : false);
  const idsKey = ids.join(",");
  const readFor = useRef(idsKey);
  useEffect(() => {
    if (readFor.current === idsKey) return;
    const before = readFor.current;
    readFor.current = idsKey;
    if (before !== "" && orgId) void qc.invalidateQueries({ queryKey: keys.aiStatus(orgId) });
  }, [idsKey, orgId, qc]);
  const lastStatus = teamThinks(ids, status.data);
  const thinks = status.isStale && status.isFetching ? undefined : lastStatus;

  const rail = railState({
    orgId,
    standing: mine?.standing,
    billingUrl: authConfig?.billingUrl,
    context,
    team: team.length,
    picked: null,
    personal,
    funnel: { thinks, passed, localOnly: !authConfig || authConfig.localOnly },
  });
  const loaded =
    orgId === null ||
    (settings.data !== undefined &&
      agents.data !== undefined &&
      mine !== undefined &&
      (authConfig !== undefined || config.isError));
  // The AI decides between its screen and opening: until it is read, the screen on view stays.
  const deciding =
    lodi !== undefined && thinks === undefined && !status.isError && (rail.at === "ai" || rail.at === "open");
  const screenOf = (at: typeof rail.at): Screen | "open" =>
    at === "name" ? (orgId === null && !pro ? "type" : "company") : at === "team" ? "template" : at;
  const lastScreen = useRef<Screen | "open" | null>(null);
  const reached = screenOf(rail.at);
  const connected = (picked !== null || review === "ai") && lastStatus === true && !rail.waitsForPlan;
  const revisiting = review && orgId && reached !== "plan" ? review : null;
  const screen =
    deciding || leaving.current ? (lastScreen.current ?? reached) : connected ? "ai" : (revisiting ?? reached);
  useEffect(() => {
    if (loaded && !deciding && !leaving.current) lastScreen.current = screen;
  });
  useEffect(() => setPolling(screen === "ai"), [screen]);
  const plans = usePlanOffer(i18n.language);
  const known = loaded && !(deciding && lastScreen.current === null) && !(screen === "plan" && plans.loading);

  // Individual picks in either mode, plus the gallery for this workspace.
  const canChoose = can(mine, "create_agents");
  const onTemplates = canChoose && orgId !== null && (screen === "template" || screen === "company");
  const gallery = useTeamTemplates(orgId ?? "", i18n.language, onTemplates);
  const doug = useDougTemplate(orgId ?? "", i18n.language, onTemplates);
  // A server that should offer the whole team and can't for now says why, over the teams it has.
  const dougAway = useDougUnavailable(orgId ?? "", i18n.language, onTemplates);
  const choices = templateChoices(gallery.data ?? [], personal ? null : company.business);
  const apply = useApplyTeamTemplate(orgId ?? "");
  const hasPicks = doug.data?.members.some((m) => !m.rightHand) === true;
  const picking = hasPicks && !(personal && showGallery);
  const [applying, setApplying] = useState<string | null>(null);

  // On DougBot Cloud, while sign-up is by invitation, only accounts early access allowed make workspaces (ADR 0078).
  const inviteOnly = me.data?.user.canCreateWorkspace === false && orgId === null;
  const emails = sendsEmail(authConfig);
  const email = me.data?.user.email ?? "";
  const [sentTo] = useState(() => sessionStore.get(STORAGE_KEYS.confirmationSent));
  const verified = me.data?.user.emailVerified === true;
  const confirmationSent = email !== "" && sentTo === email && !verified;
  const confirmFirst = inviteOnly && emails && email !== "" && !verified && !confirmationSent;
  useEffect(() => {
    if (verified) sessionStore.remove(STORAGE_KEYS.confirmationSent);
  }, [verified]);
  const resend = useMutation({ mutationFn: () => sendNewLink({ auth, t, show: toast.show }, email) });

  // Someone who already has a workspace can give up on a new one: back to the one they were in.
  const others = (me.data?.organizations ?? []).filter((o) => o.id !== orgId && !settingUp(o));
  const leaveTo = others.find((o) => o.id === storage.get(STORAGE_KEYS.lastOrg)) ?? others[0];

  /** A step the server saved, in `/me` as it answered, where the screens read it. */
  const remember = (id: string, saved: { step: OnboardingStepId } | null) => {
    const now = qc.getQueryData<Me>(keys.me);
    if (!saved || !now) return;
    const organizations = now.organizations.map((o) =>
      o.id === id && o.onboarding ? { ...o, onboarding: { ...o.onboarding, step: saved.step } } : o,
    );
    qc.setQueryData<Me>(keys.me, { ...now, organizations });
  };
  /** Kept as the furthest step: "agents" for no ready-made team, "plan" once shown, "ai" for its "later". */
  const keep = useMutation({
    meta: { silent: true },
    mutationFn: async ({ id, step }: { id: string; step: OnboardingStepId }) => ({
      id,
      saved: await api.orgs.saveOnboarding(id, { step }),
    }),
    onSuccess: ({ id, saved }) => {
      remember(id, saved);
      setReview(null);
    },
    onError: (e) => toast.show(errorText(t, e), "error"),
  });
  useEffect(() => {
    if (!known || !orgId || screen !== "plan" || !held || keep.isPending) return;
    if (passed !== undefined && stepIndex(passed) >= stepIndex("plan")) return;
    keep.mutate({ id: orgId, step: "plan" });
  });

  // The workspace is created once, on choosing personal use or submitting the company.
  const create = useMutation({
    meta: { silent: true },
    onError: (e) => {
      if (errorCode(e) !== "org.create_unpaid") toast.show(errorText(t, e), "error");
    },
    onSuccess: () => setReview(review === "company" ? "template" : null),
    mutationFn: async (mode: "personal" | "team") => {
      let made: { orgId: string; generalChannelId: string } | null = null;
      let now: Me | undefined;
      const zone = browserTimezone();
      const existingId = orgId ?? createdRef.current?.orgId ?? null;
      if (!existingId) {
        const res = await api.orgs.create({
          name: mode === "personal" ? name.trim() || t("onboarding.personal.name") : name.trim(),
          ...(mode === "personal" ? { mode: "personal" as const } : {}),
          timezone: zone ?? "UTC",
          memberTimezone: zone ?? undefined,
        });
        made = { orgId: res.organization.id, generalChannelId: res.generalChannelId };
        createdRef.current = made;
        now = res.me;
      } else {
        if (createdRef.current) made = createdRef.current;
        if (mode === "team") await api.orgs.updateSettings(existingId, { name: name.trim() });
      }
      const id = made?.orgId ?? existingId ?? "";
      try {
        if (mode === "team") await api.orgs.updateSettings(id, { context: companyContext(t, company) });
        await Promise.all([
          qc.prefetchQuery({ staleTime: 0, queryKey: keys.settings(id), queryFn: () => api.orgs.settings(id) }),
          qc.prefetchQuery({ queryKey: keys.agents(id), queryFn: () => api.agents.list(id) }),
        ]);
        if (now) qc.setQueryData(keys.me, now);
        else await qc.invalidateQueries({ queryKey: keys.me });
        if (made) setCreated(made);
      } catch (err) {
        if (made) setCreated(made);
        throw err;
      }
    },
  });

  const open = useMutation({
    // "invited": the people's invitations sent; anything else lands the same way.
    mutationFn: async (how: "done" | "later" | "invited" | "skipped") => {
      if (!target) return;
      leaving.current = true;
      if (how === "invited") await api.orgs.saveOnboarding(target.orgId, { step: "team" });
      const done = await finishOnboarding(api, target.orgId);
      sessionStore.remove(STORAGE_KEYS.confirmationSent);
      if (done.me) qc.setQueryData(keys.me, done.me);
      else await qc.invalidateQueries({ queryKey: keys.me });
      // Over the workspace it opens: the Doug rises into his tile, which turns into this workspace's icon.
      const made = done.me?.organizations.find((o) => o.id === target.orgId);
      showWorkspaceReady(made?.name ?? name.trim(), made?.logo ?? null);
      const params = { orgId: target.orgId };
      // The AI was offered here (or the plan left, which the Doug's card leads with): the beta notice alone.
      const search = { [ARRIVAL_PARAM]: ARRIVAL_BETA_ONLY } as never;
      // The conversation with the Doug, where its first task waits.
      if (done.agentId)
        await navigate({ to: "/org/$orgId/dm/agent/$agentId", params: { ...params, agentId: done.agentId }, search });
      else
        await navigate({
          to: "/org/$orgId/c/$channelId",
          params: { ...params, channelId: target.generalChannelId },
          search,
        });
    },
    onError: (e, how) => {
      leaving.current = false;
      if (how !== "done") toast.show(errorText(t, e), "error");
    },
  });

  // Everything answered (a workspace that thinks already, a step answered in another tab): it opens.
  const opening = useRef(false);
  useEffect(() => {
    if (!known || screen !== "open" || opening.current || deleting !== null) return;
    opening.current = true;
    open.mutate("done");
  });

  // A new screen takes the focus to its title, which is read out.
  const shownScreen = useRef<string | null>(null);
  useEffect(() => {
    const key = connected ? "connected" : screen;
    if (!known || shownScreen.current === key) return;
    if (shownScreen.current !== null) {
      titleRef.current?.focus({ preventScroll: true });
      const page = titleRef.current?.closest(".frun");
      if (page) page.scrollTop = 0;
    }
    shownScreen.current = key;
  });

  /** A ready-made team, or the Doug team's agents checked one by one (`handles`, added to what is here). */
  const pickTemplate = (id: string, handles?: string[]) => {
    if (!orgId || applying || !canChoose) return;
    setApplying(id);
    apply.mutate(
      handles
        ? { templateId: id, locale: i18n.language, handles, add: true }
        : { templateId: id, locale: i18n.language, basic: choices.find((c) => c.id === id)?.basic },
      {
        onSuccess: (out) => {
          setApplying(null);
          if (out.state !== "created")
            return void toast.show(
              out.error ? teamFailureText(t, out.error, i18n.language) : t("teamPlan.templates.failed"),
              "error",
            );
          setReview(null);
          void qc.invalidateQueries({ queryKey: keys.agents(orgId) });
          void qc.invalidateQueries({ queryKey: keys.me });
        },
        onError: (e) => {
          setApplying(null);
          // Made meanwhile (a reload, another tab): the team is there, so the step goes on.
          if (errorCode(e) === "doug_team.made") {
            setReview(null);
            void qc.invalidateQueries({ queryKey: keys.agents(orgId) });
            return;
          }
          toast.show(errorText(t, e), "error");
        },
      },
    );
  };

  const refused = create.error;
  const unpaidElsewhere =
    refused instanceof ApiError && refused.code === "org.create_unpaid" && typeof refused.params?.orgId === "string"
      ? refused.params.orgId
      : null;
  const busy = create.isPending || open.isPending || keep.isPending || applying !== null || reserve.isPending;

  const failed =
    orgId === null
      ? null
      : ([settings, agents].find((q) => q.data === undefined && q.isError && !q.isFetching)?.error ??
        (screen === "open" && open.isError && open.variables === "done" ? open.error : null));
  if (failed)
    return (
      <div className="page page--mid">
        <ErrorState
          error={failed}
          onRetry={() => {
            opening.current = false;
            open.reset();
            if (settings.isError) void settings.refetch();
            if (agents.isError) void agents.refetch();
          }}
        />
      </div>
    );
  if (!me.data || !known) return <BootSplash />;
  if (screen === "open" || open.isPending || open.isSuccess) return <FirstRunLaunch />;

  // The screens after the first, as the desktop's dots: a company's five (six with the plan), a personal one's fewer.
  const invitePeople = rail.steps.includes("people");
  const flow: Screen[] = ["type"];
  if (!personal) flow.push("company");
  flow.push("template");
  if (rail.steps.includes("plan")) flow.push("plan");
  flow.push("ai");
  if (invitePeople) flow.push("people");
  const at = flow.indexOf(screen);
  const dots =
    screen === "type"
      ? undefined
      : { at, total: flow.length, label: t("onboarding.flow.stepOf", { n: at + 1, total: flow.length }) };
  // Kept per screen, so a render on the same screen never turns its entrance around.
  if (moved.current.screen !== screen)
    moved.current = { screen, at, dir: at >= moved.current.at || moved.current.at < 0 ? "fwd" : "back" };
  const back =
    screen === "company" && orgId === null
      ? () => setPro(false)
      : screen === "type" && leaveTo
        ? () => void navigate({ href: returnPlace(leaveTo.id) })
        : null;
  const companyReady = name.trim() !== "" && aboutContext(t, company.business, company.line) !== "";
  const user = me.data.user;
  const backToCompany = personal || !can(mine, "configure") ? undefined : () => setReview("company");
  const backToTeam =
    canChoose && (team.length === 0 || hasPicks)
      ? () => {
          setPicked(null);
          setShowGallery(false);
          setReview("template");
        }
      : undefined;
  const leaveTeam = () => {
    if (reached !== "template") setReview(null);
    else if (orgId) keep.mutate({ id: orgId, step: "agents" });
  };
  const workspaceFields = (
    <>
      <Field label={screen === "type" ? t("settings.namePersonal") : t("onboarding.first.name")} id="frun-name">
        <Input
          id="frun-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t("onboarding.workspace.namePlaceholder")}
          spellCheck={false}
          maxLength={80}
          autoFocus={screen === "company"}
        />
      </Field>
      {authConfig?.tunnelDomain && (name.trim() || reserve.data) && (
        <div className="frun__shortcut">
          {reserve.data ? (
            <div role="status" className="ac-iconline">
              <Icon name="check" size={16} />
              <a href={reserve.data.url} target="_blank" rel="noreferrer">
                {new URL(reserve.data.url).hostname}
              </a>
            </div>
          ) : (
            <Field label={t("onboarding.first.shortcut")} id="frun-shortcut">
              <div className="frun__shortcut-row">
                <span>
                  <Input
                    id="frun-shortcut"
                    value={shortcut}
                    maxLength={40}
                    spellCheck={false}
                    autoCapitalize="none"
                    onChange={(event) => {
                      reserve.reset();
                      setCustomLabel(event.target.value.toLowerCase());
                    }}
                  />
                  <b>.{authConfig.tunnelDomain}</b>
                </span>
                <Button
                  type="button"
                  size="sm"
                  loading={reserve.isPending}
                  disabled={!validTunnelName(shortcut) || busy}
                  onClick={() => reserve.mutate(shortcut)}
                >
                  {t("onboarding.first.reserve")}
                </Button>
              </div>
              <span className="small muted" aria-live="polite">
                {reserve.isError && reserve.variables === shortcut
                  ? errorCode(reserve.error) === "tunnel.taken"
                    ? t("onboarding.first.taken")
                    : t("onboarding.first.unavailable")
                  : !validTunnelName(shortcut)
                    ? t("onboarding.first.unavailable")
                    : t("onboarding.first.shortcutHint")}
              </span>
            </Field>
          )}
        </div>
      )}
    </>
  );

  return (
    <div className="frun">
      <header className="frun__top" data-tauri-drag-region="deep">
        <Logo size={22} />
        <span className="frun__top-end">
          <LanguageSelect
            signedIn
            align="end"
            onPick={(choice) =>
              void api.account.updateMe(localePatch(choice)).catch(() => rememberLocale(choice, true))
            }
          />
          <Menu
            align="end"
            label={t("onboarding.flow.account")}
            trigger={
              <button type="button" className="frun__me" aria-label={t("onboarding.flow.account")}>
                <Avatar kind="person" name={user.name} imageUrl={user.image} size="sm" />
              </button>
            }
          >
            {orgId && (
              <MenuItem icon="trash" danger onSelect={() => setDeleting(1)}>
                {t("onboarding.deleteLink")}
              </MenuItem>
            )}
            {accountOutOfReach(me.data.organizations) && (
              <MenuItem icon="trash" danger onSelect={() => setAccount("delete")}>
                {t("deleteAccount.menu")}
              </MenuItem>
            )}
            <MenuItem icon="arrowRight" danger onSelect={() => void signOut()}>
              {t("auth.signOut")}
            </MenuItem>
          </Menu>
        </span>
      </header>

      <FirstRunHead screen={screen} big={screen === "type"} dots={dots} />

      <main className="frun__main" key={screen} data-dir={moved.current.dir}>
        {screen === "type" && (
          <FirstRunStep title={t("onboarding.first.title")} lead={t("onboarding.first.lead")} big titleRef={titleRef}>
            {authConfig?.tunnelDomain && !inviteOnly && (
              <Locked when={busy}>
                <div className="frun__fields frun__form">{workspaceFields}</div>
              </Locked>
            )}
            <TypeCards
              disabled={busy || inviteOnly}
              pending={create.isPending ? "personal" : null}
              onPick={(mode) => (mode === "personal" ? create.mutate("personal") : setPro(true))}
            />
            <Notes>
              {unpaidElsewhere && (
                <UnpaidNote
                  orgId={unpaidElsewhere}
                  name={me.data.organizations.find((o) => o.id === unpaidElsewhere)?.name}
                  billing={Boolean(authConfig?.billingUrl)}
                />
              )}
              {inviteOnly && (
                <p className="frun__note ac-iconline" role="status">
                  <Icon name="lock" size={14} />
                  <span>
                    {authConfig?.supportEmail
                      ? t("onboarding.workspace.inviteOnlyAsk", { email: authConfig.supportEmail })
                      : t("onboarding.workspace.inviteOnly")}
                  </span>
                </p>
              )}
              {(confirmationSent || confirmFirst) && (
                <p className="frun__note ac-iconline" role="status">
                  <Icon name="mail" size={14} />
                  <span>
                    {confirmationSent
                      ? t("onboarding.confirmation.sent", { email })
                      : t("onboarding.confirmation.first")}
                    {!resend.data && (
                      <>
                        {" "}
                        <button
                          type="button"
                          className="ac-link"
                          onClick={() => resend.mutate()}
                          disabled={resend.isPending}
                        >
                          {t("auth.sendNewLink")}
                        </button>
                      </>
                    )}
                  </span>
                </p>
              )}
            </Notes>
            {back && (
              <div className="frun__actions">
                <Button variant="ghost" block onClick={back}>
                  {t("onboarding.leave", { name: leaveTo?.name ?? "" })}
                </Button>
              </div>
            )}
          </FirstRunStep>
        )}

        {screen === "company" && (
          <FirstRunStep
            title={t("onboarding.first.companyTitle")}
            lead={t("onboarding.setup.companyLead")}
            titleRef={titleRef}
          >
            <form
              className="frun__form"
              onSubmit={(e) => {
                e.preventDefault();
                if (companyReady && !busy) create.mutate("team");
              }}
            >
              <Locked when={busy}>
                <div className="frun__fields">
                  {workspaceFields}
                  <Field label={t("onboarding.company.does")}>
                    <BusinessSelect
                      value={company.business}
                      onChange={(business) => setCompany({ ...company, business })}
                    />
                  </Field>
                  {company.business === "other" && (
                    <Field label={t("agentSetup.firstRun.about.line")} id="frun-line">
                      <Textarea
                        id="frun-line"
                        rows={1}
                        autoGrow
                        value={company.line}
                        onChange={(e) => setCompany({ ...company, line: e.target.value })}
                        maxLength={500}
                        required
                      />
                    </Field>
                  )}
                  <Field label={t("onboarding.setup.site")} id="frun-site">
                    <Input
                      id="frun-site"
                      value={company.site}
                      onChange={(e) => setCompany({ ...company, site: e.target.value })}
                      placeholder={t("onboarding.company.sitePlaceholder")}
                      inputMode="url"
                      autoComplete="url"
                      spellCheck={false}
                      maxLength={200}
                    />
                  </Field>
                </div>
              </Locked>
              {unpaidElsewhere && (
                <UnpaidNote
                  orgId={unpaidElsewhere}
                  name={me.data.organizations.find((o) => o.id === unpaidElsewhere)?.name}
                  billing={Boolean(authConfig?.billingUrl)}
                />
              )}
              <div className="frun__footer">
                {back && <BackButton onBack={back} disabled={busy} />}
                <Button type="submit" variant="primary" disabled={!companyReady || busy} loading={create.isPending}>
                  {t("onboarding.setup.suggest")}
                  <Icon name="arrowRight" size={16} />
                </Button>
              </div>
            </form>
          </FirstRunStep>
        )}

        {screen === "template" && orgId && (
          <FirstRunStep
            title={t(picking ? "onboarding.first.pickTitle" : "onboarding.first.templateTitle")}
            lead={t(
              picking
                ? "onboarding.setup.pickLead"
                : personal
                  ? "onboarding.first.templateLeadPersonal"
                  : "onboarding.first.templateLead",
            )}
            wide
            titleRef={titleRef}
          >
            {mine && (
              <AiHost org={mine} me={me.data}>
                <FirstComputer />
              </AiHost>
            )}
            <IncludedDoug />
            {!canChoose ? (
              <p className="frun__note">{t("onboarding.setup.cannotCreate")}</p>
            ) : doug.isPending || (!picking && gallery.isPending) ? (
              <p className="frun__note muted" role="status">
                {t("common.loading")}
              </p>
            ) : !picking && choices.length === 0 && (gallery.isError || doug.isError) ? (
              <>
                <p className="frun__note" role="alert">
                  {t("common.loadFailed")}
                </p>
                <div className="frun__actions">
                  <Button
                    block
                    disabled={busy}
                    onClick={() => {
                      void gallery.refetch();
                      void doug.refetch();
                    }}
                  >
                    {t("common.retry")}
                  </Button>
                </div>
              </>
            ) : picking && doug.data ? (
              // The Doug team agent by agent: who is left out waits in the Marketplace's highlight.
              <DougTeamPick
                doug={doug.data}
                business={company.business}
                key={orgId}
                personal={personal}
                current={team.length}
                pending={applying === "doug" || keep.isPending}
                onAlone={leaveTeam}
                onBack={backToCompany}
                disabled={busy}
                onCreate={(handles) => pickTemplate("doug", handles)}
              />
            ) : (
              <TemplateGrid
                choices={choices}
                pending={applying}
                disabled={busy}
                onPick={pickTemplate}
                away={
                  dougAway.unavailable && (
                    <DougUnavailable
                      unavailable={dougAway.unavailable}
                      asking={dougAway.asking}
                      onRetry={dougAway.retry}
                    />
                  )
                }
              />
            )}
            {canChoose && personal && hasPicks && choices.length > 0 && team.length === 0 && (
              <Button variant="link" disabled={busy} onClick={() => setShowGallery(!showGallery)}>
                {t(showGallery ? "onboarding.setup.individual" : "onboarding.setup.personalTeams")}
              </Button>
            )}
            {(!picking || !canChoose) && (
              <div className="frun__footer">
                {backToCompany && <BackButton onBack={backToCompany} disabled={busy} />}
                <Button variant="primary" disabled={busy} loading={keep.isPending} onClick={leaveTeam}>
                  {t("onboarding.setup.alone")}
                </Button>
              </div>
            )}
          </FirstRunStep>
        )}

        {screen === "plan" && orgId && (
          <FirstRunStep
            title={t(personal ? "onboarding.flow.plan.titlePersonal" : "onboarding.flow.plan.title")}
            titleRef={titleRef}
          >
            <div className="frun__wide">
              <PlanStep
                orgId={orgId}
                team={team.length > 0 ? team : lodi ? [lodi] : []}
                offer={plans.offer}
                skipping={open.isPending}
                onSkip={() => open.mutate("skipped")}
                next
                confirming={paid}
                personal={personal}
              />
            </div>
          </FirstRunStep>
        )}

        {screen === "ai" && orgId && mine && (
          <AiHost org={mine} me={me.data}>
            <AiStep
              orgId={orgId}
              agents={lodi ? [lodi, ...team] : team}
              status={status.data}
              titleRef={titleRef}
              done={connected}
              leaving={busy}
              picked={picked}
              next={invitePeople}
              onConnected={setPicked}
              onBack={backToTeam}
              onLater={() => {
                setPicked(null);
                if (!invitePeople) open.mutate("later");
                else if (reached === "people") setReview(null);
                else keep.mutate({ id: orgId, step: "ai" });
              }}
              onEnter={() => {
                setPicked(null);
                setReview(null);
              }}
            />
          </AiHost>
        )}

        {screen === "people" && orgId && mine && (
          <OrgProvider org={mine} me={me.data}>
            <FirstRunStep
              title={t("onboarding.setup.inviteTitle")}
              lead={t("onboarding.setup.inviteLead")}
              titleRef={titleRef}
            >
              <div className="frun__wide">
                {can(mine, "invite_people") ? (
                  <PeopleStep
                    orgId={orgId}
                    org={mine.name}
                    email={email}
                    byLink={!emails}
                    onBack={() => setReview("ai")}
                    leaving={open.isPending}
                    onSent={() => open.mutate("invited")}
                    onLater={() => open.mutate("later")}
                  />
                ) : (
                  <Button block variant="primary" onClick={() => open.mutate("later")}>
                    {t("onboarding.setup.open")}
                  </Button>
                )}
              </div>
            </FirstRunStep>
          </OrgProvider>
        )}
      </main>

      {orgId && (
        <DeleteWorkspaceDialog
          org={{ id: orgId, name: mine?.name ?? name }}
          open={deleting !== null}
          onClose={() => setDeleting(null)}
          onDeleted={() => void navigate({ to: "/org/$orgId", params: { orgId } })}
        />
      )}
      <DeleteAccountDialog open={account === "delete"} onClose={() => setAccount(null)} />
    </div>
  );
}

/** What a screen says under its answer: one note a line, nothing when there is nothing to say. */
function Notes({ children }: { children: ReactNode }) {
  const list = (Array.isArray(children) ? children : [children]).filter(Boolean);
  return list.length > 0 ? <div className="frun__notes">{list}</div> : null;
}

/**
 * Owning a workspace that waits for its first plan: said in place, with the way into that workspace and to its plan.
 */
function UnpaidNote({ orgId, name, billing }: { orgId: string; name: string | undefined; billing: boolean }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  return (
    <div className="frun__notes">
      <p className="frun__note ac-iconline" role="alert">
        <Icon name="pause" size={14} />
        <span>{t("standing.createUnpaid")}</span>
      </p>
      {(name || billing) && (
        <div className="ac-acts frun__note-acts">
          {name && (
            <Button onClick={() => void navigate({ href: returnPlace(orgId) })}>
              {t("standing.createUnpaidOpen", { name })}
            </Button>
          )}
          {billing && (
            <BillingLinkButton orgId={orgId} from="new_workspace" icon="external">
              {t("standing.billing.cta.payment")}
            </BillingLinkButton>
          )}
        </div>
      )}
    </div>
  );
}
