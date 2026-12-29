import { calendarTools } from "./google/calendar";
import { docsTools } from "./google/docs";
import { driveTools } from "./google/drive";
import { gmailTools } from "./google/gmail";
import { googleAccount, googleRevoke } from "./google/oauth";
import type { NativeService } from "./types";

/**
 * Unified native Google Workspace connector (ADR doug-0099): Gmail, Google Calendar, Google Drive and Google Docs by
 * excerpts (docs/adr/doug-0233-google-docs-edits.md) through one direct Google OAuth 2.0 connection with incremental
 * permission bundles.
 */
let cachedTools: NativeService["tools"] | undefined;

export const googleWorkspace: NativeService = {
  get tools() {
    cachedTools ??= {
      ...gmailTools,
      ...calendarTools,
      ...driveTools,
      ...docsTools,
    };
    return cachedTools;
  },
  account: googleAccount,
  revoke: googleRevoke,
};
