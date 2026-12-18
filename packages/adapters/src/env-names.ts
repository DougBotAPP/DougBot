/**
 * DougBot's environment variables are `DOUGBOT_*`. agentes.chat, which DougBot comes from, named them `AGENTES_*`, and
 * what was written before the rename still says so: a runner's systemd unit or launchd plist, the native server's
 * service, an installer's line, a CLI session started by a runner that has since updated itself
 * (docs/adr/doug-0210-dougbot-env-names.md). So DougBot writes only its own name and reads both, its own winning when
 * both are set. A handoff inside one process, or between two processes of the same bundle, uses its own name alone.
 */

/** DougBot's prefix. */
export const ENV_PREFIX = "DOUGBOT_";
/** agentes.chat's prefix, read wherever a value may come from before the rename. */
export const LEGACY_ENV_PREFIX = "AGENTES_";

/** One of DougBot's variables, by its own name. */
export type DougbotEnvName = `${typeof ENV_PREFIX}${string}`;

/** `DOUGBOT_RUNNER_HOME` → `AGENTES_RUNNER_HOME`. */
export const legacyEnvName = (name: DougbotEnvName): string => `${LEGACY_ENV_PREFIX}${name.slice(ENV_PREFIX.length)}`;

/** A variable's value under DougBot's name, else under the older one. Empty counts as unset. */
export function dougbotEnv(
  env: Readonly<Record<string, string | undefined>>,
  name: DougbotEnvName,
): string | undefined {
  const own = env[name];
  if (own !== undefined && own !== "") return own;
  const legacy = env[legacyEnvName(name)];
  return legacy === "" ? undefined : legacy;
}

/** Takes a variable out of `env` under both names: a child that must not inherit it won't find the older one either. */
export function deleteDougbotEnv(env: Record<string, string | undefined>, name: DougbotEnvName): void {
  delete env[name];
  delete env[legacyEnvName(name)];
}
