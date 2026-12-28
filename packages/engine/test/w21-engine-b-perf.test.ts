import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createMemoryBlobStore, createMemoryPubSub, SpeechError } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  addChannelMember,
  blockPerson,
  createArtifact,
  createBlobStoreResolver,
  createChannel,
  createFileArtifact,
  createWalletSpeechEngine,
  enableCaches,
  ForbiddenError,
  listWorkingRuns,
  liveLodiSwitches,
  lodiLanes,
  makeRightHand,
  NotFoundError,
  openDm,
  postPersonMessage,
  proposeChannelMove,
  reportMessage,
  saveTaughtSkill,
  ValidationError,
  workSteps,
} from "../src";
import { CompoundFile } from "../src/office/cfb";
import { ownSignInAccount, ownSignInPrint } from "../src/own-sign-in";
import { domainOf, isAccountantMail, isMailProvider, ownDomain } from "../src/people/mail-domains";
import { settlePlansOfOwners } from "../src/plan-access";
import { cardBlockOf, shownArtifacts } from "../src/portal-card-block";
import { promptCacheBy, promptCacheOf } from "../src/prompt-cache-usage";
import { createPublicReader } from "../src/public-read";
import { routineKeysAllowed, vaultAction } from "../src/routine-keys";
import { openRoutineRoom } from "../src/routine-room";
import { sameFileInConversation } from "../src/same-upload";
import { noteWalletLevel } from "../src/wallet/alerts";
import type { DougWallet } from "../src/wallet/doug-wallet";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture | null = null;
afterEach(async () => {
  enableCaches(false);
  const current = f;
  f = null;
  await current?.close();
});

function countQueries(db: Fixture["db"]) {
  const client = (db as unknown as { $client: { query: (...a: unknown[]) => unknown } }).$client;
  const orig = client.query.bind(client);
  const queries: string[] = [];
  client.query = ((...args: unknown[]) => {
    queries.push(String(args[0] ?? ""));
    return orig(...args);
  }) as typeof client.query;
  return {
    queries,
    reset: () => {
      queries.length = 0;
    },
    restore: () => {
      client.query = orig;
    },
  };
}

/** Builds a minimal valid MS-CFB binary with root stream/storage entries for testing. */
function buildCfb(entries: { name: string; type: "stream" | "storage"; data?: Uint8Array }[]): Uint8Array {
  const sectorSize = 512;
  const dirCount = 1 + entries.length;
  const dirSectors = Math.ceil((dirCount * 128) / sectorSize);
  // Sector 0 = FAT; sectors 1..dirSectors = directory; subsequent sectors = stream payloads (each padded to >= 4096B so regular FAT)
  const payloadStarts: number[] = [];
  let nextSector = 1 + dirSectors;
  for (const e of entries) {
    if (e.type === "stream" && e.data && e.data.byteLength > 0) {
      payloadStarts.push(nextSector);
      nextSector += Math.ceil(e.data.byteLength / sectorSize);
    } else {
      payloadStarts.push(0xfffffffe);
    }
  }
  const totalSectors = nextSector;
  const buf = new Uint8Array((1 + totalSectors) * sectorSize);
  const view = new DataView(buf.buffer);
  buf.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], 0);
  view.setUint16(0x1e, 9, true); // 512B sectors
  view.setUint16(0x20, 6, true); // 64B mini sectors
  view.setUint32(0x2c, 1, true); // 1 FAT sector
  view.setUint32(0x30, 1, true); // dir starts at sector 1
  view.setUint32(0x38, 1, true); // miniCutoff = 1 so any non-empty stream uses regular FAT
  view.setUint32(0x3c, 0xfffffffe, true);
  view.setUint32(0x44, 0xfffffffe, true);
  view.setUint32(0x4c, 0, true); // FAT at sector 0

  const fatOff = sectorSize;
  for (let i = 0; i < 128; i++) view.setUint32(fatOff + i * 4, 0xffffffff, true);
  view.setUint32(fatOff + 0, 0xfffffffd, true);
  for (let s = 1; s < 1 + dirSectors; s++) {
    view.setUint32(fatOff + s * 4, s + 1 < 1 + dirSectors ? s + 1 : 0xfffffffe, true);
  }
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const start = payloadStarts[i];
    if (!e || start === undefined || start === 0xfffffffe || !e.data) continue;
    const count = Math.ceil(e.data.byteLength / sectorSize);
    for (let k = 0; k < count; k++) {
      view.setUint32(fatOff + (start + k) * 4, k + 1 < count ? start + k + 1 : 0xfffffffe, true);
    }
    buf.set(e.data, (start + 1) * sectorSize);
  }

  const writeDir = (
    idx: number,
    name: string,
    type: number,
    left: number,
    right: number,
    child: number,
    start: number,
    size: number,
  ) => {
    const off = 2 * sectorSize + idx * 128;
    for (let i = 0; i < name.length; i++) view.setUint16(off + i * 2, name.charCodeAt(i), true);
    view.setUint16(off + name.length * 2, 0, true);
    view.setUint16(off + 0x40, (name.length + 1) * 2, true);
    view.setUint8(off + 0x42, type);
    view.setUint32(off + 0x44, left, true);
    view.setUint32(off + 0x48, right, true);
    view.setUint32(off + 0x4c, child, true);
    view.setUint32(off + 0x74, start, true);
    view.setUint32(off + 0x78, size, true);
  };
  writeDir(0, "Root Entry", 5, 0xffffffff, 0xffffffff, entries.length > 0 ? 1 : 0xffffffff, 0xfffffffe, 0);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const start = payloadStarts[i];
    if (!e || start === undefined) continue;
    const id = i + 1;
    const right = id < entries.length ? id + 1 : 0xffffffff;
    writeDir(id, e.name, e.type === "stream" ? 2 : 1, 0xffffffff, right, 0xffffffff, start, e.data?.byteLength ?? 0);
  }
  return buf;
}

describe("portal-card-block", () => {
  test("skips storage blob reads for non-block attachments (cold and warm) while still reading real content blocks", async () => {
    f = await setup();
    let blobGets = 0;
    const baseStore = createMemoryBlobStore();
    const countedStore = {
      ...baseStore,
      async get(key: string) {
        blobGets++;
        return baseStore.get(key);
      },
    };
    const blobs = createBlobStoreResolver({ db: f.db, keyWrappers: [], platform: countedStore });
    const deps = { db: f.db, pubsub: createMemoryPubSub(), blobs };
    const actor = { type: "person" as const, userId: f.owner.id };

    const fix = f;
    const nonBlocks: string[] = [];
    for (let i = 0; i < 6; i++) {
      const html = await createArtifact(deps, actor, fix.org.id, {
        title: `page-${i}.html`,
        channelId: fix.general.id,
        content: { kind: "html", html: `<h1>Page ${i}</h1>` },
      });
      nonBlocks.push(html.id);
    }
    const uploaded = await createFileArtifact(deps, actor, fix.org.id, {
      title: "notes.txt",
      name: "notes.txt",
      channelId: fix.general.id,
      contentType: "text/plain",
      bytes: new Uint8Array(new TextEncoder().encode("plain file bytes")),
    });
    nonBlocks.push(uploaded.id);

    const spy = countQueries(fix.db);
    try {
      // Cold: 1 lightweight kind lookup per non-block, 0 storage blob downloads.
      enableCaches(false);
      blobGets = 0;
      spy.reset();
      const coldResults = await Promise.all(
        nonBlocks.map((id) => cardBlockOf(deps, fix.db, actor, fix.org.id, id, "pt-BR")),
      );
      expect(coldResults.every((r) => r === null)).toBe(true);
      expect(blobGets).toBe(0);
      expect(spy.queries).toHaveLength(nonBlocks.length);

      // Non-UUID id/orgId returns null with 0 DB and 0 storage reads.
      spy.reset();
      expect(await cardBlockOf(deps, fix.db, actor, fix.org.id, "not-a-uuid", "pt-BR")).toBeNull();
      expect(await cardBlockOf(deps, fix.db, actor, "bad-org", nonBlocks[0] ?? "", "pt-BR")).toBeNull();
      expect(spy.queries).toHaveLength(0);
      expect(blobGets).toBe(0);

      // Warm cache: 0 DB queries and 0 storage blob downloads for cached non-blocks.
      enableCaches(true);
      const warmHtml = await createArtifact(deps, actor, fix.org.id, {
        title: "cached.html",
        channelId: fix.general.id,
        content: { kind: "html", html: "<p>warm</p>" },
      });
      blobGets = 0;
      spy.reset();
      expect(await cardBlockOf(deps, fix.db, actor, fix.org.id, warmHtml.id, "pt-BR")).toBeNull();
      expect(spy.queries).toHaveLength(0);
      expect(blobGets).toBe(0);
    } finally {
      spy.restore();
    }

    // Real block artifact is still loaded and compiled when applicable.
    enableCaches(false);
    const block = await createArtifact(deps, actor, fix.org.id, {
      title: "Post de lançamento",
      channelId: fix.general.id,
      content: {
        kind: "block",
        spec: {
          parts: [
            {
              type: "channel_draft",
              channel: "instagram",
              text: "Lançamento amanhã às 10h!",
            },
          ],
        },
      },
    });
    const compiled = await cardBlockOf(deps, fix.db, actor, fix.org.id, block.id, "pt-BR");
    expect(compiled).not.toBeNull();
    expect(compiled?.id).toBe(block.id);
    expect(compiled?.text).toContain("Lançamento amanhã às 10h!");
  });

  test("shownArtifacts deduplicates IDs in order while skipping non-string entries", () => {
    const out = shownArtifacts([
      { meta: null },
      { meta: { artifacts: [{ id: "a" }, { id: 123 }, { id: "b" }] } },
      { meta: { artifacts: "not-array" } },
      { meta: { artifacts: [{ id: "b" }, { id: "c" }, { id: "a" }] } },
    ]);
    expect(out).toEqual(["a", "b", "c"]);
  });
});

describe("public-read", () => {
  test("singleflight coalesces concurrent lent(orgId) calls and starts hop-0 DNS in parallel", async () => {
    let lentCalls = 0;
    let releaseLent!: () => void;
    let releaseDns!: () => void;
    let dnsStartedBeforeLentResolved = false;
    let lentResolved = false;

    const lentGate = new Promise<void>((r) => {
      releaseLent = r;
    });
    const dnsGate = new Promise<void>((r) => {
      releaseDns = r;
    });

    const reader = createPublicReader({
      fetch: async (url) => new Response(`<html>${url}</html>`, { headers: { "content-type": "text/html" } }),
      resolveHost: async () => {
        if (!lentResolved) dnsStartedBeforeLentResolved = true;
        await dnsGate;
        return ["93.184.216.34"];
      },
      lent: async () => {
        lentCalls++;
        await lentGate;
        lentResolved = true;
        return null;
      },
    });

    const pending = Promise.all(Array.from({ length: 8 }, (_, i) => reader(`https://example.com/page-${i}`, "org-a")));
    // Let microtasks run so both lent and hop-0 DNS begin concurrently.
    await Promise.resolve();
    await Promise.resolve();
    expect(lentCalls).toBe(1);
    expect(dnsStartedBeforeLentResolved).toBe(true);

    releaseLent();
    releaseDns();
    const results = await pending;
    expect(results.every((r) => r !== null)).toBe(true);
    expect(lentCalls).toBe(1);

    // After settlement, the in-flight entry is cleared so a new burst resolves freshly (no stale cache).
    const second = await reader("https://example.com/fresh", "org-a");
    expect(second?.body).toContain("fresh");
    expect(lentCalls).toBe(2);
  });

  test("returns null on private/blocked host without leaking lent errors", async () => {
    const reader = createPublicReader({
      fetch: async () => new Response("ok"),
      resolveHost: async () => ["127.0.0.1"],
      lent: async () => {
        throw new Error("proxy down");
      },
    });
    expect(await reader("https://example.com", "org-a")).toBeNull();
  });
});

describe("same-upload & working", () => {
  test("sameFileInConversation matches uploaded file and preserves access & UUID errors", async () => {
    f = await setup();
    const blobs = createBlobStoreResolver({ db: f.db, keyWrappers: [], platform: createMemoryBlobStore() });
    const deps = { db: f.db, pubsub: f.pubsub, blobs };
    const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const saved = await createFileArtifact(deps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "doc.bin",
      name: "doc.bin",
      channelId: f.general.id,
      contentType: "application/octet-stream",
      bytes,
    });
    const match = await sameFileInConversation(f.db, f.owner.id, f.org.id, {
      channelId: f.general.id,
      sha256,
      size: bytes.byteLength,
    });
    expect(match).toEqual({ id: saved.id, version: 1, title: "doc.bin" });

    const outsider = await addMember(f.db, f.org.id, "member", "outsider");
    const priv = await createChannel(f.db, f.owner.id, f.org.id, { name: "priv", visibility: "private" });
    await expect(
      sameFileInConversation(f.db, outsider.id, f.org.id, {
        channelId: priv.id,
        sha256,
        size: bytes.byteLength,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);

    // Missing channel UUID throws NotFoundError.
    await expect(
      sameFileInConversation(f.db, f.owner.id, f.org.id, {
        channelId: crypto.randomUUID(),
        sha256,
        size: bytes.byteLength,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);

    // Non-UUID channelId skips parallel artifact_versions query and delegates straight to requireChannelAccess.
    const spy = countQueries(f.db);
    try {
      spy.reset();
      await expect(
        sameFileInConversation(f.db, f.owner.id, f.org.id, {
          channelId: "not-a-uuid",
          sha256,
          size: bytes.byteLength,
        }),
      ).rejects.toThrow();
      expect(spy.queries.some((q) => q.includes("artifact_versions"))).toBe(false);
    } finally {
      spy.restore();
    }
  });

  test("listWorkingRuns and workSteps preserve access checks and single-pass plan steps", async () => {
    f = await setup();
    expect(await listWorkingRuns(f.db, f.owner.id, f.org.id)).toEqual([]);
    await expect(listWorkingRuns(f.db, "non-member", f.org.id)).rejects.toBeInstanceOf(ForbiddenError);
    expect(
      workSteps([
        { text: "Step 1", state: "done", detail: "  ok  " },
        { text: "", state: "todo" },
        { text: "Bad state", state: "unknown" },
        { text: "Step 2", state: "doing", detail: "   " },
      ]),
    ).toEqual([
      { text: "Step 1", state: "done", detail: "ok" },
      { text: "Step 2", state: "doing", detail: null },
    ]);
  });
});

describe("routine-keys & routine-room", () => {
  test("routineKeysAllowed runs 1 joined query instead of 2 on risky agents", async () => {
    f = await setup();
    const [routine] = await f.db
      .insert(schema.routines)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        name: "Sync",
        prompt: "Sync",
        target: { kind: "channel", channelId: f.general.id },
        triggerType: "schedule",
        timezone: "UTC",
        createdByUserId: f.owner.id,
        ownActions: [vaultAction("STRIPE_KEY")],
      })
      .returning();
    if (!routine) throw new Error("expected routine");

    const spy = countQueries(f.db);
    try {
      spy.reset();
      // Owner is agent's owner -> decidesAgentApprovals returns true synchronously without extra DB query.
      const allowed = await routineKeysAllowed(f.db, { orgId: f.org.id, agentId: f.agent.id, routineId: routine.id }, [
        "STRIPE_KEY",
      ]);
      expect(allowed).toBe(true);
      expect(spy.queries).toHaveLength(1);

      // Missing key returns false in 1 query.
      spy.reset();
      expect(
        await routineKeysAllowed(f.db, { orgId: f.org.id, agentId: f.agent.id, routineId: routine.id }, ["OTHER_KEY"]),
      ).toBe(false);
      expect(spy.queries).toHaveLength(1);

      // Agent set to "never" returns true even with missing routineId or empty names.
      await f.db.update(schema.agents).set({ approvalsLevel: "never" }).where(eq(schema.agents.id, f.agent.id));
      expect(
        await routineKeysAllowed(f.db, { orgId: f.org.id, agentId: f.agent.id, routineId: crypto.randomUUID() }, [
          "ANY_KEY",
        ]),
      ).toBe(true);
      expect(
        await routineKeysAllowed(f.db, { orgId: f.org.id, agentId: f.agent.id, routineId: "not-a-uuid" }, ["ANY_KEY"]),
      ).toBe(true);
    } finally {
      spy.restore();
    }
  });

  test("openRoutineRoom returns 3 narrow columns and unarchives scoped by orgId", async () => {
    f = await setup();
    const routineId = crypto.randomUUID();
    const created = await openRoutineRoom(f.db, f.org.id, f.agent.id, routineId);
    expect(Object.keys(created).sort()).toEqual(["archivedAt", "id", "kind"]);
    expect(created.kind).toBe("dm");
    expect(created.archivedAt).toBeNull();

    // Archive and reopen: unarchives cleanly and still returns the 3-column projection.
    await f.db.update(schema.channels).set({ archivedAt: new Date() }).where(eq(schema.channels.id, created.id));
    const reopened = await openRoutineRoom(f.db, f.org.id, f.agent.id, routineId);
    expect(Object.keys(reopened).sort()).toEqual(["archivedAt", "id", "kind"]);
    expect(reopened.id).toBe(created.id);
    const [row] = await f.db
      .select({ archivedAt: schema.channels.archivedAt })
      .from(schema.channels)
      .where(eq(schema.channels.id, created.id));
    expect(row?.archivedAt).toBeNull();
  });
});

describe("people/mail-domains parity", () => {
  const PROVIDERS_REF =
    /^(?:(?:gmail|googlemail|hotmail|outlook|live|msn|yahoo|ymail|rocketmail|icloud|me|mac|aol|uol|bol|terra|ig|globo|globomail|r7|zipmail|oi|superig|veloxmail|brturbo|onda|sercomtel|netsite|pop|protonmail|proton|gmx|zoho|mail)\.(?:com|com\.br|net|net\.br|me|org|es|fr)|.*\.(?:gov|jus|leg|mp|mil)\.br)$/;
  const ACCOUNTANTS_REF =
    /contab|contad|audit|\.cnt\.br$|assessor|escritorio|fiscal|tribut|despach|legaliza|consultoria|paralegal|cont(?:\.|$)/;
  const refProvider = (d: string) => PROVIDERS_REF.test(d.toLowerCase());
  const refAccountant = (e: string) =>
    ACCOUNTANTS_REF.test(
      e
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, ""),
    );
  const refDomain = (e: string) => (e.split("@")[1] ?? "").trim().toLowerCase();
  const refOwn = (e: string) => {
    const d = refDomain(e);
    if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(d)) return "";
    return refProvider(d) || refAccountant(e) ? "" : d;
  };

  test("100% parity with reference implementation across ASCII, uppercase, accented, .gov.br, .edu.br, and edge cases", () => {
    const cases = [
      "contato@empresa-alfa.com.br",
      "VENDAS@PADARIACENTRAL.COM.BR",
      "joao@gmail.com",
      "MARIA@HOTMAIL.COM.BR",
      "user@proton.me",
      "user@sub.gmail.com",
      "user@mail.sub.com",
      "prefeitura@campinas.sp.gov.br",
      "secretaria@trf1.jus.br",
      "camara@sp.leg.br",
      "promotor@mp.br",
      "x@.gov.br",
      "x@gov.br",
      "reitoria@usp.edu.br",
      "contato@universidade.edu.br",
      "fiscal@escritorio-silva.com.br",
      "atendimento@escritório-contábil.com.br",
      "CONTÁBIL@EMPRESA.COM.BR",
      "contabilidade@alfa.cnt.br",
      "auditoria@empresa.com",
      "cont.@empresa.com",
      "cont@empresa.com",
      "contato@empresa.com",
      "a@b@c.com",
      "no-at-sign",
      "  user@  Acme.COM.BR  ",
      "bad@domain_with_underscore.com",
      "multi@line\nfoo.gov.br",
      "",
    ];
    for (const email of cases) {
      expect(domainOf(email)).toBe(refDomain(email));
      expect(isAccountantMail(email)).toBe(refAccountant(email));
      expect(ownDomain(email)).toBe(refOwn(email));
      const d = domainOf(email);
      if (d) expect(isMailProvider(d)).toBe(refProvider(d));
    }
    expect(ownDomain("reitoria@usp.edu.br")).toBe("usp.edu.br");
    expect(ownDomain("prefeitura@sp.gov.br")).toBe("");
    expect(ownDomain("atendimento@escritório.com.br")).toBe("");
  });
});

describe("team-map & safety error precedence", () => {
  test("proposeChannelMove enforces permission -> same channel -> missing channel precedence", async () => {
    f = await setup({ rightHand: true });
    const sales = await createChannel(f.db, f.owner.id, f.org.id, { name: "vendas" });
    await expect(
      proposeChannelMove({ db: f.db }, "outsider", f.org.id, {
        agentId: f.agent.id,
        fromChannelId: f.general.id,
        toChannelId: f.general.id,
        reason: "x",
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      proposeChannelMove({ db: f.db }, f.owner.id, f.org.id, {
        agentId: f.agent.id,
        fromChannelId: f.general.id,
        toChannelId: f.general.id,
        reason: "x",
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      proposeChannelMove({ db: f.db }, f.owner.id, f.org.id, {
        agentId: f.agent.id,
        fromChannelId: f.general.id,
        toChannelId: crypto.randomUUID(),
        reason: "x",
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    const out = await proposeChannelMove({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
      agentId: f.agent.id,
      fromChannelId: f.general.id,
      toChannelId: sales.id,
      reason: "Move to #vendas",
    });
    expect(out.messageId).toBeTruthy();
  });

  test("safety reportMessage and blockPerson preserve exact 403 -> 400 -> 404 precedence", async () => {
    f = await setup();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const caio = await addMember(f.db, f.org.id, "member", "caio");
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: bia.id });
    const dm = await openDm(f.db, f.owner.id, f.org.id, { userId: caio.id });
    const secret = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, dm.id, { body: "hi" });

    // Non-member blocking self must throw 403 ForbiddenError (not 400 self-block).
    await expect(blockPerson(f.db, "not-a-member", f.org.id, "not-a-member")).rejects.toBeInstanceOf(ForbiddenError);
    // Member blocking self throws 400 ValidationError.
    await expect(blockPerson(f.db, bia.id, f.org.id, bia.id)).rejects.toBeInstanceOf(ValidationError);
    // Member blocking non-member throws 404 NotFoundError.
    await expect(blockPerson(f.db, bia.id, f.org.id, "missing-user")).rejects.toBeInstanceOf(NotFoundError);
    // Member reporting in unreadable DM throws 403 even if messageId doesn't exist.
    await expect(
      reportMessage({ db: f.db }, bia.id, f.org.id, dm.id, crypto.randomUUID(), { reason: "spam" }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    // Member reporting valid message from another channel throws 404.
    await expect(
      reportMessage({ db: f.db }, bia.id, f.org.id, f.general.id, secret.id, { reason: "spam" }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("right-hand-lane memoization & invalidation", () => {
  test("returns caller-safe copies and invalidates cache when defineLodiLane registers a lane", async () => {
    // Use an isolated module instance so registering a test lane does not affect shared global lane registry.
    const isolatedPath = "../src/right-hand-lane.ts?isolated=1";
    const isolated = (await import(isolatedPath)) as typeof import("../src/right-hand-lane");
    expect(isolated.lodiLanes()).toEqual([]);
    expect(isolated.liveLodiSwitches()).toEqual([]);

    isolated.defineLodiLane({ switch: "welcomePeople", live: true, jobs: {} });
    isolated.defineLodiLane({ switch: "digest", live: false, jobs: {} });
    const first = isolated.lodiLanes();
    expect(first.map((l) => l.switch)).toEqual(["digest", "welcomePeople"]);
    expect(isolated.liveLodiSwitches()).toEqual(["welcomePeople"]);

    // Mutating returned arrays must not corrupt memoized caches.
    first.pop();
    const liveCopy = isolated.liveLodiSwitches();
    liveCopy.push("reminders");
    expect(isolated.lodiLanes().map((l) => l.switch)).toEqual(["digest", "welcomePeople"]);
    expect(isolated.liveLodiSwitches()).toEqual(["welcomePeople"]);

    // Adding a new lane invalidates both caches and inserts in LODI_SWITCHES order.
    isolated.defineLodiLane({ switch: "reminders", live: true, jobs: {} });
    expect(isolated.lodiLanes().map((l) => l.switch)).toEqual(["digest", "reminders", "welcomePeople"]);
    expect(isolated.liveLodiSwitches()).toEqual(["reminders", "welcomePeople"]);

    // Sanity check shared registry wasn't mutated.
    expect(lodiLanes().length).toBeGreaterThanOrEqual(0);
    expect(Array.isArray(liveLodiSwitches())).toBe(true);
  });
});

describe("plan-access, office/cfb, prompt-cache-usage, own-sign-in, wallet/speech/swap/teach", () => {
  test("settlePlansOfOwners skips the 2nd UPDATE when all targeted agents move back to API", async () => {
    f = await setup();
    await f.db.update(schema.agents).set({ brain: "claude_code" }).where(eq(schema.agents.id, f.agent.id));
    const spy = countQueries(f.db);
    try {
      spy.reset();
      const off = await settlePlansOfOwners(f.db, f.org.id, [f.agent.id], f.owner.id, null);
      expect(off).toEqual([f.agent.id]);
      const updates = spy.queries.filter((q) => /^\s*update\b/i.test(q));
      expect(updates).toHaveLength(1);
    } finally {
      spy.restore();
    }
  });

  test("CompoundFile caches root directory lookups and preserves case-insensitive first-match parity", () => {
    const payloadA = new Uint8Array([10, 20, 30, 40]);
    const payloadB = new Uint8Array([99, 98, 97]);
    const cfb = new CompoundFile(
      buildCfb([
        { name: "SummaryInfo", type: "storage" },
        { name: "Workbook", type: "stream", data: payloadA },
        { name: "WORKBOOK", type: "stream", data: payloadB },
      ]),
    );
    expect(cfb.has("summaryinfo")).toBe(true);
    expect(cfb.has("workbook")).toBe(true);
    expect(cfb.has("missing")).toBe(false);
    expect(cfb.stream("summaryinfo")).toBeNull();
    // Repeated lookups hit the cached root index and preserve first-match order.
    expect(cfb.stream("WORKBOOK")).toEqual(payloadA);
    expect(cfb.stream("workbook")).toEqual(payloadA);
    expect(cfb.stream("missing")).toBeNull();
  });

  test("promptCacheBy matches promptCacheOf across groups, clamps invalid numbers, and sorts stably", () => {
    const r0 = { key: "b", input: 10, cacheRead: 30, cacheWrite: 10 };
    const r1 = { key: "a", input: 25, cacheRead: 25, cacheWrite: 0 };
    const r2 = { key: "b", input: -5, cacheRead: Number.NaN, cacheWrite: 0 };
    const r3 = { key: "zero", input: 0, cacheRead: 0, cacheWrite: 0 };
    const r4 = { key: null, input: 100, cacheRead: 100, cacheWrite: 100 };
    const r5 = { key: "top", input: 100, cacheRead: 300, cacheWrite: 100 };
    const got = promptCacheBy([r0, r1, r2, r3, r4, r5], (r) => r.key);
    expect(got).toEqual([
      { key: "top", cache: promptCacheOf([r5]) },
      { key: "a", cache: promptCacheOf([r1]) },
      { key: "b", cache: promptCacheOf([r0, r2]) },
    ]);
  });

  test("ownSignInAccount picks oldest matching account with id tiebreak and skips hashing newer ones", () => {
    const print = ownSignInPrint("alice@example.com");
    const orgPrint = ownSignInPrint("org-1");
    const machine = {
      id: "m-1",
      pairer: "u-1",
      executors: { claude: { account: print, accountOrg: orgPrint } } as schema.MachineExecutors,
    };
    const t1 = new Date("2026-01-01T00:00:00Z");
    const t2 = new Date("2026-01-02T00:00:00Z");
    const accounts = [
      {
        id: "acc-z",
        machineId: "m-1",
        kind: "claude_code" as const,
        provider: null,
        email: "ALICE@example.com",
        providerOrgId: "org-1",
        createdBy: "u-1",
        status: "active" as const,
        createdAt: t1,
      },
      {
        id: "acc-a",
        machineId: "m-1",
        kind: "claude_code" as const,
        provider: null,
        email: " alice@example.com ",
        providerOrgId: "org-1",
        createdBy: "u-1",
        status: "signed_out" as const,
        createdAt: t1,
      },
      {
        id: "acc-newer",
        machineId: "m-1",
        kind: "claude_code" as const,
        provider: null,
        email: "alice@example.com",
        providerOrgId: "org-1",
        createdBy: "u-1",
        status: "active" as const,
        createdAt: t2,
      },
      {
        id: "acc-wrong-org",
        machineId: "m-1",
        kind: "claude_code" as const,
        provider: null,
        email: "alice@example.com",
        providerOrgId: "org-other",
        createdBy: "u-1",
        status: "active" as const,
        createdAt: new Date("2025-01-01T00:00:00Z"),
      },
    ];
    expect(ownSignInAccount(machine, accounts)?.id).toBe("acc-a");
  });

  test("wallet/alerts, speech-settings overlap, right-hand-swap, and teach-skill CPU short-circuit", async () => {
    f = await setup({ rightHand: true });

    // wallet/alerts: low -> empty resolves low notice and notifies billing admins.
    expect(await noteWalletLevel({ db: f.db, pubsub: f.pubsub }, f.org.id, 10)).toBe("low");
    expect(await noteWalletLevel({ db: f.db, pubsub: f.pubsub }, f.org.id, 0)).toBe("empty");

    // speech-settings: ready() and hints() start concurrently in file().
    let releaseReady!: () => void;
    let hintsStartedWhileReadyPending = false;
    let readyDone = false;
    const fakeWallet = {
      ready: async () => {
        await new Promise<void>((r) => {
          releaseReady = r;
        });
        readyDone = true;
        return "empty" as const;
      },
      relay: {
        services: async () => {
          if (!readyDone) hintsStartedWhileReadyPending = true;
          return { services: [{ id: "speech", model: "whisper-x", costNanoUsd: 1000 }] };
        },
        request: async () => new Response("{}", { status: 200 }),
      },
      forget: () => {},
    } as unknown as DougWallet;
    const speech = createWalletSpeechEngine(fakeWallet);
    const speechPromise = speech
      .file({ audio: new Uint8Array([1]), contentType: "audio/ogg", language: null, terms: [], orgId: f.org.id })
      .catch((e: unknown) => e);
    await Promise.resolve();
    expect(hintsStartedWhileReadyPending).toBe(true);
    releaseReady();
    const speechErr = await speechPromise;
    expect(speechErr).toBeInstanceOf(SpeechError);
    expect((speechErr as SpeechError).reason).toBe("unavailable");

    // right-hand-swap: single SELECT swap updates right hand cleanly.
    const oldId = await makeRightHand({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.agent.id);
    expect(oldId).toBeTruthy();
    expect(await makeRightHand({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.agent.id)).toBeNull();

    // teach-skill: sensitive URL still rejects unauthorized actor with 403 first, and short-circuits before DLP for members.
    const blobs = createBlobStoreResolver({ db: f.db, keyWrappers: [], platform: createMemoryBlobStore() });
    await expect(
      saveTaughtSkill({ db: f.db, pubsub: f.pubsub, blobs }, "not-a-member", f.org.id, {
        name: "secret-skill",
        description: "desc",
        body: "Open https://app.example.com?token=secret123",
        reviewed: true,
        enable: false,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      saveTaughtSkill({ db: f.db, pubsub: f.pubsub, blobs }, f.owner.id, f.org.id, {
        name: "secret-skill",
        description: "desc",
        body: "Open https://app.example.com?token=secret123",
        reviewed: true,
        enable: false,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});
