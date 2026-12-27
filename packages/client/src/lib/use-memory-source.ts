import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useState } from "react";
import { useApi } from "../api/context";
import { ApiError } from "../api/http";
import { invalidate, keys } from "../api/keys";
import type { MemorySource } from "../api/types";
import { errorText } from "./errors";
import { excerpt } from "./origins";

export interface CitationProps {
  orgId: string;
  messageId: string;
  memoryId: string;
  word: string;
}

/** Mounted only while the reader has this source open. A different citation gets its own editor. */
export function useMemorySource({ orgId, messageId, memoryId, word }: CitationProps, t: TFunction) {
  const api = useApi();
  const qc = useQueryClient();
  const key = [...keys.proposals(orgId), "citation", messageId, memoryId];
  const query = useQuery({
    queryKey: key,
    queryFn: () => api.memory.source(orgId, messageId, memoryId),
    gcTime: 0,
    staleTime: 0,
    retry: false,
    meta: { quiet: true },
  });
  const [draft, setDraft] = useState<{ base: string; text: string } | null>(null);
  const send = useMutation({
    mutationFn: (input: { base: string; text: string }) => api.memory.suggest(orgId, messageId, memoryId, input),
    meta: { silent: true },
    onSuccess: (_, input) => {
      setDraft(null);
      qc.setQueryData<MemorySource>(key, (source) => source && { ...source, pending: input.text });
      invalidate(qc, keys.overview(orgId));
      void qc.invalidateQueries({ queryKey: keys.proposals(orgId) });
    },
    onError: (e) => {
      if (e instanceof ApiError && [403, 404, 409].includes(e.status)) void query.refetch();
    },
  });
  const source = query.isError ? null : query.data;
  if (!source) return { notice: t(query.isPending ? "origin.loadingMemory" : "origin.unavailable") };
  const scope = [
    source.agent ? t("origin.agentMemory", { name: source.agent }) : source.personal ? null : t("origin.teamMemory"),
    source.personal && t("origin.personal"),
    source.restricted && t("origin.restricted"),
    source.copies && t("origin.copies"),
  ]
    .filter(Boolean)
    .join(" · ");
  const editing = draft && draft.base === source.base && !source.pending ? draft : null;
  const text = editing?.text ?? "";
  return {
    scope,
    pending: source.pending,
    quote: excerpt(source.text, word) || source.text,
    status: !source.current ? t("origin.replaced") : source.pending ? t("origin.pending") : null,
    suggest:
      source.base && !source.pending && !editing
        ? () => {
            if (source.base) setDraft({ base: source.base, text: source.text });
            send.reset();
          }
        : null,
    editor: editing && {
      text,
      change: (value: string) => {
        if (send.isError) send.reset();
        setDraft({ ...editing, text: value });
      },
      cancel: () => setDraft(null),
      submit: () => send.mutate({ base: editing.base, text: text.trim() }),
      busy: send.isPending,
      disabled: send.isPending || !text.trim() || text.trim() === source.text.trim(),
      error: send.isError ? errorText(t, send.error) : null,
    },
  };
}
