import { createHash } from "node:crypto";

/** These actions edit one spreadsheet named by spreadsheet_id. Copy, creation and Drive operations have other scope. */
const SHEET_EDITS = new Set([
  "GOOGLESHEETS_ADD_SHEET",
  "GOOGLESHEETS_AUTO_RESIZE_DIMENSIONS",
  "GOOGLESHEETS_CLEAR_VALUES",
  "GOOGLESHEETS_CREATE_CHART",
  "GOOGLESHEETS_DELETE_DIMENSION",
  "GOOGLESHEETS_DELETE_SHEET",
  "GOOGLESHEETS_FIND_REPLACE",
  "GOOGLESHEETS_FORMAT_CELL",
  "GOOGLESHEETS_INSERT_DIMENSION",
  "GOOGLESHEETS_SET_DATA_VALIDATION_RULE",
  "GOOGLESHEETS_SORT_RANGE",
  "GOOGLESHEETS_SPREADSHEETS_VALUES_APPEND",
  "GOOGLESHEETS_UPDATE_SHEET_PROPERTIES",
  "GOOGLESHEETS_UPDATE_VALUES_BATCH",
  "GOOGLESHEETS_UPSERT_ROWS",
  "GOOGLESHEETS_VALUES_UPDATE",
]);

export function spreadsheetEditFileId(action: string, input: Record<string, unknown>): string | null {
  const id = input.spreadsheet_id;
  return SHEET_EDITS.has(action) && typeof id === "string" && /^[A-Za-z0-9_-]{10,200}$/.test(id) ? id : null;
}

export const SHEET_RULE_PREFIX = "spreadsheets:";

export function sheetRuleKind(connectionId: string, accountId: string) {
  const account = createHash("sha256").update(accountId).digest("hex");
  return `${SHEET_RULE_PREFIX}${connectionId}:${account}` as const;
}
