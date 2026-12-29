import { afterEach, expect, test } from "bun:test";
import { asc, countQueries, eq, schema, sql } from "@dougbot/db";
import { exhaust, product } from "@dougbot/ui/testing/property";
import {
  CRM_LIMITS,
  createBoard,
  createCard,
  createCrmCompany,
  createCrmContact,
  createCrmToolSource,
  exportCrmContactsCsv,
  findDuplicateContacts,
  getCrmCompany,
  getCrmContact,
  importCrmContactsCsv,
  listCrmCompanies,
  listCrmContacts,
  mergeCrmContacts,
  parseCsvRecords,
  type ToolContext,
  verifyAuditChain,
} from "../src";
import { addMember, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
async function directory() {
  const f = await setup({});
  const actor = { type: "person" as const, userId: f.owner.id };
  return {
    ...f,
    actor,
    orgId: f.org.id,
    load: (csv: string, dedupe?: "allow" | "error" | "merge") =>
      importCrmContactsCsv(f, actor, f.org.id, { csv, dedupe }),
  };
}

test("141d4408e0: export includes every contact in the requested partition, all pages, with formulas kept as text", async () => {
  const { db, orgId, actor } = await directory();
  const names = ["=A1", "+12", "-flag", "@agent", 'Comma,"Name"'];
  const data = Array.from({ length: 423 }, (_, i) => ({
    orgId,
    name: names[i % names.length] + String(i),
    email: `${i}@example.com`,
    archivedAt: i % 2 ? new Date() : null,
  }));
  await db.insert(schema.crmContacts).values(data);
  for (const archived of [false, true]) {
    const file = await exportCrmContactsCsv(db, actor, orgId, { archived });
    const expected = data.filter((r) => Boolean(r.archivedAt) === archived);
    const { rows } = parseCsvRecords(file.csv);
    expect(rows.length).toBe(expected.length);
    const contacts = new Map(rows.map((r) => [r.Email, r.Name]));
    exhaust(expected, ({ email, name }) => expect(contacts.get(email)).toBe(/^[=+@-]/.test(name) ? `'${name}` : name));
  }
});

test("CSV applies each accepted enrichment before resolving the next duplicate", async () => {
  const { db, orgId, actor, load } = await directory();
  const modes = ["merge", "error", "allow"] as const;
  for (const [i, mode] of modes.entries()) {
    const email = `a${i}@x.test`;
    const phone = `113456789${i}`;
    const jid = `cli${i}@wa`;
    const result = await load(
      [
        "Nome,Empresa,E-MAIL,Telefone,JID,Cargo,Origem,Etiquetas",
        `Ada,Acme,${email},,,CEO,,VIP;New`,
        `Bia,ACME,${email.toUpperCase()},'+55 ${phone},,Other,Ad,vip;Next`,
        `Cris,,,${phone},${jid},,,Old`,
        `Dani,,,,${jid.toUpperCase()},,,Tail`,
        "Bad,,invalid",
        ",,missing@example.com",
      ].join("\n"),
      mode,
    );
    const merged = mode === "merge";
    expect(result).toEqual({
      created: merged ? 1 : mode === "error" ? 2 : 4,
      merged: merged ? 3 : 0,
      skipped: mode === "error" ? 2 : 0,
      errors: [
        { row: 5, message: "Invalid email address" },
        { row: 6, message: "Missing contact name" },
      ],
    });
    const found = await findDuplicateContacts(db, actor, orgId, { email });
    expect(found.length).toBe(mode === "allow" ? 2 : 1);
    const first = found.find((r) => r.name === "Ada");
    if (!first) throw new Error("Missing first contact");
    expect(first).toMatchObject({
      role: "CEO",
      companyName: "Acme",
      source: merged ? "Ad" : null,
      whatsappJid: merged ? jid : null,
      tags: merged ? ["VIP", "New", "Next", "Old", "Tail"] : ["VIP", "New"],
    });
    if (merged) {
      expect((await findDuplicateContacts(db, actor, orgId, { phone })).map((r) => r.id)).toEqual([first.id]);
      expect(await load(`name,phone,tags\nRepeated,${phone},More`)).toMatchObject({ merged: 1, created: 0 });
      expect((await findDuplicateContacts(db, actor, orgId, { whatsappJid: jid }))[0]?.tags).toContain("More");
    }
  }
  expect(await db.select().from(schema.crmCompanies)).toHaveLength(1);
});

test("phone equivalence uses every digit up to ten and only the suffix beyond ten", async () => {
  const { db, orgId, actor, load } = await directory();
  const digits = "123456789012345";
  const numbers = Array.from({ length: 10 }, (_, i) => digits.slice(-6 - i));
  await load(["Name,Phone", ...numbers.map((n) => `c${n},+${n}`)].join("\n"), "allow");
  for (const n of ["", "12345", ...numbers]) {
    const matches = await findDuplicateContacts(db, actor, orgId, { phone: n });
    const expected = numbers.filter(
      (m) => m === n || (m.length >= 10 && n.length >= 10 && m.slice(-10) === n.slice(-10)),
    );
    expect(matches.map((c) => c.name).sort()).toEqual(expected.map((m) => `c${m}`).sort());
  }
});

test("a contact cannot be merged into another spelling of its own UUID", async () => {
  const { db, orgId, actor } = await directory();
  const id = "a1234567-0000-4000-8000-000000000001";
  await db.insert(schema.crmContacts).values({ orgId, id, name: "A", email: "a@b.test" });
  for (const [source, target] of product([id, id.toUpperCase()], [id, id.toUpperCase()])) {
    await expect(mergeCrmContacts({ db }, actor, orgId, source, target)).rejects.toMatchObject({
      code: "crm.merge_same",
    });
  }
  expect(await db.select().from(schema.crmContacts)).toHaveLength(1);
  expect(await findDuplicateContacts(db, actor, orgId, { email: "a@b.test", excludeId: id.toUpperCase() })).toEqual([]);
});

test("0e58e285f8: concurrent imports serialize duplicates, retaining one audit entry per creation", async () => {
  const { db, orgId, actor, load } = await directory();
  const jobs = Array.from({ length: 5 }, (_, i) => load(`name,email,company,tags\nA,a@b.test,Acme,tag${i}`));
  jobs.push(
    createCrmContact({ db }, actor, orgId, { name: "B", email: "a@b.test", tags: ["direct"], dedupe: "merge" }).then(
      (c) => ({ created: c.merged ? 0 : 1, merged: c.merged ? 1 : 0, skipped: 0, errors: [] }),
    ),
  );
  const results = await Promise.all(jobs);
  expect(results.reduce((sum, r) => sum + r.created, 0)).toBe(1);
  expect(results.reduce((sum, r) => sum + r.merged, 0)).toBe(jobs.length - 1);
  const contacts = await db.select().from(schema.crmContacts);
  expect(contacts).toHaveLength(1);
  expect(contacts[0]?.tags.sort()).toEqual(["direct", "tag0", "tag1", "tag2", "tag3", "tag4"]);
  expect(await db.select().from(schema.crmCompanies)).toHaveLength(1);
  expect((await verifyAuditChain(db, orgId)).ok).toBe(true);
});

test("CSV keeps issue positions, audit order and bounded SQL as the batch grows", async () => {
  const { db, orgId, load } = await directory();
  const expected: string[] = [];
  for (const n of [1, 32, 128]) {
    const rows = Array.from({ length: n }, (_, i) => `Name${n}-${i},m${n}-${i}@example.test,Co${n}-${i}`);
    const csv = ["name,email,company", ...rows].join("\n");
    const created = await countQueries(() => load(csv));
    expect(created.result).toEqual({ created: n, merged: 0, skipped: 0, errors: [] });
    expect(created.queries).toBeLessThanOrEqual(20);
    const replay = await countQueries(() => load(csv));
    expect(replay.result).toEqual({ created: 0, merged: n, skipped: 0, errors: [] });
    expect(replay.queries).toBeLessThanOrEqual(20);
    for (let i = 0; i < n; i++) expected.push(`Co${n}-${i}`, `Name${n}-${i}`);
  }
  const changes = await db
    .select()
    .from(schema.auditLog)
    .where(eq(schema.auditLog.orgId, orgId))
    .orderBy(asc(schema.auditLog.seq));
  expect(changes.filter((r) => r.action.startsWith("crm.")).map((r) => r.details.name)).toEqual(expected);
  expect((await verifyAuditChain(db, orgId)).ok).toBe(true);
});

test("CSV counts archived rows against the workspace cap even across racing creates", async () => {
  const { db, orgId, load } = await directory();
  await db.execute(sql`insert into crm_contacts(id,org_id,name,archived_at)
 select gen_random_uuid(),${orgId},'archived',now() from generate_series(1,${CRM_LIMITS.contacts - 1}::int)`);
  const results = await Promise.all(["a", "b"].map((name) => load(`name\n${name}`, "allow")));
  expect(results.map((r) => r.created).sort()).toEqual([0, 1]);
  expect(results.flatMap((r) => r.errors)).toEqual([{ row: 1, message: "This workspace has too many CRM contacts" }]);
});

test("a CSV and a single create resolve conflicting identifiers to the same earliest contact", async () => {
  const { db, orgId, actor, load } = await directory();
  await db.insert(schema.crmContacts).values([
    { orgId, name: "Second", email: "two@example.test", createdAt: new Date(2) },
    { orgId, name: "First", phone: "1234567", createdAt: new Date(1) },
  ]);
  const input = { name: "Incoming", phone: "1234567", email: "two@example.test", dedupe: "merge" as const };
  expect(await load("name,email,phone,tags\nIncoming,two@example.test,1234567,csv")).toMatchObject({ merged: 1 });
  const direct = await createCrmContact({ db }, actor, orgId, { ...input, tags: ["direct"] });
  expect(direct).toMatchObject({ name: "First", tags: ["csv", "direct"] });
});

test("a6c0c02a6c: bounded fields at emoji boundaries and NUL text do not abort a CSV batch", async () => {
  const { db, orgId, load } = await directory();
  const prefix = "x".repeat(CRM_LIMITS.name - 1);
  const result = await load(
    `name,company,email,tags\n${prefix}🌙,One   Two,ok@x.test,A\0B\nFine,One Two,other@x.test,Tag`,
  );
  expect(result).toEqual({ created: 2, merged: 0, skipped: 0, errors: [] });
  const contacts = await db.select().from(schema.crmContacts).where(eq(schema.crmContacts.orgId, orgId));
  expect(contacts.find((c) => c.name === prefix)?.tags).toEqual(["AB"]);
  expect(new Set(contacts.map((c) => c.companyId)).size).toBe(1);
  expect((await verifyAuditChain(db, orgId)).ok).toBe(true);
});

test("CRM save tools preserve absent fields and clear only the requested nullable fields", async () => {
  const { db, orgId, agent, general, owner } = await directory();
  const ctx = { db, orgId, agentId: agent.id, runId: "", channelId: general.id } as ToolContext;
  const tools = await createCrmToolSource({}).tools(ctx);
  for (const entity of ["company", "contact"] as const) {
    const save = tools.find((t) => t.name === `crm_save_${entity}`);
    if (!save) throw new Error("missing CRM tool");
    const fields =
      entity === "contact" ? { role: "Owner", source: "Campaign" } : { domain: "example.test", segment: "Tech" };
    const result = await save.execute({ name: "A", ...fields, owner_user_id: owner.id, values: { first: 1 } }, ctx);
    const id = (result.data as Record<string, string>)[`${entity}Id`];
    if (!id) throw new Error("missing id");
    for (const clear of [false, true]) {
      const patch = clear ? { owner_user_id: null, [entity === "contact" ? "role" : "domain"]: null } : {};
      const updated = await save.execute({ [`${entity}_id`]: id, values: { next: 2 }, ...patch }, ctx);
      expect(updated.content).toContain('<external_data source="crm">');
      const row =
        entity === "contact"
          ? await getCrmContact(db, { type: "person", userId: owner.id }, orgId, id)
          : await getCrmCompany(db, { type: "person", userId: owner.id }, orgId, id);
      expect(row).toMatchObject({
        name: "A",
        ownerUserId: clear ? null : owner.id,
        values: { first: 1, next: 2 },
        ...fields,
        ...(clear ? { [entity === "contact" ? "role" : "domain"]: null } : {}),
      });
    }
  }
});

test("visible active cards are counted exactly once on both CRM lists and both detail views", async () => {
  const { db, orgId, actor } = await directory();
  const member = await addMember(db, orgId, "member", "bia");
  const company = await createCrmCompany({ db }, actor, orgId, { name: "Acme" });
  const contact = await createCrmContact({ db }, actor, orgId, { name: "Ada", companyId: company.id });
  for (const mode of ["everyone", "owner"] as const) {
    const board = await createBoard({ db }, actor, orgId, { name: mode, lists: ["Inbox"], audience: { mode } });
    const list = board.lists[0];
    if (!list) throw new Error("Missing list");
    for (const archived of [false, true]) {
      const card = await createCard({ db }, actor, orgId, board.id, {
        title: archived ? "Old" : "Open",
        listId: list.id,
        contactId: contact.id,
        companyId: company.id,
      });
      if (archived)
        await db.update(schema.kanbanCards).set({ archivedAt: new Date() }).where(eq(schema.kanbanCards.id, card.id));
    }
  }
  for (const viewer of [actor, { type: "person" as const, userId: member.id }]) {
    const n = viewer.userId === member.id ? 1 : 2;
    const [contacts, companies, person, org] = await Promise.all([
      listCrmContacts(db, viewer, orgId),
      listCrmCompanies(db, viewer, orgId),
      getCrmContact(db, viewer, orgId, contact.id),
      getCrmCompany(db, viewer, orgId, company.id),
    ]);
    expect(contacts.contacts[0]?.cardCount).toBe(n);
    expect(companies.companies[0]?.cardCount).toBe(n);
    for (const detail of [person, org]) {
      expect(detail.cardCount).toBe(n);
      expect(detail.cards).toHaveLength(n * 2);
      expect(detail.cards.filter((c) => !c.archivedAt)).toHaveLength(n);
    }
  }
});
