import { and, type Executor, eq, inArray, schema } from "@dougbot/db";
import { isAppLocale, localeInfo } from "@dougbot/i18n/locale";
import { type AgentStyle, agentStyleLine, agentStyleOf, isAgentStyle } from "../agent-style";
import { type AuthorityRun, type RunAuthority, runAuthority } from "../authority";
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
  authority?: RunAuthority | null,
): Promise<string[]> {
  if (!want.language && !want.style) return [];
  if (!authorUserId) {
    if (!want.style) return [];
    const personId = wikiPersonOf(authority ?? (await runAuthority(db, run)));
    if (!personId) return [];
    const line = agentStyleLine(await agentStyleOf(db, run.orgId, personId));
    return line ? [line] : [];
  }
  const readBoth = async () => {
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
  const readLocale = async () => {
    const [row] = await db.select({ locale: users.locale }).from(users).where(eq(users.id, authorUserId));
    return row?.locale ?? null;
  };
  const readStyle = async (): Promise<AgentStyle | null> => {
    const [row] = await db
      .select({ style: organizationMembers.agentStyle })
      .from(organizationMembers)
      .where(and(eq(organizationMembers.orgId, run.orgId), eq(organizationMembers.userId, authorUserId)));
    return isAgentStyle(row?.style) ? row.style : null;
  };

  let locale: string | null = null;
  let rawStyle: unknown = null;
  if ("rollback" in db || !cachesEnabled()) {
    if (want.language && want.style) {
      const r = await readBoth();
      locale = r.locale;
      rawStyle = r.style;
    } else if (want.language) {
      locale = await readLocale();
    } else {
      rawStyle = await readStyle();
    }
  } else {
    const styleKey = `${run.orgId}:agentStyle:${authorUserId}`;
    const cachedLocale = want.language ? caches.userLocales.get(authorUserId) : null;
    const cachedStyle = want.style ? caches.orgResources.get(styleKey) : null;
    const missLocale = want.language && cachedLocale === undefined;
    const missStyle = want.style && cachedStyle === undefined;
    if (!missLocale && !missStyle) {
      locale = cachedLocale ?? null;
      rawStyle = cachedStyle ?? null;
    } else if (missLocale && missStyle) {
      // One SELECT when both are missing. Each field still has its own scope, TTL and invalidations.
      let pending: ReturnType<typeof readBoth> | undefined;
      const row = () => (pending ??= readBoth());
      [locale, rawStyle] = await Promise.all([
        caches.userLocales.getOrLoad(authorUserId, async () => (await row()).locale),
        caches.orgResources.getOrLoad(styleKey, async () => (await row()).style),
      ]);
    } else if (missLocale) {
      locale = await caches.userLocales.getOrLoad(authorUserId, readLocale);
      rawStyle = cachedStyle ?? null;
    } else {
      locale = cachedLocale ?? null;
      rawStyle = await caches.orgResources.getOrLoad(styleKey, readStyle);
    }
  }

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
