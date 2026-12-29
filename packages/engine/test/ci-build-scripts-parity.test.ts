import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { buildAudioBankIndex, buildAudioBankIndexAsync } from "../scripts/audio-bank-build";
import { gateText, leaksOf } from "../scripts/build-sony-craft";
import { createPacker, type Projected, writeRelease } from "../scripts/company-index";
import { type IndexRow, rowOf } from "../src/people/index-format";
import { gif, png } from "./office-fixtures";

const tempDirs: string[] = [];
const makeTemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("build-sony-craft gateText boundary parity", () => {
  test("drops leaking lines and adjacent pairs straddling a denied 2-gram, matching leaksOf", () => {
    const secretWord = "quixabeirax";
    const secretPair = "alfaomega betagamma";
    const extra = new Set([
      createHash("sha256").update(secretWord).digest("hex"),
      createHash("sha256").update(secretPair).digest("hex"),
    ]);

    const clean = ["Linha editorial limpa sem segredos.", "Mixagem integrada em -14 LUFS."].join("\n");
    expect(gateText(clean, extra)).toEqual({ text: clean, dropped: 0 });

    const doc = [
      "Linha limpa 1",
      "Contato privado: pessoa@cliente.example",
      "Linha limpa 2",
      "Termina com alfaomega",
      "betagamma abre a linha seguinte",
      "Linha limpa 3",
      "Palavra colada QuixabeiraxV2",
      "Link permitido https://github.com/org/repo",
      "Link fora https://exemplo.com/privado",
      "Linha limpa 4",
    ].join("\n");

    const gated = gateText(doc, extra);
    expect(gated.dropped).toBe(5);
    expect(gated.text.split("\n")).toEqual([
      "Linha limpa 1",
      "Linha limpa 2",
      "Linha limpa 3",
      "Link permitido https://github.com/org/repo",
      "Linha limpa 4",
    ]);
    expect(leaksOf(gated.text, extra)).toEqual([]);
  });
});

describe("company-index parallel writeRelease parity", () => {
  test("writes byte-identical .bin, .json.gz, and activities.json across multiple states", async () => {
    const out = makeTemp("cidx-out-");
    const tmp = makeTemp("cidx-tmp-");
    const states = ["PR", "RJ", "SP"] as const;
    const expectedActivities = new Map<number, number>();
    const expectedStates = new Map<string, { bin: Buffer; gz: Buffer }>();

    for (const uf of states) {
      const projected: Projected[] = [];
      const lines: string[] = [];
      for (let i = 0; i < 40; i++) {
        const city = i % 2 === 0 ? "curitiba" : "campinas";
        const cnae = 6201501 + (i % 5);
        const score = i % 7;
        const company = {
          cnpj: String(10000000000000 + i).padStart(14, "0"),
          name: `Empresa Teste ${uf} ${i}`,
          opened: 202101 + (i % 12),
          size: i % 3,
          district: "Centro",
          domain: i % 2 === 0 ? `empresa${i}.com.br` : "",
        };
        projected.push({ uf, city, cnae, score, company });
        const row: IndexRow = rowOf(company);
        lines.push(JSON.stringify([city, cnae, score, row]));
        expectedActivities.set(cnae, (expectedActivities.get(cnae) ?? 0) + 1);
      }
      writeFileSync(join(tmp, `${uf}.c.0`), `${lines.join("\n")}\n`);
      const packer = createPacker();
      packer.add(projected);
      const { state, bin } = packer.done();
      expectedStates.set(uf, { bin, gz: gzipSync(JSON.stringify(state), { level: 9 }) });
    }

    const origLog = console.log;
    console.log = () => {};
    try {
      await writeRelease(
        out,
        tmp,
        { month: "2026-12", id: "test01", sample: true, companies: 120 },
        { concurrency: 2 },
      );
    } finally {
      console.log = origLog;
    }

    const relDir = join(out, "sample-2026-12-test01");
    for (const uf of states) {
      const exp = expectedStates.get(uf);
      expect(exp).toBeDefined();
      expect(Buffer.compare(readFileSync(join(relDir, `${uf}.bin`)), exp?.bin as Buffer)).toBe(0);
      expect(Buffer.compare(readFileSync(join(relDir, `${uf}.json.gz`)), exp?.gz as Buffer)).toBe(0);
    }
    expect(JSON.parse(readFileSync(join(out, "activities.json"), "utf8"))).toEqual(
      Object.fromEntries(expectedActivities),
    );
  });
});

describe("audio-bank-build async pool and SHA-256 cache short-circuit", () => {
  test("async and sync builders match and warm rebuild preserves cached LUFS without re-probing", async () => {
    const root = makeTemp("ab-parity-");
    mkdirSync(join(root, "sfx", "whoosh"), { recursive: true });
    // Tiny valid 16-bit mono PCM WAV (200ms @ 8kHz with peak at 50ms)
    const rate = 8000;
    const frames = 1600;
    const bytes = new Uint8Array(44 + frames * 2);
    const v = new DataView(bytes.buffer);
    const put = (at: number, s: string) => {
      for (let i = 0; i < s.length; i++) bytes[at + i] = s.charCodeAt(i);
    };
    put(0, "RIFF");
    v.setUint32(4, 36 + frames * 2, true);
    put(8, "WAVE");
    put(12, "fmt ");
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, rate, true);
    v.setUint32(28, rate * 2, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    put(36, "data");
    v.setUint32(40, frames * 2, true);
    v.setInt16(44 + 400 * 2, 25_000, true);
    writeFileSync(join(root, "sfx", "whoosh", "swipe.wav"), bytes);

    const syncIdx = buildAudioBankIndex(root, { probe: false });
    const asyncIdx = await buildAudioBankIndexAsync(root, { probe: false });
    expect(asyncIdx).toEqual(syncIdx);

    // Seed index.json with cached LUFS; warm rebuild with probe:true must preserve it cleanly via SHA-256 cache.
    const seeded = {
      ...syncIdx,
      entries: syncIdx.entries.map((e) => ({ ...e, lufs: -18.5 })),
    };
    writeFileSync(join(root, "index.json"), JSON.stringify(seeded));
    const warm = await buildAudioBankIndexAsync(root, { probe: true });
    expect(warm.entries[0]?.lufs).toBe(-18.5);
    expect(warm.entries[0]?.durationMs).toBe(200);
    expect(warm.entries[0]?.hitMs).toBe(50);
  });
});

describe("office-fixtures png and gif encoders", () => {
  test("encodes all PNG color types/depths and interlaced/LZW-reset GIFs cleanly", () => {
    const pal: [number, number, number, number][] = Array.from({ length: 16 }, (_, i) => [i * 15, i * 10, i * 5, 255]);
    const palRgb: [number, number, number][] = pal.map(([r, g, b]) => [r, g, b]);

    for (const opts of [
      { type: 6 as const, depth: 8 as const },
      { type: 2 as const, depth: 8 as const },
      { type: 0 as const, depth: 8 as const },
      { type: 0 as const, depth: 16 as const },
      { type: 3 as const, depth: 8 as const, palette: pal },
    ]) {
      const encoded = png(12, 11, (x, y) => pal[(x + y) % pal.length] as [number, number, number, number], opts);
      expect(encoded.subarray(0, 8)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    }

    const encodedGif = gif(64, 64, (x, y) => (x * 7 + y * 13) & 15, palRgb, { interlace: true, transparent: 0 });
    expect(new TextDecoder().decode(encodedGif.subarray(0, 6))).toBe("GIF89a");
    expect(encodedGif[encodedGif.length - 1]).toBe(0x3b);
  });
});
