import type { AccessTool, Agent } from "@dougbot/client";
import { useAgents } from "@dougbot/client";
import {
  type AccessResource,
  accessCell,
  asksAt,
  type Level,
  type LevelState,
  leavesGmailOut,
  levelOf,
  nextLevel,
  resourcesOf,
  toolsAt,
} from "@dougbot/client/lib/access-levels";
import { managesAgent } from "@dougbot/client/lib/audience";
import type { ConnectedItem } from "@dougbot/client/lib/connected";
import {
  resourceName,
  useConnectedById as useItems,
  useSetLevels as useLevels,
} from "@dougbot/client/lib/use-access-levels";

export { resourceName };

import type { agentGrammar } from "@dougbot/client/lib/grammar";
import { addsConnectors, can, makesAgents } from "@dougbot/client/lib/permissions";
import { builtinToolText } from "@dougbot/client/lib/scopes";
import { labelIsName } from "@dougbot/client/lib/tool-labels";
import { partsOf, toolName } from "@dougbot/client/lib/tool-review";
import {
  type AgentAppearance,
  Alert,
  Button,
  Card,
  CardHeader,
  Chip,
  CountChip,
  cx,
  EmptyState,
  Icon,
  type IconName,
  InfoHint,
  Segmented,
} from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import type { TFunction } from "i18next";
import { type ComponentProps, type ReactNode, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { ConnectorIcon } from "@/components/connector-icon";
import { LoadingList } from "@/components/Loading";
import { CreateAgentButton } from "@/components/new-agent/CreateAgentTrigger";
import { useOrg } from "@/components/org-context";
import { useAgentsAccess } from "@/hooks/useAgentsAccess";
import { useRightHandLook } from "@/hooks/useRightHandLook";
import { softBreaks } from "@/lib/soft-breaks";

type TT = (key: string, options: Record<string, string>) => string;

const AREA_ICON: Record<string, IconName> = {
  context: "search",
  drive: "drive",
  issues: "issues",
  calendar: "calendar",
  wiki: "book",
  skills: "bolt",
  schedule: "routines",
  sandbox: "computer",
  browser: "globe",
  setup: "edit",
  desktop: "pointer",
};

export const useConnectedById = () => useItems(useOrg().org.id);
export const useSetLevels = () => useLevels(useOrg().org.id);

export function ResourceIcon({
  resource,
  items,
  name,
}: {
  resource: Pick<AccessResource, "connectionId" | "area">;
  items: Map<string, ConnectedItem>;
  name: string;
}) {
  if (resource.connectionId) {
    const item = items.get(resource.connectionId);
    return <ConnectorIcon def={item?.def ?? null} image={item?.image} label={name} />;
  }
  return (
    <span className="connector-icon connector-icon--mono" aria-hidden="true">
      <Icon name={AREA_ICON[resource.area ?? ""] ?? "settings"} />
    </span>
  );
}

/**
 * A tool in words, "Ler arquivo" for `github_get_file_contents` (`toolName`: the catalog, else its verb and nouns); a
 * custom tool's label when someone named it; built-ins translated.
 */
export function toolLabel(t: TFunction, r: AccessResource, tool: AccessTool) {
  if (r.kind === "builtin") return builtinToolText(t, tool).label;
  if (r.custom && !labelIsName(tool.label, tool.name)) return tool.label;
  const prefix = r.connector && !r.custom ? `${r.connector === "google-workspace" ? "google" : r.connector}_` : "";
  // A numbered connection's tools (`linear_2_create_issue`) lose the number too.
  const own = prefix && tool.name.startsWith(prefix) ? tool.name.slice(prefix.length).replace(/^\d+_/, "") : tool.name;
  return toolName(t, partsOf(own), own);
}

/**
 * What a level means for a resource: a sentence for built-in areas (in the agent's own words, `agentGrammar`), the
 * tools for connectors. Nothing for "Sem acesso": the control says it.
 */
export function levelText(t: TFunction, r: AccessResource, level: LevelState, g: ReturnType<typeof agentGrammar>) {
  if (level === "none") return null;
  if (level === "custom") return t("access.customText");
  if (r.kind === "builtin") {
    const text = (t as unknown as TT)(`access.areaText.${r.area}.${level}`, {
      name: g.name,
      context: g.context ?? "",
      defaultValue: "",
    });
    if (text) return text;
  }
  const names = toolsAt(r, level)
    .filter((x) => !x.sensitive)
    .map((x) => toolLabel(t, r, x));
  if (names.length === 0) return t("access.noTools");
  return names.length > 6
    ? t("access.toolsMore", { tools: names.slice(0, 6).join(" · "), count: names.length - 6 })
    : names.join(" · ");
}

/**
 * One resource and its level: icon, name and the choice (Sem acesso / Ler / Ler e escrever) on one line, what the
 * level gives behind an ⓘ beside the name, and under them one line of facts (what asks for approval, the row's own
 * settings). Without `onChange` it only shows the level, as a chip, or as the faded control (`locked`) in a list whose
 * other rows can be changed. The agent page and "Criar agente".
 */
export function LevelRow({
  icon,
  name,
  meta,
  hint,
  asks = [],
  levels,
  value,
  onChange,
  tag,
  side,
  extra,
  below,
  belowHidden,
  changed,
  locked,
}: {
  icon: ReactNode;
  name: string;
  /**
   * A short fact under the name, inside the row (the account, a server's host). A list passes it on every row, `null`
   * where there is none, so its rows share one height and one axis.
   */
  meta?: ReactNode;
  /** What the chosen level gives, behind an ⓘ beside the name. */
  hint?: ReactNode;
  asks?: string[];
  levels: Level[];
  value: LevelState;
  onChange?: (level: Level) => void;
  /** Next to the name ("Alterado" on the agent page). */
  tag?: ReactNode;
  /** A quiet action before the level, on the name's line ("Regras"). */
  side?: ReactNode;
  /** The row's quiet facts and small settings, after what asks (what it was before, who gives the access, a switch). */
  extra?: ReactNode;
  /** A full-width part under the row (GitHub: which repositories). */
  below?: ReactNode;
  /** `below` stays in the page, out of sight (a closed panel that keeps what was typed in it). */
  belowHidden?: boolean;
  /** Marked as changed and not saved yet. */
  changed?: boolean;
  /** Without `onChange`: the level control itself, faded, so the row keeps its neighbours' shape. */
  locked?: boolean;
}) {
  const { t } = useTranslation();
  const options = [
    ...levels.map((l) => ({ value: l as LevelState, label: t(`access.level.${l}`) })),
    ...(value === "custom" ? [{ value: "custom" as LevelState, label: t("access.level.custom") }] : []),
  ];
  return (
    <li
      className={cx("level-row ac-mediarow", meta !== undefined && "level-row--meta")}
      data-changed={changed || undefined}
    >
      <span className="ac-mediarow__face">{icon}</span>
      <span className="ac-mediarow__head">
        <span className="level-row__name">
          <span className="ac-hintline">
            {/* A long mailbox address breaks at its own joints before it breaks mid-word. */}
            <span>{softBreaks(name, "@.")}</span>
            {hint && <InfoHint name={t("common.about", { label: name })}>{hint}</InfoHint>}
          </span>
          {tag}
        </span>
        {meta && <span className="ac-mediarow__meta">{meta}</span>}
      </span>
      {side && <span className="level-row__side">{side}</span>}
      <span className="ac-mediarow__end ac-mediarow__end--wrap">
        {onChange || locked ? (
          <Segmented
            size="sm"
            className="level-row__choice"
            label={t("access.levelOf", { name })}
            value={value}
            disabled={!onChange}
            onValueChange={(l) => l !== "custom" && onChange?.(l)}
            options={options}
          />
        ) : (
          <Chip icon={value === "none" ? "dash" : value === "custom" ? "settings" : "check"}>
            {t(`access.level.${value}`)}
          </Chip>
        )}
      </span>
      <span
        className="ac-mediarow__body level-row__text"
        hidden={asks.length === 0 && !extra && (!below || belowHidden)}
      >
        {(asks.length > 0 || extra) && (
          <span className="level-row__facts">
            {asks.length > 0 && (
              <span className="level-row__asks ac-iconline">
                <Icon name="lock" size={14} />
                <span>
                  {t("access.asksList", { tools: asks.slice(0, 3).join(", ") })}
                  {asks.length > 3 && ` ${t("access.asksMore", { count: asks.length - 3 })}`}
                </span>
              </span>
            )}
            {extra}
          </span>
        )}
        {below && (
          <div className="level-row__below" hidden={belowHidden}>
            {below}
          </div>
        )}
      </span>
    </li>
  );
}

/** Local edits belong to one saved version. An intervening server update retires them,
 * even if the server later returns to its original value. Untouched rows need no serialization. */
export function useRuleDraft<T extends object>(saved: T) {
  const [edit, setEdit] = useState<{ from: string; draft: T } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const reset = () => {
    setEdit(null);
    setError(null);
    setRound((n) => n + 1);
  };
  if (edit && edit.from !== JSON.stringify(saved)) reset();
  const draft = edit?.draft ?? saved;
  const change = (patch: Partial<T>) => {
    setError(null);
    setEdit({ from: edit?.from ?? JSON.stringify(saved), draft: { ...draft, ...patch } });
  };
  const dirty = edit !== null && JSON.stringify(draft) !== edit.from;
  return { draft, change, setError, reset, dirty, error, round };
}

export function RuleLevelRow({
  editor,
  label,
  count,
  save,
  pending,
  children,
  ...row
}: ComponentProps<typeof LevelRow> & {
  editor: Pick<ReturnType<typeof useRuleDraft>, "reset" | "error" | "dirty" | "round">;
  label: string;
  count: number;
  save?: () => void;
  pending: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const controls = useId();
  const [open, setOpen] = useState(false);
  const { dirty, error, reset, round } = editor;
  const on = row.value !== "none";
  return (
    <LevelRow
      {...row}
      changed={dirty}
      side={
        on && (
          <>
            <Button
              variant="link"
              aria-label={label}
              aria-expanded={open}
              aria-controls={controls}
              onClick={() => setOpen((v) => !v)}
            >
              {t("mail.agent.rules")}
            </Button>
            {count > 0 && <CountChip size="sm">{count}</CountChip>}
          </>
        )
      }
      belowHidden={!(open && on) && !dirty && !error}
      below={
        (on || dirty || error) && (
          <div className="mail-agent">
            {/* Keep typed fields mounted while folded. Cancel and save discard even an invalid local input. */}
            {on && (
              <div id={controls} key={round} className="level-row__rulespanel" hidden={!open}>
                {children}
              </div>
            )}
            {error && <Alert>{error}</Alert>}
            {dirty && save && (
              <div className="mail-agent__save">
                <span className="small muted">{t("mail.agent.unsaved")}</span>
                <Button size="sm" onClick={reset}>
                  {t("common.cancel")}
                </Button>
                <Button size="sm" variant="primary" disabled={pending} loading={pending} onClick={() => save()}>
                  {t("mail.agent.save")}
                </Button>
              </div>
            )}
          </div>
        )
      }
    />
  );
}

/**
 * Settings → "Agentes e acesso" (admins): agents × connectors (or the
 * built-in areas), each cell a level. A click cycles Sem acesso → Ler → Ler
 * e escrever and saves right away. Fine-tuning per tool is the connector's
 * "Ferramentas" (what the organization allows at all). Only the agents the
 * person manages (`managesAgent`, ADR 0085 addendum of 2026-11-17): someone's
 * private agent stays out of reach of who merely holds "Editar qualquer agente".
 */
export function AccessMatrixSection() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const look = useRightHandLook();
  const admin = can(org, "manage_agents");
  const agents = useAgents(org.id);
  const list = (agents.data ?? []).filter((a) => managesAgent(a));
  const access = useAgentsAccess(list, admin);
  const items = useConnectedById();
  const set = useSetLevels();
  const [kind, setKind] = useState<"connector" | "builtin">("connector");
  const [pending, setPending] = useState<Record<string, Level>>({});
  if (!admin) return null;
  const first = access.byAgent.values().next().value;
  const columns = first ? resourcesOf(first).filter((r) => r.kind === kind) : [];
  const table = first !== undefined && columns.length > 0 && !access.loading;
  const busyAgents = new Set(Object.keys(pending).map((k) => k.split("|")[0]));
  const levelLabel = (l: LevelState) => t(`access.level.${l}`);

  const cycle = (agent: Agent, r: AccessResource, current: LevelState) => {
    if (busyAgents.has(agent.id)) return;
    const level = nextLevel(r, current);
    const k = `${agent.id}|${r.id}`;
    setPending((p) => ({ ...p, [k]: level }));
    set.mutate(
      { agentId: agent.id, changes: { [r.id]: level } },
      {
        onSettled: () =>
          setPending((p) => {
            const next = { ...p };
            delete next[k];
            return next;
          }),
      },
    );
  };

  return (
    <Card aria-labelledby="sec-access">
      <CardHeader
        id="sec-access"
        icon="agent"
        title={t("access.matrixTitle")}
        hint={{
          name: t("common.about", { label: t("access.matrixTitle") }),
          text: (
            <>
              {t("access.matrixHint")}{" "}
              <Link
                className="ac-link"
                to="/org/$orgId/settings/$section"
                params={{ orgId: org.id, section: "connectors" }}
              >
                {t("access.openConnectors")}
              </Link>
            </>
          ),
        }}
        action={
          <Segmented
            size="sm"
            label={t("access.kindLabel")}
            value={kind}
            onValueChange={setKind}
            options={[
              { value: "connector", label: t("access.kind.connectors") },
              { value: "builtin", label: t("access.kind.builtin") },
            ]}
          />
        }
      />
      {access.unavailable && <p className="small muted">{t("access.unavailable")}</p>}
      {(agents.isLoading || (list.length > 0 && access.loading)) && (
        <LoadingList count={Math.min(Math.max(list.length, 2), 5)} trailing />
      )}
      {agents.isSuccess && list.length === 0 && (
        <EmptyState
          size="panel"
          agent={look}
          title={t(makesAgents(org) ? "access.noAgentsTitle" : "team.emptyViewerTitle")}
          actions={makesAgents(org) && <CreateAgentButton />}
        >
          {t(makesAgents(org) ? "access.noAgents" : "team.emptyViewer")}
        </EmptyState>
      )}
      {first && columns.length === 0 && <NoConnectors look={look} />}
      {table && (
        <div className="level-matrix">
          <table>
            <thead>
              <tr>
                <th scope="col">{t("access.agentCol")}</th>
                {columns.map((r) => {
                  const name = resourceName(t, r, items);
                  return (
                    <th key={r.id} scope="col">
                      <span className="level-matrix__head ac-iconline">
                        <ResourceIcon resource={r} items={items} name={name} />
                        {name}
                      </span>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {list.map((a) => {
                const tree = access.byAgent.get(a.id);
                const mine = tree ? resourcesOf(tree) : [];
                return (
                  <tr key={a.id}>
                    <th scope="row">
                      <span className="level-matrix__agent ac-iconline">
                        <AgentAvatar agentId={a.id} name={a.name} size="sm" />
                        <span>
                          {a.name}
                          {a.role && <span className="muted"> · {a.role}</span>}
                        </span>
                      </span>
                    </th>
                    {columns.map((col) => {
                      const r = accessCell(mine, col.id);
                      const name = resourceName(t, col, items);
                      if (!r) {
                        return (
                          <td key={col.id}>
                            <span className="small muted">{t("access.level.none")}</span>
                          </td>
                        );
                      }
                      const level = pending[`${a.id}|${r.id}`] ?? levelOf(r);
                      const asks = asksAt(r, level).length > 0;
                      const label = t(asks ? "access.cellAsks" : "access.cell", {
                        agent: a.name,
                        resource: name,
                        level: levelLabel(level),
                      });
                      return (
                        <td key={col.id}>
                          <button
                            type="button"
                            className="level-pill"
                            data-level={level}
                            aria-label={label}
                            title={label}
                            aria-busy={pending[`${a.id}|${r.id}`] !== undefined || undefined}
                            disabled={busyAgents.has(a.id)}
                            onClick={() => cycle(a, r, level)}
                          >
                            {levelLabel(level)}
                            {asks && <Icon name="lock" />}
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {table && (
        <div className="level-legend small muted">
          <span>{t("access.matrixHow")}</span>
          {columns.some(leavesGmailOut) && <span>{t("connectors.googleGmailAccess.hint")}</span>}
          {(["none", "read", "write"] as const).map((l) => (
            <span key={l} className="level-pill level-pill--static" data-level={l}>
              {levelLabel(l)}
            </span>
          ))}
          <span className="level-legend__asks">
            <Icon name="lock" />
            {t("access.asksLegend")}
          </span>
        </div>
      )}
    </Card>
  );
}

/** No connector in the workspace yet, on an agent's access and on the matrix: the way to it, or who has it. */
export function NoConnectors({ look }: { look: AgentAppearance | true }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const admin = addsConnectors(org);
  return (
    <EmptyState
      size="panel"
      agent={look}
      title={t(admin ? "access.noConnectorsTitle" : "access.noConnectorsViewerTitle")}
      actions={
        admin && (
          <Button asChild variant="primary" icon="plus">
            <Link to="/org/$orgId/settings/$section" params={{ orgId: org.id, section: "connectors" }}>
              {t("connectors.add")}
            </Link>
          </Button>
        )
      }
    >
      {t(admin ? "access.noConnectors" : "access.noConnectorsViewer")}
    </EmptyState>
  );
}
