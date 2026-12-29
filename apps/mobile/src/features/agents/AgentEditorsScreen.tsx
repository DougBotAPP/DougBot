import { type Agent, type AgentEditors, type OrgRole, useRoles, useUpdateAgent } from "@dougbot/client";
import { editorsOf, editorsSummary } from "@dougbot/client/lib/audience";
import { errorText } from "@dougbot/client/lib/errors";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import { isEveryone, sortRoles } from "@dougbot/client/lib/roles";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { GroupedFooter, RoleMark, useToast } from "@/ui";
import { router } from "@/ui/navigation";
import { SettingsPage } from "../settings/parts";
import { AccessList, type AccessListRow } from "../shared/AccessList";
import { useDirectory, useOrgId } from "../shared/hooks";
import { goBack, successHaptic } from "../shared/parts";

type Level = "in" | "out";

/** Opens an agent's "Quem pode editar" (ADR 0085 addendum of 2026-11-17). */
export const openAgentEditors = (agentId: string) =>
  router.push({ pathname: "/agent-editors/[id]", params: { id: agentId } });

function same(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  if (a.length === 0) return true;
  const set = new Set(b);
  for (let i = 0; i < a.length; i++) {
    if (!set.has(a[i] as string)) return false;
  }
  return true;
}

/** "Quem pode editar" in one line, the web's: its owner, then the people and roles it names, or "Só quem cuida dele". */
export function useEditorsSummary() {
  const { t } = useTranslation();
  const dir = useDirectory();
  const roles = useRoles(useOrgId()).data?.roles;
  const roleById = useMemo(() => {
    const map = new Map<string, OrgRole>();
    if (!roles) return map;
    for (const r of roles) {
      if (!map.has(r.id)) map.set(r.id, r);
    }
    return map;
  }, [roles]);
  return useCallback(
    (agent: Agent) =>
      editorsSummary(
        t,
        agent,
        (id) => dir.memberById.get(id)?.name,
        (id) => roleById.get(id)?.name,
      ),
    [t, dir.memberById, roleById],
  );
}

/**
 * "Quem pode editar" an agent (ADR 0085 addendum of 2026-11-17) on the shared `AccessList`, the phone's `AccessDialog`:
 * the roles and people who also change how it works (its instructions, role, skills and routines), Save in the bar.
 * Who looks after it (its owner, the administrators, who edits agents and talks to it) always edits. Opened from its
 * settings by its owner and who manages it (the server's rule, `setAgentEditors`).
 */
export function AgentEditorsScreen({ agentId }: { agentId: string }) {
  const { t } = useTranslation();
  const dir = useDirectory();
  const agent = dir.agentById.get(agentId);
  if (!agent) return <SettingsPage title={t("editors.section")} />;
  return <EditorsForm key={agent.id} agent={agent} />;
}

function EditorsForm({ agent }: { agent: Agent }) {
  const { t, i18n } = useTranslation();
  const orgId = useOrgId();
  const toast = useToast();
  const dir = useDirectory();
  const roles = useRoles(orgId);
  const update = useUpdateAgent(orgId, agent.id);
  const g = agentGrammar(agent.name);
  const initial = useMemo(() => editorsOf(agent), [agent]);
  const [draft, setDraft] = useState<AgentEditors>(initial);
  const draftRoleIds = useMemo(() => new Set(draft.roleIds), [draft.roleIds]);
  const draftUserIds = useMemo(() => new Set(draft.userIds), [draft.userIds]);
  const changed = useMemo(
    () => !same(draft.userIds, initial.userIds) || !same(draft.roleIds, initial.roleIds),
    [draft.userIds, draft.roleIds, initial.userIds, initial.roleIds],
  );
  const busy = update.isPending;

  const save = () =>
    update.mutate(
      { editors: draft },
      {
        onSuccess: () => {
          successHaptic();
          toast({ title: t("editors.saved", g) });
          goBack();
        },
        onError: (err: unknown) => toast({ title: errorText(t, err, i18n.language), icon: "x" }),
      },
    );

  const levelName = (level: Level) => (level === "in" ? t("editors.access.level") : t("editors.access.out"));
  const pick = useCallback(
    (list: "roleIds" | "userIds", id: string, label: string, selected: ReadonlySet<string>): AccessListRow<Level> => ({
      key: id,
      icon: list === "roleIds" ? "shield" : "person",
      label,
      level: selected.has(id) ? "in" : "out",
      levels: ["out", "in"],
      onChange: (next) =>
        setDraft((d) => ({
          ...d,
          [list]: next === "in" ? [...d[list].filter((x) => x !== id), id] : d[list].filter((x) => x !== id),
        })),
    }),
    [],
  );
  const roleList = useMemo(
    () => sortRoles((roles.data?.roles ?? []).filter((r) => !isEveryone(r))),
    [roles.data?.roles],
  );
  // Its owner always edits it: never one of the names.
  const people = useMemo(
    () => [...dir.memberById.values()].filter((m) => m.userId !== agent.ownerUserId),
    [dir.memberById, agent.ownerUserId],
  );
  const roleRows = useMemo(
    () =>
      roleList.map((r) => ({
        ...pick("roleIds", r.id, r.name, draftRoleIds),
        leading: <RoleMark color={r.color} icon={r.icon} size={24} />,
      })),
    [roleList, pick, draftRoleIds],
  );
  const peopleRows = useMemo(
    () =>
      people.map((m) => ({
        ...pick("userIds", m.userId, m.name, draftUserIds),
        ...(m.email ? { hint: m.email } : {}),
      })),
    [people, pick, draftUserIds],
  );

  return (
    <SettingsPage
      title={t("editors.section")}
      locked={busy}
      action={{ label: t("common.save"), onPress: save, disabled: !changed || busy }}
    >
      <GroupedFooter>{t("editors.access.text", g)}</GroupedFooter>
      <View style={styles.bleed}>
        <AccessList
          levelName={() => t("editors.access.level")}
          rows={[
            {
              key: "keepers",
              icon: "members",
              label: t("editors.access.base", g),
              hint: t("editors.access.baseDetail", g),
              level: "in" as Level,
              levels: ["in"],
              onChange: () => {},
            },
          ]}
        />
        <AccessList title={t("editors.access.roles")} levelName={levelName} rows={roleRows} />
        <AccessList title={t("editors.access.people")} levelName={levelName} rows={peopleRows} />
        <View style={styles.inset}>
          <GroupedFooter>{t("editors.note", g)}</GroupedFooter>
        </View>
      </View>
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  // The shared access list brings its own side margins; the settings page has them already.
  bleed: { marginHorizontal: -16 },
  inset: { paddingHorizontal: 16 },
});
