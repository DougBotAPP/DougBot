import { type Agent, useAgents } from "@dougbot/client";
import {
  type AccessResource,
  asksAt,
  type Level,
  type LevelState,
  leavesGmailOut,
  levelOf,
  nextLevel,
  resourcesOf,
} from "@dougbot/client/lib/access-levels";
import { managesAgent } from "@dougbot/client/lib/audience";
import { addsConnectors, can } from "@dougbot/client/lib/permissions";
import { useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import { GroupedFooter, GroupedHeader, GroupedList, GroupedRow, InfoHint, Segmented, Text } from "@/ui";
import { router } from "@/ui/navigation";
import { useCreateAgent } from "../agents/elsewhere";
import { Note } from "../ai/parts";
import { ConnectorIcon } from "../connectors/ConnectorIcon";
import { mayCreate } from "../new/logic";
import { FirstUse } from "../shared/FirstUse";
import { useColors, useErrorToast } from "../shared/hooks";
import { errorHaptic, tapHaptic } from "../shared/parts";
import { resourceName, useAgentsAccess, useConnectedById, useSetLevels } from "./hooks";
import { type AccessKind, AREA_ICON, accessColumns } from "./logic";
import { SettingsPage } from "./parts";

/**
 * Agentes e acesso (admins), as the web's matrix: agents × the connected services (or the built-in areas), each a
 * level. On the phone each agent is a group and each service a row: a tap moves its level on (Sem acesso → Ler →
 * Ler e escrever) and saves right away. Sensitive actions keep asking at any level (the row says so); fine-tuning
 * tool by tool is the connector's Ferramentas. `agentId`: that agent alone (its page's Conectar, doug-0045).
 */
export function AccessScreen({ agentId }: { agentId?: string } = {}) {
  const createAgent = useCreateAgent();
  const { t } = useTranslation();
  const c = useColors();
  const failed = useErrorToast();
  const { orgId, org } = useOrg();
  const admin = can(org, "manage_agents");
  const agents = useAgents(orgId);
  // The agents whose access this person changes (the server's `canManage`, ADR 0085 addendum of 2026-11-17).
  const all = useMemo(() => (agents.data ?? []).filter((a) => managesAgent(a)), [agents.data]);
  const visible = useMemo(() => {
    const list = agentId ? all.filter((a) => a.id === agentId) : all;
    return list;
  }, [all, agentId]);
  const access = useAgentsAccess(visible, admin);
  const items = useConnectedById();
  const set = useSetLevels();
  const [kind, setKind] = useState<AccessKind>("connector");
  const [pending, setPending] = useState<Record<string, Level>>({});
  const first = useMemo(() => {
    for (const a of visible) {
      const tree = access.byAgent.get(a.id);
      if (tree !== undefined) return tree;
    }
    return undefined;
  }, [visible, access.byAgent]);
  const columns = useMemo(() => accessColumns(first, kind), [first, kind]);
  const table = first !== undefined && columns.length > 0 && !access.loading;
  const busyAgents = useMemo(() => {
    const out = new Set<string>();
    for (const k of Object.keys(pending)) {
      const sep = k.indexOf("|");
      out.add(sep === -1 ? k : k.slice(0, sep));
    }
    return out;
  }, [pending]);
  const busyRef = useRef(busyAgents);
  busyRef.current = busyAgents;
  const segmentedItems = useMemo(
    () => [
      { key: "connector", label: t("access.kind.connectors") },
      { key: "builtin", label: t("access.kind.builtin") },
    ],
    [t],
  );
  const hasGmailNote = useMemo(() => columns.some(leavesGmailOut), [columns]);

  const cycle = useCallback(
    (agent: Agent, r: AccessResource, current: LevelState) => {
      if (busyRef.current.has(agent.id)) return;
      tapHaptic();
      const level = nextLevel(r, current);
      const k = `${agent.id}|${r.id}`;
      setPending((p) => ({ ...p, [k]: level }));
      set.mutate(
        { agentId: agent.id, changes: { [r.id]: level } },
        {
          onError: (e) => {
            errorHaptic();
            failed(e);
          },
          onSettled: () =>
            setPending((p) => {
              const next = { ...p };
              delete next[k];
              return next;
            }),
        },
      );
    },
    [set, failed],
  );

  if (!admin) {
    return (
      <SettingsPage title={t("settings.section.access")}>
        <View style={styles.note}>
          <Note icon="lock">{t("settings.readOnly")}</Note>
        </View>
      </SettingsPage>
    );
  }
  return (
    <SettingsPage title={t("settings.section.access")}>
      <GroupedFooter>{t("settings.sectionText.access")}</GroupedFooter>
      <View style={styles.head}>
        <InfoHint
          name={t("common.about", { label: t("access.matrixTitle") })}
          text={t("access.matrixHint")}
          variant="title"
        >
          <Text variant="title" tone="ink">
            {t("access.matrixTitle")}
          </Text>
        </InfoHint>
        <Segmented items={segmentedItems} value={kind} onChange={(k) => setKind(k as AccessKind)} />
      </View>
      {access.unavailable ? <GroupedFooter>{t("access.unavailable")}</GroupedFooter> : null}
      {agents.isLoading || (visible.length > 0 && access.loading) ? (
        <ActivityIndicator color={c.muted} style={styles.loading} />
      ) : null}
      {agents.isSuccess && all.length === 0 ? (
        <FirstUse
          place="agents"
          size="panel"
          acts={mayCreate(org, "agent")}
          label={t("mobile.homeNow.first.create")}
          onPress={() => createAgent()}
        />
      ) : null}
      {first && columns.length === 0 && kind === "connector" ? (
        <FirstUse
          place="access"
          size="panel"
          acts={addsConnectors(org)}
          label={t("mobile.empty.access.action")}
          onPress={() => router.push("/connectors")}
        />
      ) : null}
      {table
        ? visible.map((a) => {
            const tree = access.byAgent.get(a.id);
            const mineById = new Map<string, AccessResource>();
            if (tree) {
              for (const x of resourcesOf(tree)) mineById.set(x.id, x);
            }
            const agentBusy = busyAgents.has(a.id);
            return (
              <View key={a.id}>
                <GroupedHeader>{a.role ? `${a.name} · ${a.role}` : a.name}</GroupedHeader>
                <GroupedList>
                  {columns.map((col) => {
                    const name = resourceName(t, col, items);
                    const item = col.connectionId ? items.get(col.connectionId) : undefined;
                    const lead = col.connectionId
                      ? {
                          leading: <ConnectorIcon def={item?.def ?? null} image={item?.image} label={name} size={30} />,
                        }
                      : { icon: AREA_ICON[col.area ?? ""] ?? "circle" };
                    const r = mineById.get(col.id);
                    if (!r) return <GroupedRow key={col.id} {...lead} label={name} value={t("access.level.none")} />;
                    const level = pending[`${a.id}|${r.id}`] ?? levelOf(r);
                    const asks = asksAt(r, level).length > 0;
                    return (
                      <GroupedRow
                        key={col.id}
                        {...lead}
                        label={name}
                        {...(asks ? { sub: t("access.asksLegend") } : {})}
                        value={t(`access.level.${level}`)}
                        disabled={agentBusy}
                        onPress={() => cycle(a, r, level)}
                      />
                    );
                  })}
                </GroupedList>
              </View>
            );
          })
        : null}
      {table ? <GroupedFooter>{t("mobile.settings.access.how")}</GroupedFooter> : null}
      {table && hasGmailNote ? <GroupedFooter>{t("connectors.googleGmailAccess.hint")}</GroupedFooter> : null}
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  note: { paddingHorizontal: 4, paddingTop: 10 },
  head: { gap: 12, paddingHorizontal: 4, paddingTop: 20, paddingBottom: 4 },
  loading: { marginVertical: 16 },
});
