import type { AppAuthPolicy, AppLibrary, AppPrincipal, AppVisibility } from "../local-apps/types";

/**
 * What the server writes into a published app's outer page (docs/adr/doug-0191-published-apps.md) and the page reads:
 * nothing secret, and while `locked`, nothing of the app but the ways in.
 */
export const APP_SHELL_CONFIG_ID = "doug-app";

/** A signed-in person as their own page and the app see them: no id of their account in the workspace. */
export type AppShellPerson = Pick<AppPrincipal, "kind" | "name" | "email" | "role" | "team"> & { id: string };

export interface AppShellConfig {
  slug: string;
  mode: "subdomain" | "subpath";
  /** What comes before the app's own paths: "" or `/a/<slug>`. */
  base: string;
  publicUrl: string;
  locale: string;
  locked: boolean;
  principal: AppShellPerson | null;
  /** The ways in, whether or not one is needed. */
  signIn: { member: boolean; email: boolean; invite: boolean; required: boolean };
  /** Null while `locked`. */
  app: {
    appId: string;
    title: string;
    description: string | null;
    visibility: AppVisibility;
    authPolicy: AppAuthPolicy;
    allowAnonInbox: boolean;
    releaseN: number;
    libs: AppLibrary[];
  } | null;
  /** Where the team talks with the Doug about the app; null for anyone else. */
  workspaceUrl: string | null;
  words: AppShellWords;
}

export interface AppShellWords {
  visibility: Record<AppVisibility, string>;
  signIn: string;
  signOut: string;
  close: string;
  cancel: string;
  loading: string;
  failed: string;
  retry: string;
  gateTitle: string;
  gateTeam: string;
  gateGuests: string;
  member: string;
  or: string;
  email: string;
  emailExample: string;
  sendCode: string;
  code: string;
  codeSent: string;
  enter: string;
  anotherCode: string;
  anotherEmail: string;
  noEmail: string;
  inviteTitle: string;
  inviteText: string;
  inviteOpen: string;
  downloadTitle: string;
  download: string;
  askDoug: string;
  askText: string;
  askMessage: string;
  askOpen: string;
  askCopied: string;
  askCopyFailed: string;
  errors: Record<string, string>;
}
