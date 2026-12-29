import { bareJid, isGroupJid } from "@dougbot/adapters";
import { and, type Database, eq, inArray, isNotNull, or, rowsOf, schema, sql, textArray } from "@dougbot/db";
import { accountInUse } from "../standing";

type Address = { jid: string; lid?: string | null };
type Member = { userId: string; name: string };

const keys = (p: Address) => (p.lid ? [bareJid(p.jid), bareJid(p.lid)] : [bareJid(p.jid)]);

/** Identity comes only from a linked DM. Keep ambiguous and inactive links distinct from an absent link. */
export async function groupMembers(db: Database, orgId: string, senders: readonly Address[], accountId?: string) {
  const addresses = [...new Set(senders.flatMap(keys).filter((a) => a && !isGroupJid(a)))];
  const { whatsappChats: c, organizationMembers: m, users: u } = schema;
  const links = new Map<string, Member | null>();
  if (addresses.length) {
    const rows = await db
      .select({ jid: c.jid, lid: c.lid, userId: c.memberUserId, name: u.name })
      .from(c)
      .leftJoin(m, and(eq(m.orgId, orgId), eq(m.userId, c.memberUserId)))
      .leftJoin(u, and(eq(u.id, m.userId), accountInUse))
      .where(
        and(
          accountId ? or(eq(c.orgId, orgId), eq(c.accountId, accountId)) : eq(c.orgId, orgId),
          eq(c.group, false),
          isNotNull(c.memberUserId),
          or(inArray(c.jid, addresses), inArray(c.lid, addresses)),
        ),
      );
    for (const { jid, lid, userId, name } of rows) {
      for (const key of [jid, lid]) {
        if (!key || isGroupJid(key)) continue;
        const old = links.get(key);
        links.set(
          key,
          userId && name !== null && (old === undefined || old?.userId === userId) ? { userId, name } : null,
        );
      }
    }
  }
  return (p: Address): Member | null => {
    const byJid = links.get(bareJid(p.jid));
    const byLid = p.lid ? links.get(bareJid(p.lid)) : undefined;
    if (byJid === undefined) return byLid ?? null;
    if (byLid === undefined) return byJid;
    return byJid?.userId === byLid?.userId ? byJid : null;
  };
}

/** A contact's display name is scoped to the current number. Look up only the newest nonempty name per missing address. */
export async function contactNames(db: Database, accountId: string, senders: readonly Address[], preferMember = false) {
  const addresses = [...new Set(senders.flatMap(keys).filter(Boolean))];
  const names = new Map<string, string>();
  if (!addresses.length) return names;
  const { whatsappChats: c, users: u } = schema;
  const contacts = await db
    .select({ jid: c.jid, lid: c.lid, name: c.name, member: u.name })
    .from(c)
    .leftJoin(u, eq(c.memberUserId, u.id))
    .where(
      and(eq(c.accountId, accountId), eq(c.group, false), or(inArray(c.jid, addresses), inArray(c.lid, addresses))),
    );
  for (const row of contacts) {
    const name = (preferMember && row.member) || row.name;
    if (name) for (const key of keys(row)) names.set(key, name);
  }
  const missing = addresses.filter((a) => !names.has(a));
  if (missing.length) {
    const rows = await db.execute(sql`select p.jid, recent.sender_name as name from unnest(${textArray(missing)}) p(jid)
      cross join lateral (select sender_name from ${schema.whatsappMessages} m
        where m.account_id=${accountId} and m.sender_jid=p.jid and m.sender_name <> ''
        order by m.at desc, m.id desc limit 1) recent`);
    for (const row of rowsOf<{ jid: string; name: string }>(rows)) names.set(row.jid, row.name);
  }
  return names;
}
