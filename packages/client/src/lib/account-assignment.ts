import { matchesWords } from "@dougbot/ui/search";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useAiCockpit, useBatchAiCockpit } from "../api/feature-queries";
import { keys } from "../api/keys";
import type { AiAccounts, AiComputer } from "../api/types";
import { accountAgents, canAssignAccount, MAX_ASSIGNMENTS } from "./ai-cockpit";

export function useAccountDestination(computers: AiComputer[] | undefined, enabled: boolean, machineId?: string) {
  const [picked, setPicked] = useState<string | null | undefined>(machineId);
  const sole = enabled && computers?.length === 1 ? computers[0]?.machineId : undefined;
  useEffect(() => {
    if (enabled && picked === undefined && computers?.length) setPicked(sole ?? null);
  }, [enabled, picked, computers?.length, sole]);
  const target = picked === undefined ? sole : picked;
  const selected = computers?.find((computer) => computer.machineId === target);
  const needsChoice = Boolean(enabled && computers?.length && !selected);
  return {
    computers,
    selected,
    setPicked,
    scoped: enabled && computers ? (selected ? [selected] : []) : computers,
    missing: Boolean(target && computers && !selected),
    needsChoice,
    canChoose: Boolean(enabled && !machineId && computers?.length && (computers.length > 1 || needsChoice)),
  };
}

export function useAccountAssignment(
  orgId: string,
  login: AiAccounts["accounts"][number],
  onSaved: (count: number) => void,
) {
  const query = useAiCockpit(orgId);
  const client = useQueryClient();
  const save = useBatchAiCockpit(orgId);
  const [picked, setPicked] = useState<string[]>([]);
  const [saved, setSaved] = useState<string[]>([]);
  const [failed, setFailed] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [review, setReview] = useState(false);
  const account = query.data?.accounts.find(
    (item) => item.id === login.id && item.machineId === login.machineId && item.kind === login.kind,
  );
  const agents = account
    ? accountAgents(account, query.data?.agents ?? []).filter((agent) => !saved.includes(agent.agentId))
    : [];
  const limit = account?.shared ? MAX_ASSIGNMENTS : 1;
  const selected = agents.filter((agent) => picked.includes(agent.agentId)).slice(0, limit);
  const ids = selected.map((agent) => agent.agentId);
  const unavailable = Boolean(query.error || !account || !canAssignAccount(account));
  const loading = query.isPending || (!account && query.isFetching);
  const canPick = !loading && !unavailable && agents.length > 0;
  const many = limit > 1;
  const searchable = agents.length > 6 || Boolean(search);
  const reviewing = review && ids.length > 0;
  const filtering = Boolean(search.trim());
  const visible = reviewing
    ? selected
    : agents.filter((agent) => matchesWords(`${agent.name} @${agent.handle} ${agent.role}`, search));
  const additions = visible.filter((agent) => !ids.includes(agent.agentId)).map((agent) => agent.agentId);
  const clear = reviewing || (!filtering && ids.length === agents.length);
  const canAddGroup = visible.length > 1 && additions.length > 0 && ids.length + additions.length <= limit;
  const select = (next: string[]) => {
    if (save.isPending) return;
    if (!next.length) setReview(false);
    setPicked(next.slice(0, limit));
    setFailed([]);
    save.reset();
  };
  const submit = () => {
    if (!account || unavailable || save.isPending || !ids.length) return;
    save.mutate(
      { agentIds: ids, patch: { chat: { brain: account.kind, account: account.id } } },
      {
        onSuccess: ({ updatedIds }) => {
          void client.invalidateQueries({ queryKey: keys.planUsage(orgId) });
          const remaining = selected.filter((agent) => !updatedIds.includes(agent.agentId));
          if (!remaining.length) {
            onSaved(saved.length + updatedIds.length);
            return;
          }
          setSaved([...saved, ...updatedIds]);
          setPicked(remaining.map((agent) => agent.agentId));
          setSearch("");
          setReview(true);
          setFailed(remaining.map((agent) => agent.name));
        },
      },
    );
  };
  return {
    account: account ?? login,
    canPick,
    many,
    search,
    setSearch,
    searchable,
    visible,
    reviewing,
    canReview: reviewing || (searchable && ids.length > 0),
    toggleReview: () => setReview(!reviewing),
    showAll: many && (clear || canAddGroup),
    filteredCount: filtering && !clear ? additions.length : 0,
    clear,
    toggleAll: () => select(clear ? [] : [...ids, ...additions]),
    toggle: (id: string) => select(ids.includes(id) ? ids.filter((item) => item !== id) : many ? [...ids, id] : [id]),
    narrowsAudience: selected.some((agent) => !agent.onlyOwner && (agent.brain === "model" || agent.rightHand)),
    ids,
    limit,
    submit,
    loading,
    unavailable,
    retry: () => void query.refetch(),
    saving: save.isPending,
    error: save.error,
    saved: saved.length,
    failed,
  };
}
