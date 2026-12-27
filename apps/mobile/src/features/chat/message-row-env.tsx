import {
  type Agent,
  applyReactions,
  keys,
  type OrgSummary,
  type ReactionCount,
  type RunConsultation,
  useAgentReaction,
  useApi,
  useRoles,
} from "@dougbot/client";
import { agentsByAnyHandle } from "@dougbot/client/lib/directory";
import { setMyReaction } from "@dougbot/client/lib/reactions";
import { useQueryClient } from "@tanstack/react-query";
import type { i18n as I18nInstance, TFunction } from "i18next";
import {
  createContext,
  memo,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { useTheme } from "@/ui";
import type { AppColors, Scheme } from "@/ui/palette";
import { useSimpleMode } from "@/ui/simple-mode";
import { type Directory, useNamesComputers, type useWhen } from "../shared/hooks";
import {
  buildConsultationsEnv,
  type ConsultationsEnv,
  createReactionStore,
  knownReactionsFromCache,
  NOOP_UNSUB,
  type ReactionSubscriptionStore,
} from "./message-row-env-logic";

type RolesList = NonNullable<ReturnType<typeof useRoles>["data"]>["roles"];

/** Subscribes to cached reactions for one message without allocating a TanStack `QueryObserver` or ghost `Query`. */
export function useCachedReactions(
  store: ReactionSubscriptionStore,
  messageId: string | null | undefined,
): ReactionCount[] | undefined {
  const id = messageId || "";
  const subscribe = useCallback(
    (listener: () => void) => (id ? store.subscribe(id, listener) : NOOP_UNSUB),
    [store, id],
  );
  const read = useCallback(() => (id ? store.read(id) : undefined), [store, id]);
  return useSyncExternalStore(subscribe, read, read);
}

/**
 * Shared workspace & conversation environment hoisted once by `ChatScreen` / `ConsultationScreen` and read by every
 * mounted `MessageRow` without allocating per-row TanStack Query / Mutation observers.
 */
export interface MessageRowEnv {
  orgId: string;
  org: OrgSummary | null;
  dir: Directory;
  agentByAnyHandle: ReadonlyMap<string, Agent>;
  myHandle: string | null;
  namesComputers: boolean;
  roles: RolesList | undefined;
  consultations: ConsultationsEnv;
  when: ReturnType<typeof useWhen>;
  colors: AppColors;
  scheme: Scheme;
  simple: boolean;
  reduced: boolean;
  t: TFunction;
  i18n: I18nInstance;
  language: string;
  reactions: ReactionSubscriptionStore;
  toggleReaction: (messageId: string, reaction: string, on: boolean) => void;
}

const MessageRowEnvContext = createContext<MessageRowEnv | null>(null);

/** Reads the hoisted conversation environment inside `ChatScreen` / `ConsultationScreen`, or `null` when standalone. */
export function useMessageRowEnv(): MessageRowEnv | null {
  return useContext(MessageRowEnvContext);
}

interface EnvInputs {
  orgId: string;
  org: OrgSummary | null;
  dir: Directory;
  myHandle: string | null;
  namesComputers: boolean;
  roles: RolesList | undefined;
  channelId: string;
  consultations: readonly RunConsultation[] | undefined;
  when: ReturnType<typeof useWhen>;
  meId: string | null;
}

/** Builds a memoized `MessageRowEnv` object (shared by `MessageRowEnvProvider` and standalone fallback). */
export function useBuiltMessageRowEnv({
  orgId,
  org,
  dir,
  myHandle,
  namesComputers,
  roles,
  channelId,
  consultations,
  when,
  meId,
}: EnvInputs): MessageRowEnv {
  const { t, i18n } = useTranslation();
  const language = i18n.language;
  const { colors, scheme, reducedMotion: reduced } = useTheme();
  const simple = useSimpleMode();
  const api = useApi();
  const onAgentReaction = useAgentReaction();
  const qc = useQueryClient();

  const agentByAnyHandle = useMemo(() => agentsByAnyHandle([...dir.agentById.values()]), [dir.agentById]);
  const consultationsEnv = useMemo(() => buildConsultationsEnv(channelId, consultations), [channelId, consultations]);
  const reactions = useMemo(() => createReactionStore(qc, orgId), [qc, orgId]);

  const inFlightRef = useRef(new Map<string, number>());
  const toggleReaction = useCallback(
    (messageId: string, reaction: string, on: boolean) => {
      const queryKey = keys.reactions(orgId, messageId);
      const seq = (inFlightRef.current.get(messageId) ?? 0) + 1;
      inFlightRef.current.set(messageId, seq);
      let before: ReactionCount[] | undefined;
      if (meId) {
        void qc.cancelQueries({ queryKey });
        before = knownReactionsFromCache(qc, orgId, messageId);
        applyReactions(qc, orgId, messageId, setMyReaction(before, reaction, meId, on), onAgentReaction);
      }
      const req = on ? api.chat.react(orgId, messageId, reaction) : api.chat.unreact(orgId, messageId, reaction);
      void req.then(
        (next) => {
          if (inFlightRef.current.get(messageId) === seq) {
            inFlightRef.current.delete(messageId);
            applyReactions(qc, orgId, messageId, next, onAgentReaction);
          }
        },
        () => {
          if (inFlightRef.current.get(messageId) === seq) {
            inFlightRef.current.delete(messageId);
            if (before) qc.setQueryData(queryKey, before);
          }
        },
      );
    },
    [api, qc, orgId, meId, onAgentReaction],
  );

  return useMemo<MessageRowEnv>(
    () => ({
      orgId,
      org,
      dir,
      agentByAnyHandle,
      myHandle,
      namesComputers,
      roles,
      consultations: consultationsEnv,
      when,
      colors,
      scheme,
      simple,
      reduced,
      t,
      i18n,
      language,
      reactions,
      toggleReaction,
    }),
    [
      orgId,
      org,
      dir,
      agentByAnyHandle,
      myHandle,
      namesComputers,
      roles,
      consultationsEnv,
      when,
      colors,
      scheme,
      simple,
      reduced,
      t,
      i18n,
      language,
      reactions,
      toggleReaction,
    ],
  );
}

/**
 * Isolates workspace-level row subscriptions (`useNamesComputers`, `useRoles`, theme, simple mode, reduced motion,
 * shared reaction cache + toggle) once at the conversation boundary so every mounted `MessageRow` subscribes to zero
 * TanStack Query / Mutation observers.
 */
export const MessageRowEnvProvider = memo(function MessageRowEnvProvider({
  orgId,
  org,
  dir,
  myHandle = null,
  channelId,
  consultations,
  when,
  meId,
  children,
}: {
  orgId: string;
  org: OrgSummary | null;
  dir: Directory;
  myHandle?: string | null;
  channelId: string;
  consultations: readonly RunConsultation[] | undefined;
  when: ReturnType<typeof useWhen>;
  meId: string | null;
  children: ReactNode;
}) {
  const namesComputers = useNamesComputers();
  const roles = useRoles(orgId).data?.roles;
  const env = useBuiltMessageRowEnv({
    orgId,
    org,
    dir,
    myHandle,
    namesComputers,
    roles,
    channelId,
    consultations,
    when,
    meId,
  });
  return <MessageRowEnvContext.Provider value={env}>{children}</MessageRowEnvContext.Provider>;
});
