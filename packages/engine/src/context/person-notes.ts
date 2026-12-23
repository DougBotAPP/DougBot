import { and, type Executor, eq, inArray, schema } from "@dougbot/db";
import { isAppLocale, localeInfo } from "@dougbot/i18n/locale";
import { agentStyleLine, agentStyleOf, isAgentStyle } from "../agent-style";
import { type AuthorityRun, runAuthority } from "../authority";
import { caches, cachesEnabled } from "../cache";
import { wikiPersonOf } from "../requester";

const { users, organizationMembers } = schema;

/**
 * In one read, the language the person's app shows, for what the agent writes for the app rather than the chat (a
 * file's title, a form's labels; replies still follow the language the person writes in), and how they want agents to
 * talk to them (ADR 0147). Nobody wrote the trigger (another agent's message, a routine's brief): the style of the
 * person behind the run, or of the routine's creator.
 */
export async function personNotes(
  db: Executor,
  run: AuthorityRun,
  authorUserId: string | null,
  want: { language: boolean; style: boolean },
): Promise<string[]> {
  if (!authorUserId) {
    const line = want.style
      ? agentStyleLine(await agentStyleOf(db, run.orgId, wikiPersonOf(await runAuthority(db, run))))
      : null;
    return line ? [line] : [];
  }
  if (!want.language && !want.style) return [];
  const read = async () => {
    const [row] = await db
      .select({ locale: users.locale, style: organizationMembers.agentStyle })
      .from(users)
      .leftJoin(
        organizationMembers,
        and(eq(organizationMembers.orgId, run.orgId), eq(organizationMembers.userId, users.id)),
      )
      .where(eq(users.id, authorUserId));
    return { locale: row?.locale ?? null, style: isAgentStyle(row?.style) ? row.style : null };
  };
  // One SELECT when both are missing. Each field still has its own scope, TTL and invalidations.
  let pending: ReturnType<typeof read> | undefined;
  const row = () => (pending ??= read());
  const [locale, rawStyle] =
    "rollback" in db || !cachesEnabled()
      ? await read().then((r) => [r.locale, r.style] as const)
      : await Promise.all([
          want.language ? caches.userLocales.getOrLoad(authorUserId, async () => (await row()).locale) : null,
          want.style
            ? caches.orgResources.getOrLoad(`${run.orgId}:agentStyle:${authorUserId}`, async () => (await row()).style)
            : null,
        ]);
  const language =
    want.language && isAppLocale(locale)
      ? `Match the person's message language (including English); app language (${locale}, ${localeInfo(locale).english}) is fallback only.`
      : null;
  const style = want.style ? agentStyleLine(isAgentStyle(rawStyle) ? rawStyle : null) : null;
  return [language, style].filter((l): l is string => l !== null);
}

/** One batch of uncached authors per history. A profile change can retire one name while the rest are loading. */
export async function promptNames(db: Executor, ids: Set<string>) {
  const names = new Map<string, string>();
  const missing: string[] = [];
  const shared = cachesEnabled() && !("rollback" in db);
  for (const id of ids) {
    const name = shared ? caches.userNames.get(id) : undefined;
    if (name === undefined) missing.push(id);
    else if (name !== null) names.set(id, name);
  }
  if (!missing.length) return names;
  const read = async () => {
    const rows = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, missing));
    return new Map(rows.map((r) => [r.id, r.name]));
  };
  if (!shared) return read();
  let pending: ReturnType<typeof read> | undefined;
  const batch = () => (pending ??= read());
  await Promise.all(
    missing.map(async (id) => {
      const name = await caches.userNames.getOrLoad(
        id,
        async () => (await batch()).get(id) ?? null,
        (value) => value !== null,
      );
      if (name !== null) names.set(id, name);
    }),
  );
  return names;
}
