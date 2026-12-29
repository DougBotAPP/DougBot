/**
 * The Vault (ADR 0144): logins, keys and contacts a workspace keeps for its agents. This file holds what the rest of
 * the engine and the API see: the dependencies, the shapes people and agents get, and the inputs they send. The
 * shapes match `packages/client/src/vault/types.ts`, so a route hands them over as they are.
 *
 * A value (a password, a key) never appears in any of these shapes, nor in any answer to a person once it is saved
 * (§2): agents get one only through `releaseVaultLogin`/`releaseVaultKeys`, on their way into a box sealed for their
 * own computer.
 */
import type { KeyWrapper, PubSub, VaultOriginRule, VaultSources } from "@dougbot/adapters";
import type { Database } from "@dougbot/db";
import type {
  VaultConnection as AppConnection,
  VaultOverview as AppOverview,
  VaultContactFields,
  VaultImportResult,
  VaultItemKind,
  VaultMatch,
  VaultScope,
} from "@dougbot/tokens/vault";

export type { VaultOriginRule } from "@dougbot/adapters";
export {
  type SecretToVaultInput,
  VAULT_USE_ACTIONS,
  type VaultAccess,
  type VaultConnectField,
  type VaultConnectInput,
  type VaultConnectionPatch,
  type VaultConnectionStatus,
  type VaultContactFields,
  type VaultImportResult,
  type VaultItem,
  type VaultItemDetail,
  type VaultItemInput,
  type VaultItemKind,
  type VaultItemPatch,
  type VaultKeysImportInput,
  type VaultKeysImportResult,
  type VaultMatch,
  type VaultScope,
  type VaultSourceInfo,
  type VaultUse,
  type VaultUseAction,
} from "@dougbot/tokens/vault";

export interface VaultDeps {
  db: Database;
  /** Seals new values. */
  keyWrapper: KeyWrapper;
  /** Opens values sealed with any of these (the current one first, then older ones). */
  keyWrappers: KeyWrapper[];
  /** External sources by kind (adapters); the built-in source is this module. */
  sources: VaultSources;
  pubsub?: PubSub;
  now?: () => Date;
}

/** The run an agent uses the Vault in: who is behind it decides what it may use. */
export interface VaultRun {
  orgId: string;
  agentId: string;
  runId: string;
}

export const VAULT_ITEM_KINDS: readonly VaultItemKind[] = ["login", "key", "contact"];

export const CONTACT_FIELDS = [
  "fullName",
  "company",
  "document",
  "email",
  "phone",
  "address",
  "address2",
  "city",
  "region",
  "postalCode",
  "country",
] as const satisfies readonly (keyof VaultContactFields)[];

// Older installations can omit this flag on the wire. This server always states whether a source is read-only.
export interface VaultConnection extends AppConnection {
  readOnly: boolean;
}

export interface VaultOverview extends AppOverview {
  connections: VaultConnection[];
}

export type VaultImportSkip = VaultImportResult["skipped"][number]["reason"];
export type VaultCsvFormat = VaultImportResult["format"];

/**
 * Where an item is kept, as an agent reads it: this workspace's own Vault, or a connected password manager by its
 * brand name and what the connection reads (a vault's or a folder's name).
 */
export interface VaultPlace {
  /** `the Vault`, or the password manager's brand name (`1Password`). */
  name: string;
  connectionId: string | null;
  label: string | null;
  /**
   * Whether an agent's new login can be kept there: `read_only` when the connection's credential may only read, `no`
   * when the source never takes one.
   */
  writes: "yes" | "read_only" | "no";
}

/** A connected password manager an agent is told of without using it: where it is, whose, and whether it holds items. */
export interface VaultUnreached {
  place: VaultPlace;
  scope: VaultScope;
  hasItems: boolean;
}

/** An item as an agent sees it: never a value. `contact` only for contacts (their fields are meant for agents). */
export interface VaultItemForAgent {
  id: string;
  kind: VaultItemKind;
  scope: VaultScope;
  title: string;
  description: string;
  website: string | null;
  match: VaultMatch;
  username: string | null;
  keyName: string | null;
  contact: VaultContactFields | null;
  place: VaultPlace;
  /** Values a made password replaced, kept for `undo`. */
  earlier?: number;
}

/**
 * What an agent may change (`vault_save`): without `itemId`, a new contact (personal to the person behind the run);
 * with one, an item it may use: a contact's title and fields, a login's username, any item's description (a team
 * item only when the person behind the run manages credentials). Built-in items only.
 */
export interface VaultAgentChange {
  itemId?: string;
  title?: string;
  description?: string;
  /** Logins only. */
  username?: string;
  /** Contacts only: the fields to set (an empty string clears one, an absent one stays). */
  contact?: VaultContactFields;
}

export interface VaultAgentResult {
  outcome: "created" | "updated" | "deleted";
  item: VaultItemForAgent;
  /** Why it is kept where it is (`item.place`), when a rule chose the place: an English clause for the agent. */
  why?: string;
}

/** What `releaseVaultLogin` gives the tool that seals it for the computer. */
export interface VaultReleasedLogin {
  item: VaultItemForAgent;
  password: string;
  rule: VaultOriginRule;
}

/** Most items one workspace keeps: what every check loads and filters in code. */
export const VAULT_MAX_ITEMS = 5000;
/** Field limits (the API checks the same). */
export const VAULT_LIMITS = {
  title: 120,
  description: 300,
  website: 2048,
  username: 200,
  contactField: 300,
  roles: 100,
  people: 500,
  agents: 200,
  csvBytes: 2 * 1024 * 1024,
  csvRows: 5000,
  importKeys: 200,
} as const;

export const vaultNow = (deps: Pick<VaultDeps, "now">) => deps.now?.() ?? new Date();
