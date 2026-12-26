import { useSyncExternalStore } from "react";
import { placeAccounts, signedInServers } from "@/lib/server";
import { readValueSync, STORED, writeValueSync } from "@/lib/storage";
import {
  DEFAULT_TALK,
  type TalkAgent,
  type TalkSettings,
  talkAgentsFrom,
  talkConfig,
  talkSettingsFrom,
  withWorkspaceAgents,
} from "./logic";
import { talkEntry } from "./native";

/**
 * Atalhos on this phone (docs/adr/doug-0126-talk-from-the-button.md): the choices, and the agents of each workspace
 * opened here, which the system's pickers offer. Whatever changes is told to the native side at once.
 */
let settings: TalkSettings | null = null;
let agents: TalkAgent[] | null = null;
/** Who answers with no agent chosen: the right hand of the workspace that is open. */
let fallback: TalkAgent | null = null;
const listeners = new Set<() => void>();

export const talkSettings = (): TalkSettings => {
  settings ??= talkSettingsFrom(readValueSync(STORED.talk));
  return settings;
};
export const talkAgents = (): TalkAgent[] => {
  agents ??= talkAgentsFrom(readValueSync(STORED.talkAgents), signedInServers());
  return agents;
};

function changed() {
  talkEntry.configure(talkConfig(talkSettings(), fallback, talkAgents()));
  for (const fn of listeners) fn();
}

export function setTalkSettings(patch: Partial<TalkSettings>): void {
  settings = { ...talkSettings(), ...patch };
  writeValueSync(STORED.talk, JSON.stringify(settings));
  changed();
}

function sameTalkAgent(a: TalkAgent | null, b: TalkAgent | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.place === b.place && a.orgId === b.orgId && a.id === b.id && a.name === b.name && a.workspace === b.workspace
  );
}

function sameTalkAgents(a: readonly TalkAgent[], b: readonly TalkAgent[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!sameTalkAgent(a[i] ?? null, b[i] ?? null)) return false;
  }
  return true;
}

/** A workspace's agents as they are now, and who answers there when none is chosen. */
export function rememberTalkAgents(
  here: { place: string; orgId: string },
  list: TalkAgent[],
  lead: TalkAgent | null,
): void {
  const current = talkAgents();
  const places = new Set(signedInServers());
  const known = current.filter((a) => places.has(a.place));
  const next = withWorkspaceAgents(known, here, list);
  if (sameTalkAgents(next, current) && sameTalkAgent(lead, fallback)) return;
  agents = next;
  fallback = lead;
  writeValueSync(STORED.talkAgents, JSON.stringify(next));
  changed();
}

/** Nobody is signed in on this phone any more: the buttons forget every name. */
export function forgetTalk(): void {
  if (signedInServers().length > 0 || Object.keys(placeAccounts()).length > 0) return;
  settings = DEFAULT_TALK;
  agents = [];
  fallback = null;
  talkEntry.configure(null);
  for (const fn of listeners) fn();
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

export const useTalkSettings = () => useSyncExternalStore(subscribe, talkSettings, talkSettings);
export const useTalkAgents = () => useSyncExternalStore(subscribe, talkAgents, talkAgents);
