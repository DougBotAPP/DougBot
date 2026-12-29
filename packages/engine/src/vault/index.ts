/**
 * The Vault (ADR 0144). The tools (`tools.ts`) import from here, so this file never exports them: the engine's
 * index does.
 */
export { type VaultRunPerson, type VaultViewer, vaultPersonOfRun } from "./access";
export {
  checkVaultLogin,
  deleteVaultItemByAgent,
  listUnreachedConnections,
  listUsableVault,
  listVaultPlaces,
  releaseVaultKeys,
  releaseVaultLogin,
  restoreMadePassword,
  runHasVaultContact,
  saveMadePassword,
  saveVaultItemByAgent,
  undoneText,
  VAULT_MAX_KEYS,
  type VaultBrowserProfile,
  type VaultMadeTarget,
  vaultContactForRun,
} from "./agents";
export { connectVaultSource, deleteVaultConnection, syncVaultConnection, updateVaultConnection } from "./connections";
export { asksForContactDetails, holdForVaultContact, VAULT_CONTACT_HINT } from "./contact-ask";
export { contactForPlan, maySeeVault, type PlanContact } from "./contact-fill";
export {
  type ContactEntry,
  type ContactKey,
  type ContactOutcome,
  type ContactPlan,
  contactOutcome,
  contactRewrites,
  contactValue,
  FORM_FIELD_WORDS,
  FORM_FIELDS,
  type FormField,
  type FormInput,
  fillOrder,
  formFieldOf,
  formInputs,
  MAX_FIELDS_PER_DETAIL,
  nationalPhone,
  optionFor,
  planContactForm,
  sensitiveLabel,
  startsLookup,
  stillHolds,
  withTraits,
} from "./contact-match";
export { importVaultCsv } from "./csv";
export {
  createVaultItem,
  deleteVaultItem,
  getVaultItem,
  listVault,
  moveVaultItem,
  updateVaultItem,
} from "./items";
export { importVaultKeys } from "./keys";
export {
  VaultRefusal,
  type VaultRefusalCode,
  vaultItemName,
  vaultPlaceName,
  vaultRefusalOutput,
} from "./refusals";
export {
  savedVaultItemForRequest,
  saveSecretRequestToVault,
  validateSecretRequestVaultSave,
} from "./requests";
export {
  holdForVaultSecret,
  type SecretAskInput,
  type UsableVaultKeySummary,
  type UsableVaultLoginSummary,
  type UsableVaultSecrets,
  usableVaultSecretsOf,
  type VaultSecretHold,
} from "./secret-guard";
export {
  CONTACT_FIELDS,
  type SecretToVaultInput,
  VAULT_ITEM_KINDS,
  VAULT_LIMITS,
  VAULT_MAX_ITEMS,
  VAULT_USE_ACTIONS,
  type VaultAccess,
  type VaultAgentChange,
  type VaultAgentResult,
  type VaultConnectField,
  type VaultConnectInput,
  type VaultConnection,
  type VaultConnectionPatch,
  type VaultConnectionStatus,
  type VaultContactFields,
  type VaultCsvFormat,
  type VaultDeps,
  type VaultImportResult,
  type VaultImportSkip,
  type VaultItem,
  type VaultItemDetail,
  type VaultItemForAgent,
  type VaultItemInput,
  type VaultItemKind,
  type VaultItemPatch,
  type VaultKeysImportInput,
  type VaultKeysImportResult,
  type VaultMatch,
  type VaultOriginRule,
  type VaultOverview,
  type VaultPlace,
  type VaultReleasedLogin,
  type VaultRun,
  type VaultScope,
  type VaultSourceInfo,
  type VaultUnreached,
  type VaultUse,
  type VaultUseAction,
  vaultNow,
} from "./service";
export { enqueueVaultSyncs, runVaultSync, VAULT_SYNC_EVERY_MS, VAULT_SYNC_JOB } from "./sync";
export { recordVaultUse } from "./uses";
