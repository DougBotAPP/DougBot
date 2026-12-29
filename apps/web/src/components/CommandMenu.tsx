import { useAuthConfig, useChannels, useVideoReviews, useWikiTree } from "@dougbot/client";
import { AGENT_SECTIONS, AGENT_TABS, PERSONAL_AGENT_TABS } from "@dougbot/client/lib/agent-edit";
import { canTalk, listsAgent, managesAgent, opensDm } from "@dougbot/client/lib/audience";
import { joinable } from "@dougbot/client/lib/channel-access";
import { channelTitle } from "@dougbot/client/lib/channel-name";
import { setDraftFor } from "@dougbot/client/lib/drafts";
import { can, makesAgents } from "@dougbot/client/lib/permissions";
import { othersHere, settingsSectionNameKey } from "@dougbot/client/lib/personal-view";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import { shownName } from "@dougbot/client/lib/shown-name";
import { portalHere } from "@dougbot/client/lib/sidebar-items";
import { labShape, showsAdvanced } from "@dougbot/client/lib/simple-mode";
import { isPersonal, modeKey } from "@dougbot/client/lib/workspace-mode";
import { Avatar, CommandPalette, Icon, type IconName, type PaletteItem } from "@dougbot/ui";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useInviteDialog } from "@/components/invite/InviteDialog";
import { useMarketplaceWords } from "@/components/marketplace/words";
import { NewChannelDialog } from "@/components/NewChannelDialog";
import { useNewAgent } from "@/components/new-agent/NewAgentDialog";
import { useOrg } from "@/components/org-context";
import { ChannelPhoto, MyFace, OrgMark } from "@/components/ProfilePhoto";
import { useHiddenTools, useHomeWidgetsOn, useMediaOn } from "@/components/SidebarSetup";
import { useReviewWords } from "@/components/video-review/words";
import { useDirectory } from "@/hooks/useDirectory";
import { type ThemePreference, useTheme } from "@/lib/theme";
import { settingsIndex } from "@/pages/settings-index";
import { SETTINGS_SECTIONS } from "@/pages/settings-sections";

import { isPaletteShortcut, openPalette } from "./shell-events";

// Re-export so existing callers (`@/components/CommandMenu`) keep working while shell chrome stays small.
export { isPaletteShortcut, openPalette };

/**
 * The ⌘K palette: go to any channel, agent, person, page or settings section,
 * change something (the theme, a new channel or agent), or ask an agent (opens
 * its DM with the text in the composer). Typing also finds each agent's own
 * options: its tabs, its settings and "Change AI model".
 */
export function CommandMenu({ initialOpen = false }: { initialOpen?: boolean } = {}) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const channels = useChannels(org.id);
  const server = useAuthConfig().data;
  const hiddenTools = useHiddenTools();
  const mediaOn = useMediaOn();
  const homeWidgetsOn = useHomeWidgetsOn();
  const reviewsQuery = useVideoReviews(org.id);
  const reviewsOn = reviewsQuery.isSuccess && !hiddenTools.includes("review");
  const reviewWords = useReviewWords();
  const marketplace = useMarketplaceWords();
  const navigate = useNavigate();
  const invite = useInviteDialog();
  const newAgent = useNewAgent();
  const theme = useTheme();
  const [creatingChannel, setCreatingChannel] = useState(false);
  const [open, setOpen] = useState(initialOpen);
  // The wiki only when the palette is open (no request on every page).
  const wiki = useWikiTree(org.id, open);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isPaletteShortcut(e)) return;
      e.preventDefault();
      setOpen((o) => !o);
    };
    const onOpen = () => setOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("dougbot:palette", onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("dougbot:palette", onOpen);
    };
  }, []);

  const goTo = t("palette.goTo");
  const items = useMemo<PaletteItem[]>(() => {
    if (!open) return [];
    const orgId = org.id;
    const list: PaletteItem[] = [];
    const channelLabel = t(modeKey(org, "palette.channel"));
    const personLabel = t("palette.person");
    const agentLabel = t("palette.agent");
    for (const c of channels.data ?? []) {
      if (!c.isMember && !joinable(c)) continue;
      list.push({
        key: `c:${c.id}`,
        group: goTo,
        // Its display name when it has one, found by its name (`#name`) too.
        label: c.displayName ? channelTitle(c) : `#${c.name}`,
        keywords: c.displayName ? `#${c.name}` : undefined,
        // A personal workspace calls its channels group conversations (ADR 0159).
        sub: channelLabel,
        mark: c.icon ? <ChannelPhoto icon={c.icon} /> : <Icon name="channel" size={16} />,
        onSelect: () => void navigate({ to: "/org/$orgId/c/$channelId", params: { orgId, channelId: c.id } }),
      });
    }
    // An agent goes to its DM: only one whose DM opens for me (`opensDm`, ADR 0085 addendum of 2026-11-17). One I only
    // edit is among its own options below, on its page.
    for (const a of dir.agents) {
      if (!opensDm(a)) continue;
      list.push({
        key: `a:${a.id}`,
        group: goTo,
        label: shownName(a.name),
        sub: a.role ? t("palette.agentRole", { role: a.role }) : agentLabel,
        keywords: a.handle,
        mark: <AgentAvatar agentId={a.id} size="sm" name={a.name} />,
        onSelect: () => void navigate({ to: "/org/$orgId/dm/agent/$agentId", params: { orgId, agentId: a.id } }),
      });
    }
    for (const m of dir.members) {
      if (m.userId === me.user.id) continue;
      list.push({
        key: `p:${m.userId}`,
        group: goTo,
        label: m.name,
        sub: personLabel,
        keywords: `${m.handle} ${m.email}`,
        mark: <Avatar size="sm" name={m.name} imageUrl={m.image} />,
        onSelect: () => void navigate({ to: "/org/$orgId/dm/person/$userId", params: { orgId, userId: m.userId } }),
      });
    }
    // The lab's shape (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26): the pages it has no place for stay
    // out of the palette too (their addresses still open them), and a note opens in Memória.
    const lab = labShape(org);
    const LAB_OUT: readonly string[] = ["waiting", "approvals", "proposals", "task-manager", "ai", "members"];
    const toolAllowed = (k: string) => !hiddenTools.includes(k);
    const pageLabel = t("palette.page");
    const simpleLab = lab && !showsAdvanced(org);
    function page(key: string, icon: IconName, label: string, path = key, keywords?: string) {
      if (simpleLab && LAB_OUT.includes(key)) return;
      list.push({
        key: `g:${key}`,
        group: goTo,
        label,
        sub: pageLabel,
        keywords,
        mark: <Icon name={icon} size={16} />,
        onSelect: () => void navigate({ to: `/org/$orgId/${path}` as "/org/$orgId/issues", params: { orgId } }),
      });
    }
    page("home", "home", t("shell.home"));
    page("notifications", "bell", t("shell.notifications"));
    if (toolAllowed("waiting")) page("waiting", "question", t("shell.waiting"));
    if (portalHere(org, server?.approvalPortal) && toolAllowed("portal")) page("portal", "approve", t("shell.portal"));
    if (toolAllowed("approvals")) page("approvals", "waiting", t("shell.approvals"));
    if (toolAllowed("proposals")) page("proposals", "bulb", t("shell.proposals"));
    if (toolAllowed("issues")) page("issues", "issues", t("shell.issues"));
    if (toolAllowed("kanban")) page("kanban", "table", t("shell.kanban"));
    if (reviewsOn) page("review", "video", reviewWords.title);
    if (mediaOn && toolAllowed("media")) page("media", "image", t("shell.media"));
    if (homeWidgetsOn && toolAllowed("widgets")) page("widgets", "grid", t("widgets.tab"));
    if (toolAllowed("dev")) page("dev", "code", t("devArea.title"));
    if (toolAllowed("routines")) page("routines", "routines", t("shell.routines"));
    if (toolAllowed("taskManager")) page("task-manager", "stageProgress", t("taskManager.title"));
    if (toolAllowed("calendar")) {
      page("calendar", "calendar", t("shell.calendar"));
      page("meetings", "video", t("meetings.hub.title"));
    }
    if (toolAllowed("drive")) page("drive", "drive", t("shell.drive"));
    if (toolAllowed("wiki")) page("wiki", "book", t("shell.wiki"), lab ? "memory" : "wiki");
    if (toolAllowed("team")) page("team", "agent", t("shell.team"));
    page("ai", "bolt", t("aiPanel.title"));
    page("members", "members", t("shell.members"));
    page("search", "search", t("shell.searchWorkspace"));
    if (toolAllowed("marketplace"))
      page("marketplace", "store", marketplace.title, "marketplace", "marketplace bots skills");
    if (me.organizations.length > 1) {
      const switchGroup = t("shell.switchOrg");
      for (const o of me.organizations) {
        if (o.id === orgId) continue;
        list.push({
          key: `org:${o.id}`,
          group: switchGroup,
          label: o.name,
          keywords: switchGroup,
          mark: <OrgMark logo={o.logo} name={o.name} size={18} />,
          onSelect: () => void navigate({ to: "/org/$orgId/home", params: { orgId: o.id } }),
        });
      }
    }
    const wikiLabel = t("palette.wikiPage");
    for (const p of wiki.data ?? []) {
      list.push({
        key: `w:${p.slug}`,
        group: goTo,
        label: p.title,
        sub: p.folder ? `${wikiLabel} · ${p.folder}` : wikiLabel,
        keywords: p.tags.join(" "),
        mark: <Icon name="book" size={16} />,
        onSelect: () =>
          void (lab
            ? navigate({ to: "/org/$orgId/memory", params: { orgId }, search: { note: p.slug } })
            : navigate({ to: "/org/$orgId/wiki/$slug", params: { orgId, slug: p.slug } })),
      });
    }
    if (can(org, "edit_wiki"))
      list.push({
        key: "w:new",
        group: goTo,
        label: t("palette.wikiNew"),
        sub: t("shell.wiki"),
        keywords: t("palette.newWikiKeywords"),
        mark: <Icon name="plus" size={16} />,
        onSelect: () =>
          void (lab
            ? navigate({ to: "/org/$orgId/memory", params: { orgId }, search: { new: true } })
            : navigate({ to: "/org/$orgId/wiki", params: { orgId }, search: { new: "" } })),
      });
    // Each agent's own options, only for a typed query ("ada model", "instructions").
    const agentKeywords = t("palette.agentKeywords");
    const changeKeywords = t("palette.changeModelKeywords");
    // Translate once per action. Insert the name literally, including dollar signs.
    const option = (what: string) => {
      const label = t("palette.agentOption", { name: "{{name}}", what });
      return (name: string) => label.replaceAll("{{name}}", () => name);
    };
    const changeModel = option(t("palette.changeModel"));
    const agentsGroup = t("palette.agents");
    // A personal workspace's bar has fewer tabs (ADR 0159); "advanced" is where its sections land, not a place to name.
    const tabs = AGENT_TABS.filter(
      (tab) => tab !== "advanced" && (!isPersonal(org) || (PERSONAL_AGENT_TABS as readonly string[]).includes(tab)),
    ).map((tab) => ({
      tab,
      label: option(tab === "overview" ? t("palette.agentPage") : t(`agentPage.tabs.${tab}`)),
    }));
    const sections = AGENT_SECTIONS.filter((sec) => sec !== "brain").map((sec) => ({
      sec,
      label: option(t(`agentPage.settings.${sec}`)),
    }));
    for (const a of dir.agents) {
      if (!listsAgent(org, a)) continue;
      const mark = <AgentAvatar agentId={a.id} size="sm" name={a.name} />;
      const keywords = [a.handle, agentKeywords].join(" ");
      const params = { orgId, agentId: a.id };
      // Who manages the agent changes everything; its owner who thinks, its look, audience and computer (the server's
      // rules, per agent: ADR 0085 addendum of 2026-11-17).
      const manages = managesAgent(a);
      const edits = manages || a.ownerUserId === me.user.id;
      if (edits)
        list.push({
          key: `am:${a.id}`,
          group: agentsGroup,
          label: changeModel(a.name),
          keywords: [keywords, changeKeywords].join(" "),
          mark,
          searchOnly: true,
          // The Painel de IA, with this agent's "Trocar a IA" open (docs/adr/doug-0017-agents-lean.md).
          onSelect: () => void navigate({ to: "/org/$orgId/ai", params: { orgId }, search: { agent: a.id } }),
        });
      for (const { tab, label } of tabs)
        list.push({
          key: `at:${a.id}:${tab}`,
          group: agentsGroup,
          label: label(a.name),
          keywords,
          mark,
          searchOnly: true,
          onSelect: () =>
            void navigate({
              to: "/org/$orgId/agents/$agentId",
              params,
              // The page as it opens for "Página"; every other tab is in Ajustes.
              search: { tab: tab === "overview" ? undefined : tab },
            }),
        });
      if (!edits) continue;
      for (const { sec, label } of sections) {
        // "Quem pensa" is the model item above; archiving is for who manages the agent; the right hand's page has no
        // "Quem pode editar" (its workings are the product's, ADR 0137).
        if ((sec === "danger" && !manages) || (sec === "editors" && isRightHand(a))) continue;
        list.push({
          key: `as:${a.id}:${sec}`,
          group: agentsGroup,
          label: label(a.name),
          keywords,
          mark,
          searchOnly: true,
          onSelect: () =>
            void navigate({ to: "/org/$orgId/agents/$agentId", params, search: { tab: "settings", sec } }),
        });
      }
    }
    const settingsGroup = t("palette.settingsGroup");
    for (const s of SETTINGS_SECTIONS) {
      if (!s.allowed(org, server)) continue;
      // Every section, by the name its settings list shows (a personal workspace's About you, ADR 0159), found by its
      // usual name too, and by what it holds ("time zone", "key").
      const label = t(settingsSectionNameKey(org, s.id));
      const usual = t(`settings.section.${s.id}`);
      list.push({
        key: `s:${s.id}`,
        group: settingsGroup,
        label,
        keywords: [
          s.id,
          label === usual ? "" : usual,
          t("palette.settingsKeywords"),
          t(`settings.sectionText.${s.id}`, { defaultValue: "" }),
          s.id === "usage" ? t("palette.keysKeywords") : "",
          s.id === "account" ? t("palette.accountKeywords") : "",
        ].join(" "),
        mark: s.id === "account" ? <MyFace size="xs" /> : <Icon name={s.icon} size={16} />,
        onSelect: () => void navigate({ to: "/org/$orgId/settings/$section", params: { orgId, section: s.id } }),
      });
    }
    // What each section holds, for a typed query ("time zone"): the settings' own search reads the same index.
    for (const place of settingsIndex({
      t,
      i18n,
      org,
      server,
      others: dir.members.length > 0 ? othersHere(dir.members, me.user.id) : undefined,
      hasPassword: me.user.hasPassword,
    })) {
      if (!place.setting) continue;
      list.push({
        key: `s:${place.key}`,
        group: settingsGroup,
        label: place.title,
        sub: place.path,
        keywords: place.terms,
        mark: <Icon name={place.icon} size={16} />,
        searchOnly: true,
        onSelect: () =>
          void navigate({
            to: "/org/$orgId/settings/$section",
            params: { orgId, section: place.section },
            search: { tab: place.tab, setting: place.setting },
          }),
      });
    }
    // The theme, changed right here (the one not in use now).
    const themes: [ThemePreference, string][] = [
      ["system", t("shell.themeSystem")],
      ["light", t("shell.themeLight")],
      ["dark", t("shell.themeDark")],
    ];
    for (const [value, name] of themes) {
      if (value === theme.preference) continue;
      list.push({
        key: `th:${value}`,
        group: settingsGroup,
        label: t("palette.themeOption", { theme: name }),
        keywords: [t("palette.themeKeywords"), t("palette.settingsKeywords")].join(" "),
        mark: <Icon name="bulb" size={16} />,
        onSelect: () => theme.setPreference(value),
      });
    }
    // Things to make: a channel, an agent.
    if (can(org, "create_channels"))
      list.push({
        key: "do:channel",
        group: t("palette.actions"),
        label: t("palette.newChannel"),
        keywords: [channelLabel, t("palette.createKeywords")].join(" "),
        mark: <Icon name="plus" size={16} />,
        onSelect: () => setCreatingChannel(true),
      });
    if (makesAgents(org))
      list.push({
        key: "do:agent",
        group: t("palette.actions"),
        label: t("shell.createAgent"),
        keywords: [agentLabel, t("palette.createKeywords")].join(" "),
        mark: <Icon name="plus" size={16} />,
        // One dialog for every way in (ADR 0164); outside the shell, the full form.
        onSelect: () =>
          newAgent ? newAgent.open() : void navigate({ to: "/org/$orgId/agents/new", params: { orgId } }),
      });
    // Things to do, not places: the workspace's invite dialog (ADR 0090).
    if (invite && can(org, "invite_people"))
      list.push({
        key: "do:invite",
        group: t("palette.actions"),
        label: t("shell.invite"),
        sub: t("palette.inviteSub"),
        keywords: t("palette.inviteKeywords"),
        mark: <Icon name="plus" size={16} />,
        onSelect: () => invite.open(),
      });
    // Cargos' "Criar cargo" (ADR 0085), for who manages them.
    if (can(org, "manage_roles"))
      list.push({
        key: "do:role",
        group: t("palette.actions"),
        label: t("rolesPage.create"),
        sub: t("settings.section.roles"),
        keywords: t("palette.roleKeywords"),
        mark: <Icon name="plus" size={16} />,
        onSelect: () =>
          void navigate({
            to: "/org/$orgId/settings/$section",
            params: { orgId, section: "roles" },
            search: { create: 1 },
          }),
      });
    return list;
  }, [
    open,
    channels.data,
    wiki.data,
    dir.agents,
    dir.members,
    me.user.id,
    me.user.hasPassword,
    me.organizations,
    org,
    server,
    hiddenTools,
    mediaOn,
    homeWidgetsOn,
    reviewsOn,
    reviewWords.title,
    marketplace.title,
    navigate,
    t,
    i18n,
    goTo,
    invite,
    newAgent,
    theme,
  ]);

  // "Pedir a um agente": the agents I can talk to, with what was typed.
  const askable = useMemo(() => (open ? dir.agents.filter((a) => canTalk(a)) : []), [open, dir.agents]);
  const extra = useCallback(
    (q: string): PaletteItem[] => {
      const text = q.trim();
      if (!text) return [];
      const searchItem: PaletteItem = {
        key: `search:${text}`,
        group: goTo,
        label: `${t("searchPage.label")} “${text}”`,
        sub: t("searchPage.kinds.message"),
        mark: <Icon name="search" size={16} />,
        onSelect: () => void navigate({ to: "/org/$orgId/search", params: { orgId: org.id }, search: { q: text } }),
      };
      // "theo, resume a semana" → just Theo; otherwise the first three.
      const lower = text.toLowerCase();
      const named = askable.filter((a) => lower.startsWith(a.name.toLowerCase()));
      const targets = (named.length > 0 ? named : askable).slice(0, 3);
      const asks = targets.map((a) => {
        const body = named.length > 0 ? text.slice(a.name.length).replace(/^[\s,:]+/, "") : text;
        return {
          key: `ask:${a.id}`,
          group: t("palette.ask"),
          label: t("palette.askLabel", { name: a.name, text: body || text }),
          sub: t("palette.newConversation"),
          mark: <AgentAvatar agentId={a.id} size="sm" name={a.name} />,
          onSelect: () => {
            setDraftFor(`agent:${a.id}`, body || text);
            void navigate({ to: "/org/$orgId/dm/agent/$agentId", params: { orgId: org.id, agentId: a.id } });
          },
        };
      });
      // Called by name ("theo, resume a semana"), Enter asks that agent; otherwise it searches.
      return named.length > 0 ? [...asks, searchItem] : [searchItem, ...asks];
    },
    [askable, goTo, navigate, org.id, t],
  );

  return (
    <>
      <NewChannelDialog open={creatingChannel} onOpenChange={setCreatingChannel} />
      <CommandPalette
        open={open}
        onOpenChange={setOpen}
        items={items}
        extra={extra}
        label={t("palette.open")}
        placeholder={t("palette.placeholder")}
        listLabel={t("palette.results")}
        emptyText={(q) => t("palette.empty", { q })}
      />
    </>
  );
}
