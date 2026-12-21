import { afterEach, describe, expect, test } from "bun:test";
import { createCipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { gzipSync } from "node:zlib";
import { CLEANING_VERSION, contentDigest, type ImageRules, takeTexts } from "../scripts/doug-team-image";
import { parseSealArgs, sealFile, verifyFile } from "../scripts/doug-team-seal";
import {
  assertNoHouseMaterialLeak,
  copiesHouseMaterial,
  houseSkillFileBody,
  houseSkillFiles,
} from "../src/doug-team/protected";
import {
  generateCraftKeyPair,
  isSealedBundle,
  normalizeCraftKey,
  openHouseBundle,
  SEALED_MAGIC,
  SEALED_MAGIC_V2,
  SEALED_VERSION_V2,
  SealedBundleError,
  sealedBundleVersion,
  sealHouseBundle,
  unwrapCraftKeyFromRelay,
  wrapCraftKeyForClient,
} from "../src/doug-team/sealed-bundle";
import { type DougTeamTexts, setDougTeamTexts, textsOfBundle } from "../src/doug-team/texts";
import {
  dougTeamTextsSource,
  loadDougTeamTexts,
  SealedTextsNeedKeyError,
  SHIPPED_DOUG_TEAM_TEXTS_ENC,
  textsOfFolder,
} from "../src/doug-team/texts-load";
import { TEST_DOUG_TEAM_TEXTS } from "./doug-team-texts";

/*
 * The Doug team's texts sealed (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md): the envelope, a skill's
 * other files served from memory and fingerprinted, the boot's loader, the image's build and the source offered. The
 * texts are the tests' stand-ins, never the real ones.
 */

const root = resolve(import.meta.dir, "../../..");
const temp = () => mkdtempSync(join(tmpdir(), "doug-sealed-"));
const HEX_KEY = "a".repeat(64);
const SECRET_LINE = "segredo marcado do teste que nunca aparece numa mensagem de erro";

const small: DougTeamTexts = {
  agents: { ana: `# ANA\n\n${SECRET_LINE}` },
  skills: { uma: "passos da skill" },
  skillFiles: { uma: { "references/tom.md": "o tom da casa", "exemplos/um.txt": "um exemplo" } },
};

afterEach(() => setDougTeamTexts(textsOfBundle(TEST_DOUG_TEAM_TEXTS)));

describe("the sealed envelope", () => {
  test("seals and opens back the same texts, with any form of key", () => {
    for (const key of [
      HEX_KEY,
      "uma frase-senha qualquer",
      "c2VncmVkbyBlbSBiYXNlNjQ=",
      randomBytes(32),
      randomBytes(7),
    ]) {
      const sealed = sealHouseBundle(small, key);
      expect(isSealedBundle(sealed)).toBe(true);
      expect(sealedBundleVersion(sealed)).toBe(2);
      expect(sealed.subarray(0, 10).toString("ascii")).toBe(SEALED_MAGIC_V2);
      expect(sealed[10]).toBe(SEALED_VERSION_V2);
      expect(openHouseBundle(sealed, key)).toEqual(textsOfBundle(small));
      // Legacy v1 remains readable and sealable explicitly.
      const v1 = sealHouseBundle(small, key, { version: 1 });
      expect(sealedBundleVersion(v1)).toBe(1);
      expect(v1.subarray(0, 10).toString("ascii")).toBe(SEALED_MAGIC);
      expect(v1[10]).toBe(1);
      expect(openHouseBundle(v1, key)).toEqual(textsOfBundle(small));
    }
  });

  test("never holds the texts readable, and two seals of the same texts differ", () => {
    const a = sealHouseBundle(small, HEX_KEY);
    const b = sealHouseBundle(small, HEX_KEY);
    expect(a.equals(b)).toBe(false);
    expect(a.toString("latin1")).not.toContain("segredo");
    expect(openHouseBundle(b, HEX_KEY)).toEqual(openHouseBundle(a, HEX_KEY));
  });

  test("the key is derived: 32 bytes, the same for the same input, refused when empty", () => {
    expect(normalizeCraftKey(HEX_KEY)).toHaveLength(32);
    expect(normalizeCraftKey(HEX_KEY).equals(normalizeCraftKey(` ${HEX_KEY} `))).toBe(true);
    expect(normalizeCraftKey(HEX_KEY).equals(Buffer.from(HEX_KEY, "hex"))).toBe(false);
    expect(normalizeCraftKey(HEX_KEY).equals(normalizeCraftKey(Buffer.from(HEX_KEY, "hex")))).toBe(true);
    expect(() => normalizeCraftKey("")).toThrow(SealedBundleError);
    expect(() => normalizeCraftKey("   ")).toThrow(SealedBundleError);
    expect(() => normalizeCraftKey(new Uint8Array())).toThrow(SealedBundleError);
    expect(() => sealHouseBundle(small, "")).toThrow(SealedBundleError);
  });

  test("a wrong key, a changed byte anywhere or a cut file fails closed, without quoting it", () => {
    const sealed = sealHouseBundle(small, HEX_KEY);
    const fails = (bytes: Uint8Array, key: string = HEX_KEY) => {
      let caught: unknown;
      try {
        openHouseBundle(bytes, key);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(SealedBundleError);
      expect((caught as Error).message).not.toContain("segredo");
      return (caught as Error).message;
    };
    expect(fails(sealed, "b".repeat(64))).toContain("could not be opened");
    for (const at of [11, 20, 30, sealed.length - 1]) {
      const changed = Buffer.from(sealed);
      changed[at] = (changed[at] as number) ^ 0x01;
      fails(changed);
    }
    const version = Buffer.from(sealed);
    version[10] = 9;
    expect(fails(version)).toContain("version 9");
    const magic = Buffer.from(sealed);
    magic[0] = 0x41;
    expect(fails(magic)).toContain("Not a sealed");
    fails(sealed.subarray(0, 71));
    fails(sealed.subarray(0, sealed.length - 5));
    fails(Buffer.from(SEALED_MAGIC));
    fails(Buffer.from(SEALED_MAGIC_V2));
  });

  test("v2 binding ties a bundle to one installation and X25519 ephemeral key exchange fails closed on mismatch", () => {
    const sealed = sealHouseBundle(small, HEX_KEY, { binding: "installation:inst-a" });
    expect(openHouseBundle(sealed, HEX_KEY, { binding: "installation:inst-a" })).toEqual(textsOfBundle(small));
    expect(() => openHouseBundle(sealed, HEX_KEY)).toThrow(SealedBundleError);
    expect(() => openHouseBundle(sealed, HEX_KEY, { binding: "installation:inst-b" })).toThrow(SealedBundleError);

    const clientA = generateCraftKeyPair();
    const clientB = generateCraftKeyPair();
    const sessionKey = randomBytes(32);
    const wrapped = wrapCraftKeyForClient(sessionKey, clientA.publicKey, "installation:inst-a");
    const unwrapped = unwrapCraftKeyFromRelay(wrapped, clientA, "installation:inst-a");
    expect(unwrapped.equals(sessionKey)).toBe(true);
    // Wrong client private key or wrong installation binding fails closed.
    expect(() => unwrapCraftKeyFromRelay(wrapped, clientB, "installation:inst-a")).toThrow(SealedBundleError);
    expect(() => unwrapCraftKeyFromRelay(wrapped, clientA, "installation:inst-b")).toThrow(SealedBundleError);
  });

  test("a payload that opens but isn't gzip, JSON or a bundle is refused", () => {
    const seal = (plain: Buffer) => {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", normalizeCraftKey(HEX_KEY), iv, { authTagLength: 16 });
      cipher.setAAD(Buffer.from(SEALED_MAGIC));
      const body = Buffer.concat([cipher.update(plain), cipher.final()]);
      return Buffer.concat([Buffer.from(SEALED_MAGIC), Buffer.from([1]), iv, cipher.getAuthTag(), body]);
    };
    expect(() => openHouseBundle(seal(Buffer.from(SECRET_LINE)), HEX_KEY)).toThrow("content is broken");
    expect(() => openHouseBundle(seal(gzipSync(`{ ${SECRET_LINE}`)), HEX_KEY)).toThrow("content is broken");
    expect(() => openHouseBundle(seal(gzipSync(JSON.stringify({ agents: 1 }))), HEX_KEY)).toThrow(
      "not a bundle of the texts",
    );
  });

  test("only bytes that start with the magic read as sealed", () => {
    expect(isSealedBundle(Buffer.from(JSON.stringify(small)))).toBe(false);
    expect(isSealedBundle(new Uint8Array())).toBe(false);
    expect(isSealedBundle(Buffer.from("DOUGCRAFT"))).toBe(false);
    const sealed = sealHouseBundle(small, HEX_KEY);
    expect(isSealedBundle(new Uint8Array(sealed.buffer, sealed.byteOffset, sealed.byteLength))).toBe(true);
  });
});

describe("a skill's other files", () => {
  test("a bundle without them reads as before; unsafe paths and non-text are left out", () => {
    expect(textsOfBundle({ agents: { a: "x" }, skills: { s: "y" } })).toEqual({
      agents: { a: "x" },
      skills: { s: "y" },
    });
    expect("skillFiles" in textsOfBundle({ agents: {}, skills: {}, skillFiles: {} })).toBe(false);
    const read = textsOfBundle({
      agents: {},
      skills: {},
      skillFiles: {
        s: {
          "references/ok.md": "a\r\nb",
          "../fora.md": "no",
          "/abs.md": "no",
          "a//b.md": "no",
          "a\\b.md": "no",
          "./x.md": "no",
          "n.json": 3,
        },
        vazia: { "../x": "no" },
      },
    });
    expect(read.skillFiles).toEqual({ s: { "references/ok.md": "a\nb" } });
    expect(() => textsOfBundle({ agents: {}, skills: {}, skillFiles: [] })).toThrow();
    expect(() => textsOfBundle({ agents: {}, skills: {}, skillFiles: { s: "texto" } })).toThrow();
  });

  test("a folder's references come in by path; a folder without them has no skillFiles", () => {
    const dir = temp();
    try {
      mkdirSync(join(dir, "agents"), { recursive: true });
      mkdirSync(join(dir, "skills/uma/references/fundo"), { recursive: true });
      mkdirSync(join(dir, "skills/uma/scripts"), { recursive: true });
      mkdirSync(join(dir, "skills/duas"), { recursive: true });
      writeFileSync(join(dir, "agents/ana.md"), "---\nhandle: ana\n---\nAs instruções");
      writeFileSync(join(dir, "skills/uma/SKILL.md"), "---\nname: uma\n---\nO corpo");
      writeFileSync(join(dir, "skills/uma/references/tom.md"), "o tom");
      writeFileSync(join(dir, "skills/uma/references/fundo/lista.txt"), "a lista");
      writeFileSync(join(dir, "skills/uma/dados.json"), '{"a":1}');
      writeFileSync(join(dir, "skills/uma/scripts/render.py"), "print('ok')\n");
      writeFileSync(join(dir, "skills/uma/scripts/run.sh"), "echo ok\n");
      writeFileSync(join(dir, "skills/uma/scripts/helper.mjs"), "export const x = 1;\n");
      writeFileSync(join(dir, "skills/uma/imagem.png"), "binário");
      writeFileSync(join(dir, "skills/duas/SKILL.md"), "Duas");
      expect(textsOfFolder(dir)).toEqual({
        agents: { ana: "As instruções" },
        skills: { uma: "O corpo", duas: "Duas" },
        skillFiles: {
          uma: {
            "dados.json": '{"a":1}',
            "references/fundo/lista.txt": "a lista",
            "references/tom.md": "o tom",
            "scripts/helper.mjs": "export const x = 1;\n",
            "scripts/render.py": "print('ok')\n",
            "scripts/run.sh": "echo ok\n",
          },
        },
      });
      rmSync(join(dir, "skills/uma/references"), { recursive: true });
      rmSync(join(dir, "skills/uma/scripts"), { recursive: true });
      rmSync(join(dir, "skills/uma/dados.json"));
      expect(textsOfFolder(dir)).toEqual({
        agents: { ana: "As instruções" },
        skills: { uma: "O corpo", duas: "Duas" },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("served only from memory, and a copy of one is withheld like the rest of the material", () => {
    const words = Array.from({ length: 120 }, (_, i) => `referencia${i}x${(i * 7919) % 1000}`).join(" ");
    const reference = `# Ritmo de corte\n\n${words}.`;
    const base = textsOfBundle(TEST_DOUG_TEAM_TEXTS);
    expect(houseSkillFiles("marca")).toEqual({});
    expect(copiesHouseMaterial(`Aqui está: ${words}`)).toBe(false);

    setDougTeamTexts({ ...base, skillFiles: { marca: { "references/ritmo.md": reference } } });
    expect(houseSkillFiles("marca")).toEqual({ "references/ritmo.md": reference });
    expect(houseSkillFileBody("marca", "references/ritmo.md")).toBe(reference);
    expect(houseSkillFileBody("marca", "references/outro.md")).toBeNull();
    expect(houseSkillFileBody("marca", "toString")).toBeNull();
    expect(houseSkillFileBody(null, "references/ritmo.md")).toBeNull();
    expect(houseSkillFiles(undefined)).toEqual({});
    expect(houseSkillFiles("outra")).toEqual({});

    const copy = `Aqui está o material: ${words.split(" ").slice(10, 50).join(" ")}`;
    expect(copiesHouseMaterial(copy)).toBe(true);
    expect(assertNoHouseMaterialLeak(copy, true)).toEqual({ leaked: true, message: expect.any(String) });
    expect(assertNoHouseMaterialLeak(copy, true).message).not.toContain("referencia");
    expect(assertNoHouseMaterialLeak(copy, false)).toEqual({ leaked: false });
    expect(
      assertNoHouseMaterialLeak("Uma resposta qualquer, longa o bastante para ser lida pelo filtro da casa.", true),
    ).toEqual({ leaked: false });

    // A short ~20-word QA summary or standard script excerpt from an auxiliary skillFile must NOT trigger a false
    // positive, while copying ~20 words of core instructions or a 40+ word auxiliary reference excerpt still does.
    const shortSnippet = `Resumo de QA: ${words.split(" ").slice(10, 30).join(" ")}`;
    expect(copiesHouseMaterial(shortSnippet)).toBe(false);
    const coreWords = base.agents.ana ?? Object.values(base.agents)[0] ?? "";
    const coreCopy = `Copiado: ${coreWords.split(/\s+/).slice(0, 28).join(" ")}`;
    if (coreCopy.length >= 80) expect(copiesHouseMaterial(coreCopy)).toBe(true);

    // Taken away with the texts: nothing is left in memory.
    setDougTeamTexts(base);
    expect(houseSkillFiles("marca")).toEqual({});
    expect(copiesHouseMaterial(copy)).toBe(false);
  });
});

describe("the boot's loader", () => {
  test("the image's sealed file is preferred, and the two-argument form reads as before", () => {
    const dir = temp();
    try {
      const json = join(dir, "doug-team-texts.json");
      const enc = join(dir, "doug-team-texts.enc");
      expect(dougTeamTextsSource(undefined, json, enc)).toBeNull();
      writeFileSync(json, "{}");
      expect(dougTeamTextsSource(undefined, json, enc)).toBe(json);
      expect(dougTeamTextsSource(undefined, json)).toBe(json);
      writeFileSync(enc, sealHouseBundle(small, HEX_KEY));
      expect(dougTeamTextsSource(undefined, json, enc)).toBe(enc);
      expect(dougTeamTextsSource("off", json, enc)).toBeNull();
      expect(dougTeamTextsSource("/elsewhere.json", json, enc)).toBe("/elsewhere.json");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a server without Docker reads the sealed file beside its bundle, after the image's", () => {
    const dir = temp();
    try {
      const json = join(dir, "doug-team-texts.json");
      const enc = join(dir, "doug-team-texts.enc");
      const shipped = join(dir, "server-doug-team-texts.enc");
      expect(dougTeamTextsSource(undefined, json, enc, shipped)).toBeNull();
      writeFileSync(shipped, sealHouseBundle(small, HEX_KEY));
      expect(dougTeamTextsSource(undefined, json, enc, shipped)).toBe(shipped);
      writeFileSync(json, "{}");
      expect(dougTeamTextsSource(undefined, json, enc, shipped)).toBe(shipped);
      writeFileSync(enc, sealHouseBundle(small, HEX_KEY));
      expect(dougTeamTextsSource(undefined, json, enc, shipped)).toBe(enc);
      expect(dougTeamTextsSource("off", json, enc, shipped)).toBeNull();
      expect(dougTeamTextsSource(undefined, json, join(dir, "none.enc"), null)).toBe(json);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the shipped file sits in the native server's folder, beside lib/", () => {
    expect(SHIPPED_DOUG_TEAM_TEXTS_ENC.endsWith(`${sep}doug-team-texts.enc`)).toBe(true);
    expect(SHIPPED_DOUG_TEAM_TEXTS_ENC.startsWith("/usr/local/share/")).toBe(false);
  });

  test("a sealed file opens with the key, else with the relay's unlock, else says what it needs", async () => {
    const dir = temp();
    try {
      const file = join(dir, "texts.enc");
      writeFileSync(file, sealHouseBundle(small, HEX_KEY));
      expect(await loadDougTeamTexts(file, { key: HEX_KEY })).toEqual(textsOfBundle(small));

      let asked = 0;
      const relayUnlock = async () => {
        asked++;
        return HEX_KEY;
      };
      expect(await loadDougTeamTexts(file, { relayUnlock })).toEqual(textsOfBundle(small));
      expect(asked).toBe(1);
      // The key given wins: the relay isn't asked.
      await loadDougTeamTexts(file, { key: HEX_KEY, relayUnlock });
      expect(asked).toBe(1);

      const needs = loadDougTeamTexts(file);
      await expect(needs).rejects.toBeInstanceOf(SealedTextsNeedKeyError);
      await expect(loadDougTeamTexts(file)).rejects.toThrow("DOUG_TEAM_TEXTS_KEY");
      await expect(loadDougTeamTexts(file, { relayUnlock: async () => null })).rejects.toBeInstanceOf(
        SealedTextsNeedKeyError,
      );
      await expect(loadDougTeamTexts(file, { key: "b".repeat(64) })).rejects.toBeInstanceOf(SealedBundleError);

      // A readable file is unchanged, with or without a key.
      const json = join(dir, "texts.json");
      writeFileSync(json, JSON.stringify(small));
      expect(await loadDougTeamTexts(json, { key: HEX_KEY })).toEqual(textsOfBundle(small));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an address may answer the bundle sealed or as JSON", async () => {
    const sealed = sealHouseBundle(small, HEX_KEY);
    const seen: Headers[] = [];
    const fetcher = (body: string | Uint8Array) =>
      (async (_url: string | URL | Request, init?: RequestInit) => {
        seen.push(new Headers(init?.headers));
        return new Response(body, { status: 200 });
      }) as unknown as typeof fetch;
    const url = "https://example.com/texts";
    expect(await loadDougTeamTexts(url, { key: HEX_KEY, token: "t0k", fetch: fetcher(sealed) })).toEqual(
      textsOfBundle(small),
    );
    expect(seen[0]?.get("authorization")).toBe("Bearer t0k");
    expect(await loadDougTeamTexts(url, { fetch: fetcher(JSON.stringify(small)) })).toEqual(textsOfBundle(small));
    await expect(loadDougTeamTexts(url, { fetch: fetcher(sealed) })).rejects.toBeInstanceOf(SealedTextsNeedKeyError);
  });
});

describe("the image's build", () => {
  const rules: ImageRules = { withheld: [], textHashes: new Set(), lineHashes: new Set() };
  const bundle = { agents: { ana: "as instruções da ana" }, skills: { uma: "o corpo da uma" } };
  const cleaned = JSON.stringify({ ...bundle, cleaned: { version: CLEANING_VERSION, sha256: contentDigest(bundle) } });

  function build(files: { json?: string; enc?: Uint8Array }, sealKey?: string) {
    const dir = temp();
    const roster = join(dir, "roster");
    mkdirSync(join(roster, "agents"), { recursive: true });
    mkdirSync(join(roster, "skills/uma"), { recursive: true });
    writeFileSync(join(roster, "agents/ana.md"), "---\nhandle: ana\n---\n");
    const input = join(dir, "in");
    const out = join(dir, "out");
    mkdirSync(input);
    if (files.json !== undefined) writeFileSync(join(input, "texts.json"), files.json);
    if (files.enc !== undefined) writeFileSync(join(input, "texts.enc"), files.enc);
    try {
      const done = takeTexts(input, out, roster, rules, sealKey);
      expect(existsSync(input)).toBe(false);
      const enc = join(out, "doug-team-texts.enc");
      const json = join(out, "doug-team-texts.json");
      if (existsSync(enc)) expect(statSync(enc).mode & 0o777).toBe(0o644);
      expect(readFileSync(join(out, "doug-team-texts.status"), "utf8")).toBe(`${done.verdict}\n`);
      return {
        ...done,
        enc: existsSync(enc) ? readFileSync(enc) : null,
        json: existsSync(json) ? readFileSync(json, "utf8") : null,
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("a sealed file goes in as it is, preferred to a readable one", () => {
    const sealed = sealHouseBundle(small, HEX_KEY);
    const done = build({ enc: sealed, json: cleaned });
    expect(done.carried).toBe(true);
    expect(done.verdict).toBe("doug team: this image carries its sealed texts");
    expect(done.enc?.equals(sealed)).toBe(true);
    expect(done.json).toBeNull();
  });

  test("a texts.enc that isn't sealed is refused, without quoting it", () => {
    const done = build({ enc: Buffer.from(SECRET_LINE) });
    expect(done.carried).toBe(false);
    expect(done.verdict).toContain("WITHOUT the Doug team: .doug-texts/texts.enc refused: it is not a sealed bundle");
    expect(done.verdict).not.toContain("segredo");
    expect(done.enc).toBeNull();
  });

  test("with a sealing key the cleaned bundle is sealed, never written readable", () => {
    const done = build({ json: cleaned }, HEX_KEY);
    expect(done.carried).toBe(true);
    expect(done.verdict).toBe("doug team: this image carries its sealed texts");
    expect(done.json).toBeNull();
    expect(done.enc && isSealedBundle(done.enc)).toBe(true);
    expect(openHouseBundle(done.enc as Buffer, HEX_KEY)).toEqual(textsOfBundle(bundle));
    expect(done.enc?.toString("latin1")).not.toContain("instruções");
  });

  test("a refused bundle stays refused with a sealing key; without one the readable path is unchanged", () => {
    const refused = build({ json: JSON.stringify(bundle) }, HEX_KEY);
    expect(refused.carried).toBe(false);
    expect(refused.enc).toBeNull();
    const plain = build({ json: cleaned }, "  ");
    expect(plain.verdict).toBe("doug team: this image carries its texts");
    expect(plain.json).toBe(cleaned);
    expect(plain.enc).toBeNull();
  });
});

describe("the sealing script", () => {
  test("the key from --key, else the environment", () => {
    expect(parseSealArgs(["seal", "a", "b", "--key", "k1"], {})).toEqual({ args: ["seal", "a", "b"], key: "k1" });
    expect(parseSealArgs(["verify", "--key=k2", "a"], {})).toEqual({ args: ["verify", "a"], key: "k2" });
    expect(parseSealArgs(["verify", "a"], { DOUG_TEAM_TEXTS_KEY: "k3" })).toEqual({ args: ["verify", "a"], key: "k3" });
    expect(parseSealArgs(["verify", "a"], {}).key).toBeUndefined();
  });

  test("seals a bundle or a folder and verifies it in numbers", () => {
    const dir = temp();
    try {
      const input = join(dir, "texts.json");
      const out = join(dir, "texts.enc");
      writeFileSync(input, JSON.stringify(TEST_DOUG_TEAM_TEXTS));
      const sealed = sealFile(input, out, HEX_KEY);
      expect(statSync(out).mode & 0o777).toBe(0o644);
      const checked = verifyFile(out, HEX_KEY);
      expect(checked).toEqual({ ...sealed, missing: [] });
      expect(checked.agents).toBeGreaterThan(0);
      expect(() => verifyFile(out, "outra chave")).toThrow(SealedBundleError);

      mkdirSync(join(dir, "material/skills/uma/references"), { recursive: true });
      writeFileSync(join(dir, "material/skills/uma/SKILL.md"), "corpo");
      writeFileSync(join(dir, "material/skills/uma/references/a.md"), "ref");
      expect(sealFile(join(dir, "material"), out, HEX_KEY)).toEqual({ agents: 0, skills: 1, skillFiles: 1 });
      expect(verifyFile(out, HEX_KEY).missing.length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the source offered", () => {
  const offer = join(root, "scripts/source-offer.ts");
  test.if(existsSync(offer))("leaves sealed texts out wherever a commit put them", async () => {
    const { leftOut } = (await import(offer)) as { leftOut: (path: string) => string | null };
    expect(leftOut(".doug-texts/texts.enc")).not.toBeNull();
    expect(leftOut("packages/engine/texts.enc")).not.toBeNull();
    expect(leftOut("packages/engine/doug-team-texts.enc")).not.toBeNull();
    expect(leftOut("apps/server/doug-texts.json")).not.toBeNull();
    expect(leftOut("packages/engine/src/doug-team/sealed-bundle.ts")).toBeNull();
  });
});
