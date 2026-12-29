import type { Agent, ApiClient, Member } from "@dougbot/client";
import { agentsByAnyHandle, formerById } from "@dougbot/client/lib/directory";
import { observeDirectory } from "@dougbot/client/lib/directory-store";
import type { QueryClient } from "@tanstack/react-query";
import { createContext } from "react";
import { displayCase } from "./logic";

export interface Directory {
  agents: Agent[];
  agentById: Map<string, Agent>;
  agentByHandle: ReadonlyMap<string, Agent>;
  /** The team's agent, or one no longer in it (archived or deleted): what it left still names it. */
  anyAgent: (id: string) => Agent | undefined;
  memberById: Map<string, Member>;
  /** People by lower-cased @handle. */
  memberByHandle: Map<string, Member>;
  loading: boolean;
  /** A person's or an agent's name ("" when unknown). */
  nameOf: (who: { type: string; id: string | null } | null | undefined) => string;
}

type DirectoryInputs = [
  orgId: string,
  agents: Agent[] | undefined,
  former: Parameters<typeof formerById>[0],
  members: Member[] | undefined,
  agentsLoading: boolean,
  membersLoading: boolean,
];

/** The last directory made per workspace, with what it was made from. */
const directories = new WeakMap<object, { inputs: DirectoryInputs; directory: Directory }>();

function buildDirectory([, agents, former, members, agentsLoading, membersLoading]: DirectoryInputs): Directory {
  // Every name in display case where it shows ("junin", "JUNIN" → "Junin"); what is stored stays as typed.
  const shown = (agents ?? []).map((a) => {
    const name = displayCase(a.name);
    return name === a.name ? a : { ...a, name };
  });
  const agentById = new Map(shown.map((a) => [a.id, a]));
  const gone = formerById(former);
  const anyAgent = (id: string) => agentById.get(id) ?? gone.get(id);
  const memberById = new Map((members ?? []).map((m) => [m.userId, m]));
  const memberByHandle = new Map((members ?? []).filter((m) => m.handle).map((m) => [m.handle.toLowerCase(), m]));
  return {
    agents: shown.filter((a) => a.listed !== false),
    agentById,
    agentByHandle: agentsByAnyHandle([...agentById.values()]),
    anyAgent,
    memberById,
    memberByHandle,
    loading: agentsLoading || membersLoading,
    nameOf: (who) => {
      if (!who?.id) return "";
      return who.type === "agent" ? (anyAgent(who.id)?.name ?? "") : (memberById.get(who.id)?.name ?? "");
    },
  };
}

/**
 * One `Directory` per workspace and data: every row and face of a long list asks for it, and each used to build its
 * own maps. The same lists (the query cache keeps their identity) give back the very same object.
 */
export function directoryOf(...inputs: DirectoryInputs): Directory {
  const source = inputs[1] ?? inputs[2] ?? inputs[3];
  if (!source) return buildDirectory(inputs);
  const kept = directories.get(source);
  if (kept?.inputs.every((value, i) => value === inputs[i])) return kept.directory;
  const directory = buildDirectory(inputs);
  directories.set(source, { inputs, directory });
  return directory;
}

export const mobileDirectory = (qc: QueryClient, api: ApiClient, orgId: string) =>
  observeDirectory(
    qc,
    api,
    orgId,
    (i) => directoryOf(orgId, i.agents, i.former, i.members, i.agentsPending, i.membersPending),
    "mobile",
  );

export const DirectoryContext = createContext<ReturnType<typeof mobileDirectory> | null>(null);
