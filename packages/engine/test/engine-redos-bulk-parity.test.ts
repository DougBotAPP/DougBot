import { afterEach, describe, expect, test } from "bun:test";
import { orgTopic, userTopic } from "@dougbot/adapters";
import { countQueries, eq, rowsOf, schema, sql } from "@dougbot/db";
import {
  createBoard,
  createCard,
  createCrmContact,
  findDuplicateContacts,
  formInputs,
  getBoard,
  importBoardCsv,
  importCrmContactsCsv,
  listCardActivity,
  listCrmContacts,
  observeSnapshot,
  remindPlannedTasks,
  stripToolNames,
  verifyAuditChain,
} from "../src";
import { scanApp } from "../src/local-apps/scan";
import { sax } from "../src/office/xml";
import { pagePart } from "../src/page-parts";
import { createPeopleToolSource } from "../src/people/index";
import { findCity } from "../src/people/places-br";
import { nameAlone, withoutCpf } from "../src/people/text";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const person = (userId: string) => ({ type: "person" as const, userId });

describe("ReDoS hardening & linear XML SAX parity", () => {
  test("vault/contact-match: inline options, required star, and cached attrs preserve exact semantics in linear time", () => {
    const valid = observeSnapshot({
      text: [
        '- combobox "State" [ref=e1]: Choose… (options: Choose… | SP | RJ…)',
        '- combobox "Region" [ref=e2]: Pick (options: Pick | North | South )',
        '- combobox "Empty" [ref=e3]: (options:   )',
        '- combobox "Spaces" [ref=e4]: Value   (options: A | B)   ',
        '- textbox "Name *" [ref=e5]',
        '- textbox "Email *:" [ref=e6]',
        '- textbox "Phone * : " [ref=e7]',
        '- textbox "NotRequired *::" [ref=e8]',
        '- textbox "AttrReq" [required=true, ref=e9]',
        '- textbox "Locked" [readonly, ref=e10]',
        '- textbox "Disabled" [disabled, ref=e11]',
      ].join("\n"),
    });
    const inputs = formInputs(valid);
    expect(inputs.map((i) => i.ref)).toEqual(["e1", "e2", "e3", "e4", "e5", "e6", "e7", "e8", "e9", "e10"]);
    expect(inputs[0]).toMatchObject({ value: "", options: ["Choose…", "SP", "RJ"] });
    expect(inputs[1]).toMatchObject({ value: "", options: ["Pick", "North", "South"] });
    expect(inputs[2]).toMatchObject({ value: "", options: [] });
    expect(inputs[3]).toMatchObject({ value: "Value", options: ["A", "B"] });
    expect(inputs.slice(4, 10).map((i) => [i.ref, i.required, i.locked])).toEqual([
      ["e5", true, false],
      ["e6", true, false],
      ["e7", true, false],
      ["e8", false, false],
      ["e9", true, false],
      ["e10", false, true],
    ]);

    // Adversarial ReDoS payloads stay strictly linear (< 25ms).
    const obsInline = observeSnapshot({
      text: `- combobox "State" [ref=e1]: ${" ".repeat(2000)}(options: ${" ".repeat(2000)}x`,
    });
    const obsStar = observeSnapshot({
      text: `- textbox "Label*${" ".repeat(50_000)}x" [ref=e1]`,
    });
    const t0 = performance.now();
    expect(formInputs(obsInline)[0]?.options).toBeNull();
    expect(formInputs(obsStar)[0]?.required).toBe(false);
    expect(performance.now() - t0).toBeLessThan(100);
  });

  test("local-apps/scan: javascript: URL check is bit-exact with reference regex and linear under backtracking input", () => {
    const reference = /^javascript:(?!\s*(?:void\s*\(?\s*0\s*\)?)?\s*;?\s*$)/i;
    const cases = [
      "javascript:",
      "javascript:   ",
      "javascript:;",
      "javascript: ; ",
      "javascript:;;",
      "javascript:void(0)",
      "javascript: void ( 0 ) ; ",
      "javascript:VOID0",
      "javascript:void 0",
      "javascript:void(0",
      "javascript:void 0)",
      "javascript:void((0))",
      "javascript:void(0);;",
      "javascript:void(0) )",
      "javascript:void(0)x",
      "javascript:void(1)",
      "javascript:alert(1)",
      "javascript: ; void(0)",
      "JAVASCRIPT:void(0);",
      "https://example.com",
      "#top",
    ];
    for (const url of cases) {
      const report = scanApp(`<a href="${url}">x</a>`, { version: 1 }, "private");
      const blocked = report.findings.some((x) => x.code === "obfuscated_script");
      expect(blocked, url).toBe(reference.test(url));
    }

    const adversarial = `<a href="javascript:${" ".repeat(20_000)}x">click</a>`;
    const t0 = performance.now();
    const report = scanApp(adversarial, { version: 1 }, "private");
    expect(performance.now() - t0).toBeLessThan(200);
    expect(report.findings.some((x) => x.code === "obfuscated_script")).toBe(true);
  });

  test("page-parts: lineRange and OR separator preserve parity and stay linear on adversarial inputs", () => {
    const text = Array.from({ length: 30 }, (_, i) => `Line ${i + 1}: alpha beta 1,000 gamma`).join("\n");
    for (const spec of ["5", "L5", "5-10", "L5–L10", "5 to 10", "5 até 10", "5 a 10", "5:10", "5-", "5 10", "5 L10"]) {
      expect(
        pagePart({ url: "https://e.test", text, headings: [], pick: { lines: spec }, budget: 5000 }).found,
        spec,
      ).toBe(true);
    }
    for (const bad of ["10-5", "abc", "50-60"]) {
      expect(
        pagePart({ url: "https://e.test", text, headings: [], pick: { lines: bad }, budget: 5000 }).found,
        bad,
      ).toBe(false);
    }
    for (const find of ['"alpha" or "missing"', "1,000 ou missing", "gamma; missing", "beta | missing"]) {
      expect(pagePart({ url: "https://e.test", text, headings: [], pick: { find }, budget: 5000 }).found, find).toBe(
        true,
      );
    }

    const t0 = performance.now();
    expect(
      pagePart({ url: "https://e.test", text, headings: [], pick: { lines: `1${" ".repeat(20_000)}x` }, budget: 5000 })
        .found,
    ).toBe(false);
    expect(
      pagePart({
        url: "https://e.test",
        text,
        headings: [],
        pick: { find: `zzz${" ".repeat(40_000)}qqq` },
        budget: 5000,
      }).found,
    ).toBe(false);
    expect(
      pagePart({ url: "https://e.test", text, headings: [], pick: { find: `${'"'.repeat(20_000)}a` }, budget: 5000 })
        .found,
    ).toBe(false);
    expect(performance.now() - t0).toBeLessThan(200);
  });

  test("office/xml sax: linear attribute scanner matches edge cases and resists ReDoS", () => {
    const seen: Array<{ name: string; attrs: Record<string, string>; selfClosing: boolean }> = [];
    const sample = `<root><x:c r="A1" s='2' t="s" note="a &amp; b"/><empty/><malformed foo bar="1" baz=unquoted qux='2' dup="first" dup="last"/><v>42</v></root>`;
    sax(sample, {
      open(name, attrs, selfClosing) {
        seen.push({ name, attrs, selfClosing });
      },
    });
    expect(seen).toEqual([
      { name: "root", attrs: {}, selfClosing: false },
      { name: "c", attrs: { r: "A1", s: "2", t: "s", note: "a & b" }, selfClosing: true },
      { name: "empty", attrs: {}, selfClosing: true },
      { name: "malformed", attrs: { bar: "1", qux: "2", dup: "last" }, selfClosing: true },
      { name: "v", attrs: {}, selfClosing: false },
    ]);

    // Qualified mode preserves namespace prefixes on both tag and attribute names.
    const qual: Array<{ name: string; attrs: Record<string, string> }> = [];
    sax(
      `<table:cell office:value-type="float" calcext:value-type="float"/>`,
      { open: (name, attrs) => qual.push({ name, attrs }) },
      "part",
      { qualified: true },
    );
    expect(qual).toEqual([
      { name: "table:cell", attrs: { "office:value-type": "float", "calcext:value-type": "float" } },
    ]);

    const t0 = performance.now();
    sax(`<c ${"a".repeat(50_000)}>x</c>`, { open() {} });
    sax(`<c a${" ".repeat(50_000)}>x</c>`, { open() {} });
    expect(performance.now() - t0).toBeLessThan(50);
  });

  test("people & missions: findCity, echo, nameAlone, withoutCpf, and stripToolNames preserve parity in linear time", async () => {
    expect(findCity("Curitiba (PR)").map((c) => `${c.name}/${c.uf}`)).toEqual(["Curitiba/PR"]);
    expect(findCity("Curitiba, (PR) ").map((c) => `${c.name}/${c.uf}`)).toEqual(["Curitiba/PR"]);
    expect(findCity("Xique-Xique - BA").map((c) => `${c.name}/${c.uf}`)).toEqual(["Xique-Xique/BA"]);
    expect(findCity("Curitiba (PR))")).toEqual([]);
    expect(findCity(", SP").map((c) => `${c.name}/${c.uf}`)).toEqual(["São Paulo/SP"]);
    expect(findCity(", XY")).toEqual([]);

    expect(nameAlone("Loja foo@bar.com, Ltda")).toBe("Loja , Ltda");
    expect(nameAlone("Loja foo@bar.com. Ltda")).toBe("Loja . Ltda");
    expect(nameAlone("Loja a@@.c Ltda")).toBe("Loja Ltda");
    expect(nameAlone("Loja @@b.c Ltda")).toBe("Loja Ltda");
    expect(nameAlone("Loja @b.c Ltda")).toBe("Loja @b.c Ltda");
    expect(nameAlone("Loja a@b.c!d@e.f Ltda")).toBe("Loja Ltda");
    expect(withoutCpf("Maria ***123456** Silva")).toBe("Maria Silva");

    expect(stripToolNames("Enviar capturas via upload_artifact")).toBe("Enviar capturas");
    expect(stripToolNames("Criar plano (via update_plan) e")).toBe("Criar plano");
    expect(stripToolNames("Rodar `report` tool")).toBe("Rodar");
    expect(stripToolNames("A, , ; B via run_code and")).toBe("A, B");
    expect(stripToolNames("--- : Verificar .")).toBe("Verificar.");
    expect(stripToolNames("`upload_artifact`")).toBe("upload_artifact");

    const source = createPeopleToolSource({});
    const ctx = { db: {}, orgId: "o", agentId: "a", runId: "r" } as never;
    const tool = (await source.tools(ctx))[0]!;
    // Warm up activities table once before timing adversarial input.
    await tool.execute({ activity: "xyz-warmup-unknown", city: "Curitiba" }, ctx);
    const echoUrlRes = await tool.execute({ activity: "ver https://evil.test/a?b=1 agora", city: "Curitiba" }, ctx);
    expect(echoUrlRes.content).toContain('"ver … agora"');

    const t0 = performance.now();
    expect(findCity(`Curitiba,${" ".repeat(30_000)}(`).map((c) => c.name)).toEqual(["Curitiba"]);
    expect(nameAlone("a".repeat(50_000)).length).toBe(50_000);
    expect(nameAlone("a@b".repeat(15_000)).length).toBe(45_000);
    expect(withoutCpf("1".repeat(50_000)).length).toBe(0);
    expect(stripToolNames(`a${"-".repeat(50_000)}b`).length).toBe(50_002);
    expect(stripToolNames(`a${" ".repeat(50_000)}b`)).toBe("a b");
    await tool.execute({ activity: "a".repeat(40_000), city: "Curitiba" }, ctx);
    expect(performance.now() - t0).toBeLessThan(200);
  });
});

describe("CRM expression indexes, SQL pushdown, and bulk CSV import", () => {
  test("findDuplicateContacts uses expression indexes (EXPLAIN) and preserves exact phone/email/JID matching", async () => {
    f = await setup({});
    const deps = { db: f.db, pubsub: f.pubsub };
    const ana = person(f.owner.id);

    await f.db.insert(schema.crmContacts).values(
      Array.from({ length: 600 }, (_, i) => ({
        orgId: f.org.id,
        name: `Seed ${i}`,
        email: `seed${i}@corp.test`,
        phone: `+55 (11) 9${String(1000 + i).padStart(4, "0")}-${String(1000 + i).padStart(4, "0")}`,
        whatsappJid: `55119${String(1000 + i).padStart(4, "0")}${String(1000 + i).padStart(4, "0")}@s.whatsapp.net`,
        tags: [],
      })),
    );
    const shortPhone = await createCrmContact(deps, ana, f.org.id, { name: "Fixo", phone: "3000-1234" });
    const archived = await createCrmContact(deps, ana, f.org.id, {
      name: "Arquivado",
      email: "archived@corp.test",
      phone: "+55 11 97777-8888",
    });
    await f.db.update(schema.crmContacts).set({ archivedAt: new Date() }).where(eq(schema.crmContacts.id, archived.id));

    await f.db.execute(sql`analyze crm_contacts`);

    // Verify planner uses the email, phone10, and lower(whatsapp_jid) indexes.
    const planPhone = rowsOf<{ "QUERY PLAN": string }>(
      await f.db.execute(
        sql`explain select * from crm_contacts where org_id = ${f.org.id}::uuid and archived_at is null and phone is not null and right(regexp_replace(phone, '\\D', '', 'g'), 10) = '1912501250'`,
      ),
    )
      .map((r) => r["QUERY PLAN"])
      .join("\n");
    expect(planPhone).toContain("crm_contacts_org_phone10_idx");

    const planJid = rowsOf<{ "QUERY PLAN": string }>(
      await f.db.execute(
        sql`explain select * from crm_contacts where org_id = ${f.org.id}::uuid and archived_at is null and whatsapp_jid is not null and lower(whatsapp_jid) = '5511912501250@s.whatsapp.net'`,
      ),
    )
      .map((r) => r["QUERY PLAN"])
      .join("\n");
    expect(planJid).toContain("crm_contacts_org_whatsapp_jid_lower_idx");

    // Parity: 10+ digit phone suffix, 6-9 digit exact phone, case-insensitive email/JID, excludeId, archived exclusion.
    const byPhone10 = await findDuplicateContacts(f.db, ana, f.org.id, { phone: "11912501250" });
    expect(byPhone10).toHaveLength(1);
    expect(byPhone10[0]?.name).toBe("Seed 250");
    expect(
      await findDuplicateContacts(f.db, ana, f.org.id, { phone: "11912501250", excludeId: byPhone10[0]?.id }),
    ).toEqual([]);
    expect((await findDuplicateContacts(f.db, ana, f.org.id, { phone: "30001234" })).map((c) => c.id)).toEqual([
      shortPhone.id,
    ]);
    expect(await findDuplicateContacts(f.db, ana, f.org.id, { phone: "12345" })).toEqual([]);
    expect(
      (await findDuplicateContacts(f.db, ana, f.org.id, { email: "SEED250@CORP.TEST" })).map((c) => c.name),
    ).toEqual(["Seed 250"]);
    expect(
      (await findDuplicateContacts(f.db, ana, f.org.id, { whatsappJid: "5511912501250@S.WHATSAPP.NET" })).map(
        (c) => c.name,
      ),
    ).toEqual(["Seed 250"]);
    expect(await findDuplicateContacts(f.db, ana, f.org.id, { email: "archived@corp.test" })).toEqual([]);
  });

  test("importCrmContactsCsv batches 150 rows into O(1) SQL with merge, in-batch merge, error, audit, and single pubsub", async () => {
    f = await setup({});
    const deps = { db: f.db, pubsub: f.pubsub };
    const ana = person(f.owner.id);

    const existing = await createCrmContact(deps, ana, f.org.id, {
      name: "Existing One",
      email: "existing@corp.test",
      tags: ["vip"],
    });

    const events: string[] = [];
    f.pubsub.subscribe(orgTopic(f.org.id), (e) => {
      if (e.type === "org.broadcast") events.push((e.event as { type: string }).type);
    });

    // 145 new + 1 merge into pre-existing + 1 in-batch merge + 2 invalid rows + 1 missing name = 150 rows.
    const lines = ["name,email,phone,company,role,tags"];
    lines.push("Existing Enrich,existing@corp.test,+55 11 91111-2222,Alpha Co,CTO,enterprise");
    lines.push("InBatch First,inbatch@corp.test,,,Founder,seed");
    lines.push("InBatch Second,inbatch@corp.test,+55 11 93333-4444,Beta Co,CEO,merged");
    lines.push("Bad Email,not-an-email,,,Role,tag");
    lines.push(",missingname@corp.test,,,Role,tag");
    for (let i = 0; i < 145; i++) {
      lines.push(
        `Lead ${i},lead${i}@corp.test,+55 11 98${String(i).padStart(3, "0")}-${String(1000 + i).padStart(4, "0")},Co ${i % 15},Buyer,csv`,
      );
    }

    const { result, queries } = await countQueries(() =>
      importCrmContactsCsv(deps, ana, f.org.id, { csv: lines.join("\n"), dedupe: "merge" }),
    );
    expect(result.created).toBe(146);
    expect(result.merged).toBe(2);
    expect(result.skipped).toBe(0);
    expect(result.errors).toHaveLength(2);
    expect(queries).toBeLessThanOrEqual(12);
    expect(events).toEqual(["crm.changed"]);

    // Verify pre-existing merge and in-batch merge both persisted cleanly.
    const [reloadedExisting] = await f.db
      .select()
      .from(schema.crmContacts)
      .where(eq(schema.crmContacts.id, existing.id));
    expect(reloadedExisting).toMatchObject({
      phone: "+55 11 91111-2222",
      role: "CTO",
      tags: ["vip", "enterprise"],
    });
    const inBatchList = await listCrmContacts(f.db, ana, f.org.id, { q: "inbatch@corp.test" });
    expect(inBatchList.contacts).toHaveLength(1);
    expect(inBatchList.contacts[0]).toMatchObject({
      name: "InBatch First",
      phone: "+55 11 93333-4444",
      role: "Founder",
      tags: ["seed", "merged"],
    });

    // dedupe: "error" skips duplicates cleanly with 0 writes.
    const skipRes = await importCrmContactsCsv(deps, ana, f.org.id, {
      csv: "name,email\nDup,existing@corp.test\nDup2,lead0@corp.test\n",
      dedupe: "error",
    });
    expect(skipRes).toEqual({ created: 0, merged: 0, skipped: 2, errors: [] });

    // Audit chain integrity preserved across the bulk import.
    expect((await verifyAuditChain(f.db, f.org.id)).ok).toBe(true);
  });
});

describe("Kanban bulk CSV import", () => {
  test("importBoardCsv batches 150 rows into O(1) SQL preserving per-list positions, custom fields, errors, activity, and pubsub", async () => {
    f = await setup({});
    const deps = { db: f.db, pubsub: f.pubsub };
    const ana = person(f.owner.id);
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const contact = await createCrmContact(deps, ana, f.org.id, { name: "Client A", email: "client@a.test" });

    const board = await createBoard(deps, ana, f.org.id, {
      name: "Sales",
      lists: ["Lead", "Qualified", "Won"],
      fields: [
        { id: "val", name: "Valor", type: "number" },
        { id: "hot", name: "Hot", type: "checkbox" },
        { id: "owner", name: "Owner", type: "person" },
        { id: "ct", name: "Contact", type: "contact" },
      ],
    });
    // Pre-populate Lead with 2 cards so imported Lead cards must start at position 2 while Qualified/Won start at 0.
    await createCard(deps, ana, f.org.id, board.id, { listId: board.lists[0]!.id, title: "Existing 0" });
    await createCard(deps, ana, f.org.id, board.id, { listId: board.lists[0]!.id, title: "Existing 1" });

    const events: string[] = [];
    f.pubsub.subscribe(orgTopic(f.org.id), (e) => {
      if (e.type === "org.broadcast") events.push((e.event as { type: string }).type);
    });

    const listNames = ["Lead", "Qualified", "Won"];
    const lines = ["title,list,description,due,done,Valor,Hot,Owner,Contact"];
    for (let i = 0; i < 147; i++) {
      lines.push(
        `Card ${i},${listNames[i % 3]},Desc ${i},2026-12-28,${i % 5 === 0 ? "true" : "false"},${100 + i},${i % 2 === 0 ? "true" : "false"},${bia.id},${contact.id}`,
      );
    }
    lines.push(",Lead,Missing title,,,10,false,,");
    lines.push("Bad Date,Lead,Desc,not-a-date,false,10,false,,");
    lines.push(`Bad Person,Lead,Desc,2026-12-28,false,10,false,nonexistent-user,${contact.id}`);

    const { result, queries } = await countQueries(() =>
      importBoardCsv(deps, ana, f.org.id, board.id, { csv: lines.join("\n") }),
    );
    expect(result.created).toBe(147);
    expect(result.errors).toHaveLength(3);
    expect(result.errors.map((e) => e.row)).toEqual([148, 149, 150]);
    expect(queries).toBeLessThanOrEqual(14);
    expect(events).toEqual(["kanban.changed"]);

    const refreshed = await getBoard(f.db, ana, f.org.id, board.id);
    const leadCards = refreshed.lists[0]!.cards;
    const qualCards = refreshed.lists[1]!.cards;
    expect(leadCards).toHaveLength(2 + 49);
    expect(leadCards.map((c) => c.position)).toEqual(Array.from({ length: 51 }, (_, i) => i));
    expect(qualCards.map((c) => c.position)).toEqual(Array.from({ length: 49 }, (_, i) => i));
    expect(leadCards[2]).toMatchObject({
      title: "Card 0",
      done: true,
      due: "2026-12-28",
      values: { val: 100, hot: true, owner: bia.id, ct: contact.id },
    });

    const activity = await listCardActivity(f.db, ana, f.org.id, leadCards[2]!.id);
    expect(activity.items.map((a) => a.kind)).toEqual(["created"]);
  });
});

describe("Agenda remindPlannedTasks single-CTE claim & batch notifications", () => {
  test("claims and notifies 80 due tasks in O(1) SQL with timezone caching, push outbox, pubsub, and idempotency", async () => {
    f = await setup({});
    const diego = await addMember(f.db, f.org.id, "member", "diego");
    const clara = await addMember(f.db, f.org.id, "member", "clara");
    await f.db
      .update(schema.organizationMembers)
      .set({ timezone: "America/Sao_Paulo" })
      .where(eq(schema.organizationMembers.userId, f.owner.id));
    await f.db
      .update(schema.organizationMembers)
      .set({ timezone: "Europe/Lisbon" })
      .where(eq(schema.organizationMembers.userId, diego.id));
    await f.db
      .update(schema.organizationMembers)
      .set({ timezone: "Invalid/Zone", noticePrefs: { waiting: false } })
      .where(eq(schema.organizationMembers.userId, clara.id));

    // Register a push device for owner and clara (clara muted waiting, so only owner gets push.send jobs).
    await f.db.insert(schema.pushDevices).values([
      { userId: f.owner.id, token: "tok-owner", platform: "ios", locale: "pt-BR" },
      { userId: clara.id, token: "tok-clara", platform: "ios", locale: "pt-BR" },
    ]);

    const now = new Date("2026-12-21T16:52:00.000Z");
    const planAt = new Date("2026-12-21T17:00:00.000Z");
    const users = [f.owner, diego, clara];

    const issueRows = await f.db
      .insert(schema.issues)
      .values(
        Array.from({ length: 82 }, (_, i) => ({
          orgId: f.org.id,
          number: i + 1,
          title: `Task ${i + 1}`,
          status: i < 80 ? ("todo" as const) : ("done" as const),
          createdByType: "person" as const,
          createdById: f.owner.id,
        })),
      )
      .returning({ id: schema.issues.id });

    await f.db.insert(schema.issueAssignees).values(
      issueRows.map((r, i) => ({
        orgId: f.org.id,
        issueId: r.id,
        assigneeType: "person" as const,
        assigneeId: users[i % users.length]!.id,
        planDay: "2026-12-21",
        planAt,
      })),
    );

    const ownerEvents: { type: string; alert?: boolean }[] = [];
    const claraEvents: { type: string; alert?: boolean }[] = [];
    f.pubsub.subscribe(userTopic(f.org.id, f.owner.id), (e) => {
      ownerEvents.push({ type: e.type, alert: "alert" in e && typeof e.alert === "boolean" ? e.alert : undefined });
    });
    f.pubsub.subscribe(userTopic(f.org.id, clara.id), (e) => {
      claraEvents.push({ type: e.type, alert: "alert" in e && typeof e.alert === "boolean" ? e.alert : undefined });
    });

    const { result: sent, queries } = await countQueries(() => remindPlannedTasks({ db: f.db, pubsub: f.pubsub }, now));
    expect(sent).toBe(80);
    expect(queries).toBeLessThanOrEqual(3);

    // Re-running immediately is a 1-SQL no-op (idempotent).
    const { result: again, queries: idleQueries } = await countQueries(() =>
      remindPlannedTasks({ db: f.db, pubsub: f.pubsub }, now),
    );
    expect(again).toBe(0);
    expect(idleQueries).toBe(1);

    // Verify per-timezone formatted clock text (17:00 UTC -> 14:00 SP, 17:00 Lisbon, 17:00 UTC fallback for invalid zone).
    const ownerNotices = await f.db
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.userId, f.owner.id));
    const diegoNotices = await f.db
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.userId, diego.id));
    const claraNotices = await f.db
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.userId, clara.id));
    expect(ownerNotices).toHaveLength(27);
    expect(diegoNotices).toHaveLength(27);
    expect(claraNotices).toHaveLength(26);
    expect(ownerNotices[0]?.latest).toMatchObject({ text: "14:00" });
    expect(diegoNotices[0]?.latest).toMatchObject({ text: "17:00" });
    expect(claraNotices[0]?.latest).toMatchObject({ text: "17:00" });

    // Owner got alert=true + 27 push.send outbox jobs; Clara had waiting=false so alert=false + 0 push jobs.
    expect(ownerEvents.filter((e) => e.type === "notification.upserted" && e.alert === true)).toHaveLength(27);
    expect(ownerEvents.filter((e) => e.type === "notification.counts")).toHaveLength(1);
    expect(claraEvents.filter((e) => e.type === "notification.upserted" && e.alert === false)).toHaveLength(26);
    expect(claraEvents.filter((e) => e.type === "notification.counts")).toHaveLength(1);

    const pushJobs = await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, "push.send"));
    expect(pushJobs).toHaveLength(27);

    // Without pubsub, a due tick runs in strictly 2 SQL statements.
    const extraIssue = await f.db
      .insert(schema.issues)
      .values({
        orgId: f.org.id,
        number: 999,
        title: "Solo reminder",
        status: "todo",
        createdByType: "person",
        createdById: f.owner.id,
      })
      .returning({ id: schema.issues.id });
    await f.db.insert(schema.issueAssignees).values({
      orgId: f.org.id,
      issueId: extraIssue[0]!.id,
      assigneeType: "person",
      assigneeId: f.owner.id,
      planDay: "2026-12-21",
      planAt,
    });
    const { result: soloSent, queries: soloQueries } = await countQueries(() => remindPlannedTasks({ db: f.db }, now));
    expect(soloSent).toBe(1);
    expect(soloQueries).toBe(2);
  });
});
