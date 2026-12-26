import { type Agent, type AgentSkill, keys, useAgentSkills, useSkillAction } from "@dougbot/client";
import { editsAgent, managesAgent, seesDetails } from "@dougbot/client/lib/audience";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { EmptyState, GroupedFooter, GroupedList, GroupedRow, SearchField } from "@/ui";
import { router } from "@/ui/navigation";
import { Note } from "../ai/parts";
import { Gap, SettingsPage } from "../settings/parts";
import { useColors, useDirectory, useErrorToast, useOrgId } from "../shared/hooks";
import { RetryLine } from "../shared/TeamSkyEmpty";

const EMPTY_SKILLS: AgentSkill[] = [];
const COLLATOR_MAX = 16;
const collators = new Map<string, Intl.Collator>();
function collatorFor(lang: string): Intl.Collator {
  let c = collators.get(lang);
  if (!c) {
    c = new Intl.Collator(lang);
    if (collators.size >= COLLATOR_MAX) collators.clear();
    collators.set(lang, c);
  }
  return c;
}
const foldSkill = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

/** Opens an agent's skills screen from its profile. */
export const openAgentSkills = (agentId: string) =>
  router.push({ pathname: "/agent-skills/[id]", params: { id: agentId } });

/**
 * An agent's skills ("Habilidades"): toggles for who edits or manages the agent (sending the full library assignment
 * list on every change), or the enabled skills for read-only viewers.
 */
export function AgentSkillsScreen({ agentId }: { agentId: string }) {
  const { t } = useTranslation();
  const agent = useDirectory().agentById.get(agentId);
  const details = seesDetails(agent);

  if (!agent || !details) {
    return (
      <SettingsPage title={t("skills.agentTitle")}>
        <EmptyState icon="agent" title={t("mobile.agentEdit.missing")} />
      </SettingsPage>
    );
  }

  return <AgentSkillsBody agentId={agentId} agent={agent} />;
}

function AgentSkillsBody({ agentId, agent }: { agentId: string; agent: Agent }) {
  const { t, i18n } = useTranslation();
  const c = useColors();
  const orgId = useOrgId();
  const qc = useQueryClient();
  const failed = useErrorToast();
  const skills = useAgentSkills(orgId, agentId, true);
  const action = useSkillAction(orgId);
  const [q, setQ] = useState("");
  const [pending, setPending] = useState<Record<string, boolean>>({});

  const editable = editsAgent(agent) || managesAgent(agent);
  const unavailable = skills.isError && (skills.error as { status?: number } | null)?.status === 404;
  const list = skills.data ?? EMPTY_SKILLS;
  const isEnabled = (s: AgentSkill) => pending[s.id] ?? s.enabled;
  const visible = useMemo(() => (editable ? list : list.filter((s) => s.enabled)), [editable, list]);
  const prepared = useMemo(() => {
    const ordered = editable
      ? [...visible].sort((a, b) => collatorFor(i18n.language).compare(a.name, b.name))
      : visible;
    return ordered.map((skill) => ({ skill, hay: foldSkill(`${skill.name} ${skill.description}`) }));
  }, [visible, editable, i18n.language]);
  const sorted = useMemo(() => {
    const needle = foldSkill(q.trim());
    if (!editable) {
      if (!needle) return visible;
      const out: AgentSkill[] = [];
      for (let i = 0; i < prepared.length; i++) {
        const entry = prepared[i] as (typeof prepared)[number];
        if (entry.hay.includes(needle)) out.push(entry.skill);
      }
      return out;
    }
    const on: AgentSkill[] = [];
    const off: AgentSkill[] = [];
    for (let i = 0; i < prepared.length; i++) {
      const entry = prepared[i] as (typeof prepared)[number];
      if (needle && !entry.hay.includes(needle)) continue;
      if (pending[entry.skill.id] ?? entry.skill.enabled) on.push(entry.skill);
      else off.push(entry.skill);
    }
    return on.length === 0 ? off : off.length === 0 ? on : [...on, ...off];
  }, [prepared, editable, q, pending, visible]);

  const toggleSkill = (target: AgentSkill) => {
    const all = skills.data ?? [];
    if (all.length === 0) return;
    const next = !isEnabled(target);
    setPending((p) => ({ ...p, [target.id]: next }));
    action.mutate(
      {
        type: "assign",
        agentId,
        skills: all.map((s) => ({
          skillId: s.id,
          enabled: s.id === target.id ? next : isEnabled(s),
        })),
      },
      {
        onSuccess: (saved) => {
          if (Array.isArray(saved)) qc.setQueryData(keys.agentSkills(orgId, agentId), saved);
        },
        onError: failed,
        onSettled: () =>
          setPending((p) => {
            const copy = { ...p };
            delete copy[target.id];
            return copy;
          }),
      },
    );
  };

  return (
    <SettingsPage title={t("skills.agentTitle")} subtitle={agent.name}>
      {unavailable ? (
        <View style={styles.note}>
          <Note icon="info">{t("skills.unavailable")}</Note>
        </View>
      ) : (
        <>
          <GroupedFooter>{t("skills.agentSubtitle", { name: agent.name })}</GroupedFooter>
          {skills.isLoading ? (
            <ActivityIndicator color={c.muted} style={styles.loading} />
          ) : skills.isError && !skills.data ? (
            <View style={styles.note}>
              <RetryLine onRetry={() => void skills.refetch()} />
            </View>
          ) : (
            <>
              {list.length > 8 ? (
                <View style={styles.search}>
                  <SearchField
                    value={q}
                    onChangeText={setQ}
                    placeholder={t("skills.search")}
                    accessibilityLabel={t("skills.search")}
                  />
                </View>
              ) : (
                <Gap />
              )}
              {visible.length === 0 ? (
                <EmptyState icon="puzzle" size="panel" title={t("skills.agentEmpty", { name: agent.name })} />
              ) : sorted.length === 0 ? (
                <EmptyState icon="puzzle" size="inline" title={t("skills.noResults", { q: q.trim() })} />
              ) : (
                <GroupedList>
                  {sorted.map((s) =>
                    editable ? (
                      <GroupedRow
                        key={s.id}
                        icon="puzzle"
                        label={s.name}
                        sub={s.description}
                        subLines={2}
                        toggle={isEnabled(s)}
                        onPress={() => toggleSkill(s)}
                      />
                    ) : (
                      <GroupedRow
                        key={s.id}
                        icon="puzzle"
                        label={s.name}
                        sub={s.description}
                        subLines={2}
                        chevron
                        onPress={() => router.push(`/settings/skills/${s.id}`)}
                      />
                    ),
                  )}
                </GroupedList>
              )}
              {editable ? (
                <>
                  <Gap />
                  <GroupedList>
                    <GroupedRow
                      icon="sliders"
                      label={t("skills.manage")}
                      chevron
                      onPress={() => router.push("/settings/skills")}
                    />
                  </GroupedList>
                </>
              ) : null}
            </>
          )}
        </>
      )}
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  loading: { marginVertical: 16 },
  note: { paddingHorizontal: 4, paddingTop: 10 },
  search: { paddingHorizontal: 4, paddingTop: 10, paddingBottom: 8 },
});
