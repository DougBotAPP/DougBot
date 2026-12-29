import type { Actor, Agent, ApiClient, Member, Message } from "@dougbot/client";
import { useApi } from "@dougbot/client/boot";
import { agentsByAnyHandle, formerById } from "@dougbot/client/lib/directory";
import { type DirectoryInput, observeDirectory } from "@dougbot/client/lib/directory-store";
import { memberRoleColor } from "@dougbot/client/lib/member-groups";
import { shownName } from "@dougbot/client/lib/shown-name";
import { appAuthor } from "@dougbot/client/lib/via";
import { type AgentColor, agentGradient } from "@dougbot/ui/boot";
import { botDoAgente, corDoBot, DougBot } from "@dougbot/ui/brand/dougbot-time";
import { nameStart } from "@dougbot/ui/names";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { createContext, createElement, type ReactNode, useContext, useMemo, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { lookOf } from "@/lib/look";

export { type DirectoryInput, sameDirectoryInput } from "@dougbot/client/lib/directory-store";

/**
 * People and agents of the organization, by id and handle, for names and avatars. `agents` is what lists and pickers
 * offer (`listed`); the lookups also resolve an agent unlisted to me, whose messages and public card still show. Pure:
 * the same input gives a directory that answers the same, so the one built once per workspace stands for all.
 */
export function buildDirectory(input: DirectoryInput, t: TFunction) {
  const roleList = input.roles?.roles ?? [];
  const roleById = new Map(roleList.map((r) => [r.id, r]));
  /** A role's name, for whom an agent answers ("Suporte"). */
  const roleName = (id: string) => roleById.get(id)?.name;
  const agentList = input.agents ?? [];
  const agentById = new Map<string, Agent>(agentList.map((a) => [a.id, a]));
  const gone = formerById(input.former);
  /** The team's agent, or one no longer in it (archived or deleted): what it left still names it. */
  const anyAgent = (id: string) => agentById.get(id) ?? gone.get(id);
  const agentByHandle = agentsByAnyHandle(agentList);
  // The uploaded photo wins over the sign-in image (`image` is what every avatar reads).
  const memberList = input.members ?? [];
  const people = memberList.map((m) => (m.avatarUrl ? { ...m, image: m.avatarUrl } : m));
  const memberById = new Map<string, Member>(people.map((m) => [m.userId, m]));
  const memberByHandle = new Map<string, Member>(
    memberList.filter((m) => m.handle).map((m) => [m.handle.toLowerCase(), m]),
  );
  // Each snapshot owns only its known identities. Never cache arbitrary handles or IDs.
  const names = new Map<Agent, string>();
  const agentName = (a: Agent) => {
    let name = names.get(a);
    if (name === undefined) {
      name = shownName(a.name);
      names.set(a, name);
    }
    return name;
  };
  const authorAgentName = (id: string) => {
    const a = anyAgent(id);
    return a ? agentName(a) : shownName(t("channel.unknownAgent"));
  };
  /** An integration app's name (ADR 0251) is in its message's `meta.app`: pass `meta` where one may be an app's. */
  const authorName = (author: Message["author"], meta?: Record<string, unknown>) =>
    author.type === "app"
      ? (appAuthor(meta)?.name ?? t("integrations.unknownApp"))
      : author.type === "agent"
        ? authorAgentName(author.id ?? "")
        : (memberById.get(author.id ?? "")?.name ?? t("channel.unknownPerson"));
  // Agents sharing a first letter get two (Ada "A", Atlas "At").
  const initials = new Map<string, string>();
  const used = new Set<string>();
  for (const a of agentList) {
    const { initial: first, second } = nameStart(a.name);
    const value = used.has(first) ? first + second : first;
    used.add(first);
    initials.set(a.id, value);
  }
  const agentInitials = (agentId: string) => initials.get(agentId);
  /** `@ada` → "Ada", `@joao` → "João"; unknown handles stay as typed. */
  const mentionName = (handle: string) => {
    const key = handle.toLowerCase();
    const a = agentByHandle.get(key);
    return a ? agentName(a) : (memberByHandle.get(key)?.name ?? null);
  };
  /** The workspace member a handle names (with their photo); undefined for an agent or an unknown handle. */
  const mentionPerson = (handle: string) => {
    const key = handle.toLowerCase();
    if (agentByHandle.has(key)) return undefined;
    const member = memberByHandle.get(key);
    return member ? (memberById.get(member.userId) ?? member) : undefined;
  };
  const colors = new Map<Agent | undefined, readonly [string, AgentColor]>();
  const agentColors = (a: Agent | undefined) => {
    let pair = colors.get(a);
    if (!pair) {
      const cor = corDoBot(
        botDoAgente(
          a ? { name: a.name, handle: a.handle, role: a.role, builtin: a.builtin, look: lookOf(a) } : { name: "" },
        ),
      ) as AgentColor;
      pair = [DougBot.mix(cor, "#000000", 0.55), cor];
      colors.set(a, pair);
    }
    return pair;
  };
  const roles = new Map<Member, AgentColor | null>();
  const roleColor = (person: Member | undefined) => {
    if (!person) return undefined;
    let color = roles.get(person);
    if (color === undefined) {
      color = (memberRoleColor(person, roleList) as AgentColor | undefined) ?? null;
      roles.set(person, color);
    }
    return color ?? undefined;
  };
  const mentionTone = (handle: string) => {
    const agent = agentByHandle.get(handle.toLowerCase());
    return agent ? agentColors(agent)[1] : roleColor(mentionPerson(handle));
  };
  /** Who a handle names, for the face before their mention: an agent or a member; undefined for anyone else. */
  const mentionWho = (handle: string): (Actor & { id: string; name: string }) | undefined => {
    const agent = agentByHandle.get(handle.toLowerCase());
    if (agent) return { type: "agent", id: agent.id, name: agent.name };
    const person = mentionPerson(handle);
    return person ? { type: "person", id: person.userId, name: person.name } : undefined;
  };
  /** A name's color in the bubbles, on a light and a dark surface: an agent's own, a person's role's; none: the ink. */
  const nameColorOf = (author: Message["author"]) => {
    // An agent's name in its bot's color (IDENTIDADE.md §6 "Mensagem"); on a light surface a darker tone of it, to
    // read AA on white.
    if (author.type === "agent") return agentColors(anyAgent(author.id ?? ""));
    const color = roleColor(memberById.get(author.id ?? ""));
    if (!color) return undefined;
    const [top, deep] = agentGradient(color);
    return [deep, top] as const;
  };
  return {
    agents: agentList.filter((a) => a.listed !== false),
    members: people,
    agentById,
    anyAgent,
    agentByHandle,
    memberById,
    memberByHandle,
    authorName,
    mentionName,
    mentionPerson,
    mentionWho,
    mentionTone,
    agentInitials,
    nameColorOf,
    roleName,
    loading: input.agentsPending || input.membersPending,
  };
}

export type Directory = ReturnType<typeof buildDirectory>;

export const createDirectoryStore = (qc: QueryClient, api: ApiClient, orgId: string, t: TFunction) =>
  observeDirectory(qc, api, orgId, (input) => buildDirectory(input, t), "web");

export type DirectoryStore = ReturnType<typeof createDirectoryStore>;

interface DirectoryRegistry {
  get(orgId: string): DirectoryStore;
}

const DirectoryContext = createContext<DirectoryRegistry | null>(null);

/**
 * The directories of the workspaces on screen, one store each, for every `useDirectory` under it (`OrgProvider`
 * places it). A new language builds them again, since their fallback names are in it.
 */
export function DirectoryProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const api = useApi();
  const { t } = useTranslation();
  const registry = useMemo<DirectoryRegistry>(() => {
    const stores = new Map<string, DirectoryStore>();
    return {
      get(orgId) {
        let store = stores.get(orgId);
        if (!store) {
          store = createDirectoryStore(qc, api, orgId, t);
          stores.set(orgId, store);
        }
        return store;
      },
    };
  }, [qc, api, t]);
  return createElement(DirectoryContext.Provider, { value: registry }, children);
}

/**
 * The workspace's directory (see `buildDirectory`): read from the store its `DirectoryProvider` keeps, so each of the
 * hundreds of readers on a screen costs a context read, never a rebuild or four query observers of its own.
 */
export function useDirectory(orgId: string): Directory {
  const registry = useContext(DirectoryContext);
  if (!registry) throw new Error("useDirectory must be used inside an organization route");
  const store = registry.get(orgId);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
