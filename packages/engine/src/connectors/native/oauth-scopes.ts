import type { ConnectorConnection } from "../connections";
import { NATIVE_SERVICES } from "./services";

/**
 * Whether a sign-in covers a tool of our own: at least one of the tool's `requiredOAuthScopes` was consented to.
 * Everything that says what a connection can do reads this one rule: the tools offered to an agent, the calls it
 * makes, an app's calls and the access tree. A sign-in whose scopes we don't know (null) covers them all.
 */
const SCOPE_CACHE_MAX = 64;
const scopeCache = new Map<string, ReadonlySet<string>>();

function grantedScopes(raw: string): ReadonlySet<string> {
  const cached = scopeCache.get(raw);
  if (cached) return cached;
  const parsed = new Set(raw.split(/[\s,]+/).filter(Boolean));
  if (scopeCache.size >= SCOPE_CACHE_MAX) scopeCache.clear();
  scopeCache.set(raw, parsed);
  return parsed;
}

export function oauthCovers(
  connection: Pick<ConnectorConnection, "oauthScopes">,
  required: readonly string[] | undefined,
): boolean {
  if (!required || required.length === 0 || connection.oauthScopes === null) return true;
  const granted = grantedScopes(connection.oauthScopes);
  for (let i = 0; i < required.length; i++) {
    if (granted.has(required[i] as string)) return true;
  }
  return false;
}

/** `oauthCovers` for a catalog connector's tool by its name there; a tool that isn't ours asks for nothing here. */
export const signInCoversTool = (connection: Pick<ConnectorConnection, "connector" | "oauthScopes">, tool: string) =>
  oauthCovers(connection, NATIVE_SERVICES[connection.connector]?.tools[tool]?.requiredOAuthScopes);
