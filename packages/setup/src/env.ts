/**
 * The setup's variables are `DOUGBOT_*`. agentes.chat, which DougBot comes from, named them `AGENTES_*`, and a script
 * or an installer written before the rename still sets those, so both are read, DougBot's winning when both are set
 * (docs/adr/doug-0210-dougbot-env-names.md). What the setup itself sets for another program is DougBot's alone.
 */

/** agentes.chat's prefix, read wherever a value may come from before the rename. */
export const LEGACY_ENV_PREFIX = "AGENTES_";

/** A variable under DougBot's name, else under the older one. Empty counts as unset. */
export function dougbotEnv(
  env: Readonly<Record<string, string | undefined>>,
  name: `DOUGBOT_${string}`,
): string | undefined {
  const own = env[name];
  if (own !== undefined && own !== "") return own;
  const legacy = env[`${LEGACY_ENV_PREFIX}${name.slice("DOUGBOT_".length)}`];
  return legacy === "" ? undefined : legacy;
}
