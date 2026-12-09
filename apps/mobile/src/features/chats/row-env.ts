import type { AiLimit, Channel, OrgSummary, usePrefetchMessages } from "@dougbot/client";
import type { TFunction } from "i18next";
import { createContext, useContext } from "react";
import type { TextStyle } from "react-native";
import type { AppColors, Scheme } from "@/ui/palette";
import type { Directory, useWhen } from "../shared/hooks";
import type { PresenceOf } from "../status/hooks";

/**
 * Shared workspace environment hoisted once by a conversation list (e.g. `ChatsScreen`) and read by recycled rows
 * and their faces without mounting per-row TanStack Query observers or rebuilding lookup maps during scroll.
 */
export interface ChatsRowEnv {
  org: OrgSummary | null;
  dir: Directory;
  presenceOf: PresenceOf;
  when: ReturnType<typeof useWhen>;
  channelById: ReadonlyMap<string, Channel>;
  now: number;
  aiLimits: readonly AiLimit[];
  prefetch: ReturnType<typeof usePrefetchMessages>;
  t: TFunction;
  language: string;
  colors: AppColors;
  scheme: Scheme;
  preview: TextStyle;
  fontScale: number;
  appScale: number;
  reduced: boolean;
}

export const ChatsRowEnvContext = createContext<ChatsRowEnv | null>(null);

/** Reads the hoisted list environment when inside `ChatsScreen`, or `null` in standalone screens (Search, etc.). */
export function useChatsRowEnv(): ChatsRowEnv | null {
  return useContext(ChatsRowEnvContext);
}
