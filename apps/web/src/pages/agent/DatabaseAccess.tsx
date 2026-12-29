import type { AgentDatabase, DatabaseConnection, DatabasePolicy } from "@dougbot/client";
import { useAgentDatabases, useDatabases, useSetAgentDatabase } from "@dougbot/client";
import type { Level } from "@dougbot/client/lib/access-levels";
import { databaseRulesCount, defaultDatabasePolicy } from "@dougbot/client/lib/databases";
import { rowIndex } from "@dougbot/client/lib/row-lookup";
import { Card } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { RuleLevelRow, useRuleDraft } from "@/components/AccessLevels";
import { DatabaseIcon } from "@/components/DatabaseConnect";
import { DatabaseRulesPanel } from "@/components/DatabaseRules";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import { CardHead, useAgentEdit } from "./context";

const byAccount = rowIndex<AgentDatabase>((d) => d.connectionId, "first");

/**
 * Ferramentas e acesso → Bancos de dados (ADR 0039): one row per database of
 * the organization, "Sem acesso" or "Ler", and the rules. Each database
 * saves on its own ("Salvar"), outside the page's save bar, like email.
 */
export function DatabaseAccessCard() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const { agent, can } = useAgentEdit();
  const connections = useDatabases(org.id);
  const saved = useAgentDatabases(org.id, agent.id, (connections.data?.length ?? 0) > 0);
  const list = connections.data ?? [];
  if (list.length === 0) return null;
  const grants = list.length >= 48 ? byAccount(saved.data) : undefined;
  return (
    <Card as="section" className="agp-card" aria-labelledby="ac-databases">
      <CardHead id="ac-databases" icon="database" title={t("database.agent.title")} />
      <ul className="level-list" aria-label={t("database.agent.title")}>
        {list.map((connection) => (
          <DatabaseRowAccess
            key={connection.id}
            connection={connection}
            saved={
              (grants ? grants.get(connection.id) : saved.data?.find((row) => row.connectionId === connection.id)) ??
              null
            }
            loading={saved.isLoading}
            editable={can("levels")}
          />
        ))}
      </ul>
    </Card>
  );
}

interface Draft {
  level: Level;
  policy: DatabasePolicy;
}

const draftOf = (connection: DatabaseConnection, saved: AgentDatabase | null): Draft => ({
  level: saved?.level === "read" ? "read" : "none",
  policy: saved?.policy ?? defaultDatabasePolicy(connection),
});

function DatabaseRowAccess({
  connection,
  saved,
  loading,
  editable,
}: {
  connection: DatabaseConnection;
  saved: AgentDatabase | null;
  loading: boolean;
  editable: boolean;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const { agent } = useAgentEdit();
  const toast = useToast();
  const set = useSetAgentDatabase(org.id);
  const editor = useRuleDraft(draftOf(connection, saved));
  const { draft, change, reset, setError } = editor;
  const save = () =>
    set.mutate(
      {
        agentId: agent.id,
        connectionId: connection.id,
        input: { level: draft.level === "none" ? "none" : "read", policy: draft.policy },
      },
      {
        onSuccess: () => {
          reset();
          toast.show(t("database.agent.saved", { name: agent.name }));
        },
        onError: () => setError(t("mail.agent.saveError.unknown")),
      },
    );
  const count = databaseRulesCount(draft.policy);
  return (
    <RuleLevelRow
      icon={<DatabaseIcon />}
      name={connection.label}
      hint={
        draft.level === "none"
          ? undefined
          : connection.wholeServer
            ? draft.policy.databases?.length
              ? t("database.agent.someDatabases", { count: draft.policy.databases.length, name: connection.label })
              : t("database.agent.allDatabases", { name: connection.label })
            : t("database.agent.levelText")
      }
      levels={["none", "read"]}
      value={draft.level}
      onChange={editable && !loading ? (level) => change({ level }) : undefined}
      editor={editor}
      label={t("database.agent.rulesOf", { name: connection.label })}
      count={count}
      pending={set.isPending}
      save={editable ? save : undefined}
    >
      <DatabaseRulesPanel
        connection={connection}
        policy={draft.policy}
        onChange={(policy) => change({ policy })}
        disabled={!editable}
      />
    </RuleLevelRow>
  );
}
