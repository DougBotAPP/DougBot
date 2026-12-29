import { afterEach, describe, expect, test } from "bun:test";
import { schema, sql } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  assertCanWork,
  auditSigningKey,
  caches,
  can,
  clearCaches,
  createLocalKeyWrapper,
  createOrganization,
  createRole,
  enableCaches,
  getMembership,
  listMemberships,
  orgStanding,
  setMemberRoles,
  setOrgStanding,
} from "../src";
import { addMember, type Fixture, SECRET, setup } from "./fixtures";

const opened: Fixture[] = [];
afterEach(async () => {
  enableCaches(false);
  while (opened.length > 0) await opened.pop()?.close();
});

async function openFixture() {
  const fx = await setup();
  opened.push(fx);
  return fx;
}

describe("single-pass lateral membership resolution", () => {
  test("short-circuits org_roles for workspace owners while preserving explicit roleIds", async () => {
    const f = await openFixture();
    const tagRole = await createRole(f.db, f.owner.id, f.org.id, { name: "OnCall", permissions: ["view_audit"] });

    // Owner without explicit roles: full permissions, null rank, empty roleIds, single scan of organization_member_roles.
    const ownerStmts = await statementsDuring(() => getMembership(f.db, f.owner.id, f.org.id));
    expect(ownerStmts).toHaveLength(1);
    expect(ownerStmts[0]).toContain("left join lateral");
    expect((ownerStmts[0]?.match(/organization_member_roles/g) ?? []).length).toBe(1);

    const ownerPlain = await getMembership(f.db, f.owner.id, f.org.id);
    expect(ownerPlain).not.toBeNull();
    expect(ownerPlain?.role).toBe("owner");
    expect(ownerPlain?.rank).toBeNull();
    expect(ownerPlain?.roleIds).toEqual([]);
    expect(can(ownerPlain, "manage_owners")).toBe(true);
    expect(can(ownerPlain, "administrator")).toBe(true);

    // Owner with an explicit custom role: roleIds stays exact in both getMembership and listMemberships.
    await setMemberRoles(f.db, f.owner.id, f.org.id, f.owner.id, [tagRole.id]);
    const ownerWithRole = await getMembership(f.db, f.owner.id, f.org.id);
    expect(ownerWithRole?.roleIds).toEqual([tagRole.id]);
    expect(ownerWithRole?.rank).toBeNull();
    expect(can(ownerWithRole, "manage_owners")).toBe(true);

    const listed = await listMemberships(f.db, f.owner.id);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.roleIds).toEqual([tagRole.id]);
    expect(listed[0]?.rank).toBeNull();
    expect(can(listed[0], "manage_owners")).toBe(true);
  });

  test("aggregates keys, lowest custom position rank, and roleIds across multiple custom roles", async () => {
    const f = await openFixture();
    const plain = await addMember(f.db, f.org.id, "member", "plain");
    const multi = await addMember(f.db, f.org.id, "member", "multi");
    const r1 = await createRole(f.db, f.owner.id, f.org.id, { name: "Ops", permissions: ["manage_routines"] });
    const r2 = await createRole(f.db, f.owner.id, f.org.id, {
      name: "Finance",
      permissions: ["view_usage", "manage_billing"],
    });
    await setMemberRoles(f.db, f.owner.id, f.org.id, multi.id, [r1.id, r2.id]);

    const plainM = await getMembership(f.db, plain.id, f.org.id);
    expect(plainM?.rank).toBeNull();
    expect(plainM?.roleIds).toEqual([]);
    expect(can(plainM, "post")).toBe(true);
    expect(can(plainM, "view_usage")).toBe(false);

    const multiM = await getMembership(f.db, multi.id, f.org.id);
    expect(multiM?.rank).toBe(Math.min(r1.position, r2.position));
    expect([...(multiM?.roleIds ?? [])].sort()).toEqual([r1.id, r2.id].sort());
    expect(can(multiM, "post")).toBe(true);
    expect(can(multiM, "manage_routines")).toBe(true);
    expect(can(multiM, "view_usage")).toBe(true);
    expect(can(multiM, "manage_billing")).toBe(true);
    expect(can(multiM, "manage_owners")).toBe(false);

    const [listedMulti] = await listMemberships(f.db, multi.id);
    expect(listedMulti?.rank).toBe(multiM?.rank);
    expect([...(listedMulti?.roleIds ?? [])].sort()).toEqual([r1.id, r2.id].sort());
    expect([...(listedMulti?.permissions ?? [])].sort()).toEqual([...(multiM?.permissions ?? [])].sort());
  });
});

describe("cross-seeding caches.standing from membership reads", () => {
  test("getMembership and listMemberships seed caches.standing so orgStanding avoids extra queries", async () => {
    const f = await openFixture();
    const { organization: secondOrg } = await createOrganization(f.db, f.owner.id, { name: "Second" });
    enableCaches(true);
    clearCaches();

    const gmStmts = await statementsDuring(() => getMembership(f.db, f.owner.id, f.org.id));
    expect(gmStmts).toHaveLength(1);
    const standingAfterGm = await statementsDuring(async () => {
      const s = await orgStanding(f.db, f.org.id);
      expect(s.state).toBe("active");
      await assertCanWork(f.db, f.org.id);
    });
    expect(standingAfterGm).toHaveLength(0);

    clearCaches();
    const lmStmts = await statementsDuring(() => listMemberships(f.db, f.owner.id));
    expect(lmStmts).toHaveLength(1);
    const standingAfterLm = await statementsDuring(async () => {
      expect((await orgStanding(f.db, f.org.id)).state).toBe("active");
      expect((await orgStanding(f.db, secondOrg.id)).state).toBe("active");
    });
    expect(standingAfterLm).toHaveLength(0);

    // Standing writes still invalidate both caches immediately.
    await setOrgStanding({ db: f.db, pubsub: f.pubsub }, f.org.id, {
      state: "hold",
      reason: "review",
      notice: "shown",
    });
    expect(caches.standing.get(`${f.org.id}:`)).toBeUndefined();
    expect(caches.membership.get(`${f.org.id}:${f.owner.id}`)).toBeUndefined();
    expect((await orgStanding(f.db, f.org.id)).state).toBe("hold");
  });

  test("a rolled-back transaction membership read does not seed caches.standing", async () => {
    const f = await openFixture();
    enableCaches(true);
    clearCaches();

    await f.db
      .transaction(async (tx) => {
        await tx
          .update(schema.organizations)
          .set({ standing: "hold", standingReason: "tx-only" })
          .where(sql`${schema.organizations.id} = ${f.org.id}::uuid`);
        const m = await getMembership(tx, f.owner.id, f.org.id);
        expect(m?.standing?.state).toBe("hold");
        tx.rollback();
      })
      .catch(() => {});

    expect(caches.standing.get(`${f.org.id}:`)).toBeUndefined();
    expect((await orgStanding(f.db, f.org.id)).state).toBe("active");
  });
});

describe("auditSigningKey singleflight cache", () => {
  test("caches resolved signing key per database handle with singleflight and no error poisoning", async () => {
    const f = await openFixture();
    const goodWrapper = createLocalKeyWrapper(SECRET);
    const badWrapper = createLocalKeyWrapper("different-secret-that-cannot-open-sealed-keys-0123456789");
    const goodKeys = { keyWrapper: goodWrapper, keyWrappers: [goodWrapper] };

    // First concurrent burst coalesces into one creation & returns identical key object.
    const [k1, k2, k3] = await Promise.all([
      auditSigningKey(f.db, goodKeys),
      auditSigningKey(f.db, goodKeys),
      auditSigningKey(f.db, goodKeys),
    ]);
    expect(k1).toBe(k2);
    expect(k2).toBe(k3);

    // Subsequent calls execute 0 SQL queries and return the same cached instance.
    const repeatedStmts = await statementsDuring(async () => {
      for (let i = 0; i < 10; i++) {
        const again = await auditSigningKey(f.db, goodKeys);
        expect(again).toBe(k1);
      }
    });
    expect(repeatedStmts).toHaveLength(0);

    // Separate database handle gets its own isolated cache entry, and a transient decryption error does not poison it.
    const f2 = await openFixture();
    await auditSigningKey(f2.db, goodKeys);
    const proxyDb = new Proxy(f2.db, {});
    await expect(auditSigningKey(proxyDb, { keyWrapper: badWrapper, keyWrappers: [badWrapper] })).rejects.toThrow();
    const recovered = await auditSigningKey(proxyDb, goodKeys);
    expect(recovered.keyId).toBe((await auditSigningKey(f2.db, goodKeys)).keyId);
  });
});
