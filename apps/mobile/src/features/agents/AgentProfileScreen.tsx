import {
  useAgentAccess,
  useAgentBrain,
  useAgentDetail,
  useAgentForYou,
  useAiStatus,
  useApi,
  useCatalog,
  useConnections,
  useLiveVoice,
  useMemory,
  useModels,
  useTeam,
  useUsage,
} from "@dougbot/client";
import { type Level, levelOf, resourcesOf } from "@dougbot/client/lib/access-levels";
import { approvalsLevelOf } from "@dougbot/client/lib/approvals-level";
import { listsAgent, seesDetails } from "@dougbot/client/lib/audience";
import { brainLine } from "@dougbot/client/lib/brain";
import { formatPercent } from "@dougbot/client/lib/format";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import { agentPlan, aiStateOf } from "@dougbot/client/lib/no-ai";
import { can } from "@dougbot/client/lib/permissions";
import { planMeterText, usageShown } from "@dougbot/client/lib/plan-usage";
import { isRightHand, rightHandOf } from "@dougbot/client/lib/right-hand";
import { exactAi, exactAiLine, showsAdvanced } from "@dougbot/client/lib/simple-mode";
import { supervisorOf } from "@dougbot/client/lib/team-views";
import { planLine } from "@dougbot/ui/plan-state";
import { useTranslation } from "react-i18next";
import { Alert, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useOrg } from "@/providers/org";
import { Button, EmptyState, IconButton, Text } from "@/ui";
import { router } from "@/ui/navigation";
import { openChangeAi } from "../ai/ChangeAiSheet";
import { openConnectAi } from "../ai/NoAiCard";
import { usePlanHold } from "../ai/parts";
import { useCalls } from "../call/CallProvider";
import { rightHandRole } from "../chat/header-line";
import { LetMeTalkButton } from "../chat/ReachLines";
import { ConnectorIcon } from "../connectors/ConnectorIcon";
import { useOpenDm } from "../new/useOpenDm";
import { openRightHandSettings } from "../right-hand/SettingsScreen";
import { useSetLevels } from "../settings/hooks";
import { useColors, useDirectory, useErrorToast, useMeId, useNow, useOrgId, useWhen } from "../shared/hooks";
import { agentLook, genderOf } from "../shared/logic";
import { showActionSheet } from "../shared/PickerSheet";
import { PushedHeader } from "../shared/parts";
import { useWorkingNow } from "../shared/queries";
import { useAgentProfileStatus } from "../status/hooks";
import { agentTasksHref } from "../task-manager/logic";
import { openAgentUsage } from "../usage/UsageScreen";
import { openAgentSettings, useAskDoug, useOpenAgentSite } from "./elsewhere";
import { openAgentAccess, openAgentInstructions } from "./InstructionsScreen";
import { monthShare, todayRows } from "./lite";
import { aiValue, canUse, didLines, plainRole, spendOf, spendWords } from "./logic";
import { type ProfileApp, type ProfileHow, type ProfileSimple, type ProfileToday, ProfileView } from "./ProfileView";
import { workTitle } from "./work";

/**
 * An agent's profile on the phone, kept light (the full setup is the website's, or the right hand's in words): its
 * face, name, what it does and what it is on now, Ligar / Tarefas / Ajustes, what it can use, its month and who it
 * answers to (read only), its day, and Conversar. Someone it doesn't answer sees what it is on and can ask for access.
 * In simple mode (docs/adr/doug-0045-simple-mode.md) four blocks come first, O que faz, Pode usar, IA and Gasto, and
 * the rest is under "Avançado".
 */
export function AgentProfileScreen({ id }: { id: string }) {
  const { t } = useTranslation();
  const c = useColors();
  const agent = useDirectory().anyAgent(id);
  // No longer in the team (archived or deleted): its messages name it, it has no profile.
  if (agent?.former) {
    return (
      <View style={[styles.screen, { backgroundColor: c.bg }]}>
        <PushedHeader title={agent.name} solid={false} />
        <EmptyState icon="agent" title={t("profile.former")} />
      </View>
    );
  }
  return <Profile id={id} />;
}

function Profile({ id }: { id: string }) {
  const { t, i18n } = useTranslation();
  const orgId = useOrgId();
  const api = useApi();
  const dir = useDirectory();
  const org = useOrg().org;
  const now = useNow();
  const when = useWhen();
  const failed = useErrorToast();
  const openDm = useOpenDm();
  const openSite = useOpenAgentSite();
  const askDoug = useAskDoug();
  const calls = useCalls();
  const voice = useLiveVoice(orgId);
  const insets = useSafeAreaInsets();
  const agent = dir.agentById.get(id);
  // Someone it doesn't answer (not its owner, not an admin) sees only its public card: no tools or month.
  const details = seesDetails(agent);
  const rightHand = isRightHand(agent);
  const dougName = rightHandOf(dir.agents)?.name ?? "Doug";
  const detail = useAgentDetail(orgId, id);
  const access = useAgentAccess(orgId, id, details);
  // Each app's account, for "Pode usar"'s second line (the mock's "Instagram · Café Aurora, Vento Sul").
  const connections = useConnections(orgId, details).data;
  const usage = useUsage(orgId);
  const forYou = useAgentForYou(orgId, id);
  const team = useTeam(orgId).data?.agents ?? [];
  const work = useWorkingNow().filter((w) => w.agentId === id);
  const status = useAgentProfileStatus(id, agent?.name ?? "");
  const held = usePlanHold(orgId, org) !== null;
  const aiStatus = useAiStatus(orgId).data;
  const noAi = !held && aiStateOf(aiStatus, id) === "no_ai";
  const meId = useMeId();
  const simpleMode = !showsAdvanced(org);
  // Who may change it, as on the web: its instructions and access for who manages agents, its AI also for its owner.
  const manages = can(org, "manage_agents");
  const picksAi = manages || Boolean(meId && agent?.ownerUserId === meId);
  const models = useModels().data?.models;
  // The effort is in "Quem pensa", which only its owner and admins load.
  const brainSetting = useAgentBrain(orgId, id, simpleMode && picksAi && !rightHand).data;
  const catalog = useCatalog();
  const levels = useSetLevels();
  const memory = useMemory(orgId, id);

  const look = agentLook(agent);
  const name = agent?.name ?? detail.data?.name ?? "";
  const ownerId = agent?.ownerUserId ?? null;
  const roleName = (agent?.role || detail.data?.role || "").trim();
  const plain = plainRole(agent?.instructions || detail.data?.instructions);
  // One line under the name (the mockup's "Faz as capas e posts do estúdio"): what it does in plain words, else its
  // role's name; the right hand's one role word, as its conversation's header and its "···" sheet say it.
  const role = rightHand ? (rightHandRole(roleName, t("rightHand.label")) ?? null) : plain || roleName || null;

  // "Este mês": on a plan its busiest window, else the budget (ADR 0063 §5); the usage page has the rest.
  const shown = usageShown(agent?.brain, detail.data?.budgetUsedPercent ?? 0);
  const planNow = shown.plan ? planLine(shown.plan.usage, planMeterText(t, i18n.language), now) : null;
  const spend =
    detail.data && shown.budget
      ? spendOf({
          budgetUsedPercent: detail.data.budgetUsedPercent,
          monthlyBudgetUsd: detail.data.monthlyBudgetUsd ?? null,
          ...(detail.data.defaultBudgetUsd !== undefined ? { defaultBudgetUsd: detail.data.defaultBudgetUsd } : {}),
          usage: usage.data?.find((u) => u.agentId === id) ?? null,
        })
      : null;
  const share = monthShare({ planUsed: planNow?.top?.used ?? null, spend });

  const teamAgent = team.find((a) => a.id === id);
  const boss = teamAgent ? supervisorOf(teamAgent, team) : null;
  const bossAgent = boss ? dir.agentById.get(boss.id) : undefined;

  const did = didLines(forYou.data?.items);
  const openDid = (href: (typeof did)[number]["href"]) => {
    if (!href) return;
    if (href.kind === "issue") router.push(`/issues/${href.number}`);
    else if (href.kind === "chat")
      router.push({
        pathname: "/chat/[channelId]",
        params: { channelId: href.channelId, ...(href.threadId ? { thread: href.threadId } : {}) },
      });
    else if (href.kind === "file") router.push({ pathname: "/file/[id]", params: { id: href.id } });
    else router.push(`/approval/${href.id}`);
  };
  const today: ProfileToday[] = todayRows(work, did, now).map((r) =>
    r.kind === "work"
      ? {
          key: r.key,
          icon: "clock",
          title: workTitle(t, r.work),
          sub: t("mobile.agentLite.inProgress"),
          onPress: () =>
            r.work.missionId
              ? router.push(`/mission/${r.work.missionId}`)
              : router.push({
                  pathname: "/chat/[channelId]",
                  params: { channelId: r.work.channelId, ...(r.work.threadId ? { thread: r.work.threadId } : {}) },
                }),
        }
      : {
          key: r.key,
          icon: r.did.waiting ? "wait" : r.did.icon === "x" ? "x" : "checkc",
          title: t(`mobile.intentAgents.did.${r.did.title.key}`, r.did.title.values),
          sub: r.did.waiting
            ? t("mobile.agentLite.waitsYou")
            : t("mobile.agentLite.doneAt", { time: when.time(r.did.at) }),
          waiting: r.did.waiting,
          ...(r.did.href ? { onPress: () => openDid(r.did.href) } : {}),
        },
  );

  // Ligar: the call in its conversation (the conversation's own phone, `CallButton`), once live voice is on.
  const call = () => {
    if (!calls) return;
    if (voice.data?.state !== "ok") {
      Alert.alert(t("liveVoice.call.needsKeyTitle", { name }), t("liveVoice.call.keyWhere"));
      return;
    }
    void api.dms
      .open(orgId, { agentId: id })
      .then(({ channelId }) => calls.callAgent(id, channelId, name))
      .catch(failed);
  };

  // Ligar (docs/adr/doug-0057-redesign-vidro-celular.md): live voice with this agent, or a phone call, which always goes through
  // Doug (the right hand's `phone_call`, docs/adr/doug-0035-phone-calls.md), whatever profile it is asked from.
  const dougId = rightHandOf(dir.agents)?.id ?? null;
  const chooseCall = () => {
    if (!dougId) {
      call();
      return;
    }
    showActionSheet(t("mobile.vidro.places.callTitle", { name }), [
      { label: t("mobile.vidro.places.callVoice"), onPress: call },
      {
        label: t("mobile.vidro.places.callPhone"),
        onPress: () => router.push({ pathname: "/phone-call" as never, params: { mode: "me", agentId: dougId } }),
      },
    ]);
  };

  // "Pode usar": every app connected for it, on or off, with its logo; who may change it flips it here (all of an
  // app's tools on, or off), the rest reads it.
  const resources = details && access.data ? resourcesOf(access.data).filter((r) => r.kind === "connector") : null;
  const pending = levels.isPending ? levels.variables : undefined;
  const apps: ProfileApp[] | null = resources
    ? resources.map((r) => {
        const asked = pending?.agentId === id ? pending.changes[r.id] : undefined;
        const level = asked ?? levelOf(r);
        const def = catalog.data?.connectors.find((d) => d.id === r.connector) ?? null;
        const on = level !== "none";
        // What it reaches there: the connection's account, and "só lê" when it only reads.
        const account = connections?.find((x) => x.id === r.connectionId)?.accountLabel?.trim() || null;
        const sub = [level === "read" ? t("mobile.vidro.places.readOnly") : null, account].filter(Boolean).join(" · ");
        return {
          key: r.id,
          label: r.label,
          ...(sub ? { sub } : {}),
          logo: <ConnectorIcon def={def} label={r.label} size={30} />,
          on,
          ...(manages
            ? {
                busy: levels.isPending,
                onToggle: () =>
                  levels.mutate(
                    { agentId: id, changes: { [r.id]: (on ? "none" : "write") satisfies Level } },
                    { onError: failed },
                  ),
              }
            : {}),
        };
      })
    : null;
  const known = memory.data?.length;
  const how: ProfileHow[] = [
    {
      key: "asks",
      label: t("mobile.vidro.places.asksOk"),
      value: t(`approvalsLevel.${approvalsLevelOf(agent)}.title`),
      onPress: () => (rightHand ? openRightHandSettings() : openAgentSettings(id)),
    },
    {
      key: "ai",
      label: t("agentFront.ai"),
      ...(agent
        ? {
            value: aiValue(
              t,
              exactAi(agent, {
                t,
                ...(models ? { models } : {}),
                ...(aiStatus ? { status: aiStatus } : {}),
                effort: brainSetting?.effort ?? null,
              }),
            ),
          }
        : {}),
      ...(picksAi ? { onPress: () => openChangeAi(id) } : {}),
    },
    ...(details
      ? [
          {
            key: "knows",
            label: t("mobile.vidro.places.knows"),
            ...(known !== undefined ? { value: t("mobile.vidro.places.things", { count: known }) } : {}),
            onPress: () => router.push(`/memory?agent=${id}`),
          },
        ]
      : []),
  ];

  const thinks =
    agent?.brain && agent.brain.kind !== "model" ? brainLine(t, agent.brain, "", { agents: dir.agents }) : null;
  const simple: ProfileSimple | undefined =
    simpleMode && agent
      ? {
          does: {
            text: agent.instructions ?? "",
            empty: t("agent.noInstructions", agentGrammar(name)),
            // The right hand's instructions are the product's.
            ...(manages && !rightHand ? { onEdit: () => openAgentInstructions(id) } : {}),
          },
          uses:
            details && access.data
              ? {
                  apps: canUse(access.data)
                    .filter((u) => u.app)
                    .map((u) => u.label),
                  empty: t("agentPage.overview.noConnectors"),
                  // Who may connect apps: the gallery, the same one-tap way as an agent's Connect card
                  // (docs/adr/doug-0039-connect-and-continue.md); an admin who may not: its access.
                  ...(can(org, "manage_connectors")
                    ? { onConnect: () => router.push("/connectors") }
                    : manages
                      ? { onConnect: () => openAgentAccess(id) }
                      : {}),
                }
              : null,
          ai: {
            line: exactAiLine(
              t,
              exactAi(agent, {
                t,
                ...(models ? { models } : {}),
                ...(aiStatus ? { status: aiStatus } : {}),
                effort: brainSetting?.effort ?? null,
              }),
            ),
            mark: thinks?.mark ?? agent.brain?.maker ?? null,
            ...(picksAi ? { onChange: () => openChangeAi(id) } : {}),
          },
          spend: details ? simpleSpend() : null,
        }
      : undefined;
  function simpleSpend(): ProfileSimple["spend"] {
    const text = spendWords(t, i18n.language, {
      plan: shown.plan && planNow ? { account: shown.plan.account, line: planNow.line } : null,
      budget: shown.budget,
      spend,
      usesDefault: detail.data?.monthlyBudgetUsd === null,
      admin: manages,
    });
    if (text === null && share === null) return null;
    return {
      percent: share,
      text: text ?? formatPercent(i18n.language, share ?? 0),
      onPress: () => openAgentUsage(id),
    };
  }

  const presence = status?.presence;
  // The face just under the bar's back button, as in the mockup.
  const top = insets.top + 40;
  const talkable = details || !ownerId;
  return (
    <>
      <PushedHeader
        plate
        solid={false}
        {...(details && !rightHand && !simpleMode
          ? {
              right: (
                <IconButton
                  icon="more"
                  label={t("mobile.agentLite.menu")}
                  onPress={() =>
                    showActionSheet(name, [
                      { label: t("mobile.agentLite.onSite"), onPress: () => openSite(id) },
                      {
                        label: t("mobile.agentLite.askDoug", { name: dougName }),
                        onPress: () => askDoug(t("mobile.agentLite.askDougAbout", { name })),
                      },
                    ])
                  }
                />
              ),
            }
          : {})}
      />
      <ProfileView
        face={{ look, mode: work.length > 0 ? "run" : "idle" }}
        top={top}
        name={name}
        what={role}
        state={
          // "Disponível" says nothing the face doesn't: the line shows only while it works, waits or can't.
          status && presence !== "online"
            ? {
                text: status.line,
                tone: presence === "working" ? "working" : presence === "waiting" ? "waiting" : "idle",
              }
            : null
        }
        actions={[
          {
            key: "call",
            icon: "handset",
            label: t("mobile.agentLite.call"),
            onPress: chooseCall,
            disabled: !calls || !talkable || agent?.canTalk === false,
          },
          {
            key: "tasks",
            icon: "checkc",
            label: t("mobile.agentLite.tasks"),
            onPress: () => router.push(agentTasksHref(id, null)),
          },
          {
            key: "settings",
            icon: "sun",
            label: t("mobile.agentLite.settings"),
            onPress: () => (rightHand ? openRightHandSettings() : openAgentSettings(id)),
          },
        ]}
        uses={details && access.data ? canUse(access.data).map((u) => u.label) : null}
        month={
          details && share !== null
            ? { percent: share, text: formatPercent(i18n.language, share), onPress: () => openAgentUsage(id) }
            : null
        }
        reportsTo={
          rightHand || !teamAgent
            ? null
            : boss
              ? { look: bossAgent ? agentLook(bossAgent) : look, name: boss.name }
              : { none: t("team.reportsTo.none") }
        }
        {...(simple ? { simple } : {})}
        doug={rightHand}
        apps={apps}
        how={how}
        {...(simple?.uses?.onConnect ? { onConnectApps: simple.uses.onConnect } : {})}
        today={today}
        todayEmpty={t(`mobile.agentLite.todayEmpty${genderOf(name)}`, { name })}
        talk={
          talkable
            ? {
                label: t("mobile.agentLite.talk"),
                disabled: !listsAgent(org, agent),
                onPress: () => void openDm({ agentId: id }),
              }
            : ownerId
              ? { label: t("profile.askAccess"), onPress: () => void openDm({ userId: ownerId }) }
              : null
        }
        note={
          <>
            {noAi ? (
              <View style={styles.note}>
                <Button
                  variant="secondary"
                  wide
                  label={t("noAi.agent", agentGrammar(name))}
                  onPress={() => openConnectAi({ agentId: id, plan: agentPlan(agent) ?? undefined })}
                />
              </View>
            ) : null}
            {agent?.canTalk === false ? (
              <Text variant="small" tone="muted" style={styles.noteText}>
                {details ? t("mobile.agent.cantTalk") : t("profile.detailsHidden", agentGrammar(name))}
              </Text>
            ) : null}
            {agent ? <LetMeTalkButton agent={agent} /> : null}
          </>
        }
      />
    </>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  note: { alignSelf: "stretch", marginTop: 12 },
  noteText: { textAlign: "center", marginTop: 12 },
});
