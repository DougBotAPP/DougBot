import { expect, test } from "bun:test";
import {
  draftWithRecalled,
  RECALL_CANCEL_PX,
  RECALL_REST_PX,
  RECALL_STEP_PX,
  recallIndexAt,
  recallItems,
  recallKindOfFile,
  recallLabel,
  recallStep,
} from "../src/lib/attach-recall";
import { FORGOTTEN_RECENT_FILE_MS, forgottenAttachment } from "../src/lib/forgotten-attachment";
import { fileDigest, groupUploads, hexOf, reuseOrUpload, sha256Hex } from "../src/lib/same-upload";

test("the conversation's past: files and messages, newest first, each once", () => {
  const items = recallItems({
    files: [
      { id: "f1", version: 2, title: "praia.jpg", kind: "file", createdAt: "2026-12-10T10:00:00Z" },
      { id: "f1", version: 2, title: "praia.jpg", kind: "file", createdAt: "2026-12-10T10:00:00Z" },
      { id: "doc", version: 1, title: "Plano", kind: "document", createdAt: "2026-12-12T10:00:00Z" },
      { id: "f2", version: 1, title: "contrato.pdf", kind: "file", createdAt: "2026-12-11T10:00:00Z" },
    ],
    messages: [
      { id: "m1", body: "faz a   LEGENDA", createdAt: "2026-12-10T11:00:00Z" },
      { id: "m2", body: "Faz a legenda", createdAt: "2026-12-10T12:00:00Z", author: "Ana" },
      { id: "m3", body: "   ", createdAt: "2026-12-13T10:00:00Z" },
      { id: "malformed", body: null as never, createdAt: "2026-12-14T11:00:00Z" },
      { id: "m4", body: "indo", createdAt: "2026-12-14T10:00:00Z", local: "pending" },
    ],
  });
  expect(items.map((i) => i.key)).toEqual(["file:f2", "message:m2", "file:f1"]);
  expect(items[0]?.file).toEqual({ id: "f2", version: 1, title: "contrato.pdf" });
  expect(items[1]).toMatchObject({ kind: "message", text: "Faz a legenda", author: "Ana" });
  expect(items[2]?.kind).toBe("photo");
  expect(recallItems({ messages: [{ id: "a", body: "x", createdAt: "1" }], limit: 0 })).toEqual([]);
});

test("recallItems matches reference newest-first sort+dedup across ascending, descending, shuffled and tied inputs", () => {
  type Msg = { id: string; body: string; createdAt: string; local?: string; author?: string };
  type FileSrc = { id: string; version: number; title: string; kind?: string; createdAt: string; contentType?: string };
  const refRecall = (files: FileSrc[], messages: Msg[], limit: number) => {
    const cap = Math.max(0, limit);
    if (cap === 0) return [];
    const seenFiles = new Set<string>();
    const out: ReturnType<typeof recallItems> = [];
    for (const f of files) {
      if ((f.kind && f.kind !== "file") || seenFiles.has(f.id)) continue;
      seenFiles.add(f.id);
      out.push({
        key: `file:${f.id}`,
        kind: recallKindOfFile(f.title, f.contentType),
        label: f.title,
        at: f.createdAt,
        file: { id: f.id, version: f.version, title: f.title },
      });
    }
    const orderedMsgs = messages
      .filter((m) => !m.local && typeof m.body === "string")
      .sort((a, b) => (a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt < b.createdAt ? 1 : -1));
    const seenWords = new Set<string>();
    for (const m of orderedMsgs) {
      const text = m.body.trim();
      if (!text) continue;
      const words = text.replace(/\s+/g, " ").toLowerCase();
      if (seenWords.has(words)) continue;
      seenWords.add(words);
      out.push({
        key: `message:${m.id}`,
        kind: "message",
        label: recallLabel(text),
        at: m.createdAt,
        text,
        ...(m.author ? { author: m.author } : {}),
      });
    }
    return out.sort((a, b) => (a.at === b.at ? a.key.localeCompare(b.key) : a.at < b.at ? 1 : -1)).slice(0, cap);
  };

  // Seeded deterministic PRNG for reproducible fuzz trials.
  let seed = 0x51a7c0de;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const bodies = [
    "Faz a legenda",
    "faz a   LEGENDA",
    "   ",
    "Revisa o relatório\ncom   quebras",
    "x".repeat(120),
    "Pode mandar?",
    "sim",
    "ok",
  ];
  const baseMs = Date.parse("2026-12-01T00:00:00.000Z");

  for (let trial = 0; trial < 120; trial++) {
    const count = Math.floor(rnd() * 80);
    const limit = trial % 7 === 0 ? 0 : 1 + Math.floor(rnd() * 35);
    const msgs: Msg[] = [];
    for (let i = 0; i < count; i++) {
      // Deliberately create frequent timestamp ties (bucketed to 5-minute slots).
      const bucket = Math.floor(rnd() * Math.max(1, Math.floor(count / 3)));
      msgs.push({
        id: `m-${String(i).padStart(3, "0")}`,
        body: rnd() < 0.05 ? (null as never) : `${bodies[Math.floor(rnd() * bodies.length)]} ${i % 19}`,
        createdAt: new Date(baseMs + bucket * 300_000).toISOString(),
        ...(rnd() < 0.12 ? { local: "pending" } : {}),
        ...(rnd() < 0.6 ? { author: i % 2 ? "Ada" : "João" } : {}),
      });
    }
    const files: FileSrc[] = [];
    const fileCount = Math.floor(rnd() * 12);
    for (let i = 0; i < fileCount; i++) {
      const bucket = Math.floor(rnd() * Math.max(1, Math.floor(count / 3) + 1));
      files.push({
        id: `f-${i % 9}`,
        version: 1,
        title: i % 2 ? `foto-${i}.jpg` : `doc-${i}.pdf`,
        kind: i % 5 === 0 ? "document" : "file",
        createdAt: new Date(baseMs + bucket * 300_000).toISOString(),
      });
    }
    const expected = refRecall(files, msgs, limit);
    const asc = msgs.slice().sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
    const desc = asc.slice().reverse();
    expect(recallItems({ files, messages: asc, limit })).toEqual(expected);
    expect(recallItems({ files, messages: desc, limit })).toEqual(expected);
    expect(recallItems({ files, messages: msgs, limit })).toEqual(expected);
  }
});

test("recallItems with authorOf resolves authors only for the selected messages and keeps newest duplicate past limit", () => {
  const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
  const messages = Array.from({ length: 200 }, (_, i) => ({
    id: `m-${String(i).padStart(4, "0")}`,
    body: i === 0 || i === 199 ? "Repetida" : `Unica ${i}`,
    createdAt: new Date(baseMs + i * 60_000).toISOString(),
  }));
  let calls = 0;
  const items = recallItems({
    messages,
    limit: 30,
    authorOf: (m) => {
      calls++;
      return `author:${m.id}`;
    },
  });
  expect(items).toHaveLength(30);
  expect(items[0]).toMatchObject({ key: "message:m-0199", text: "Repetida", author: "author:m-0199" });
  expect(calls).toBe(30);
});

test("a file's kind by its type, else by its name", () => {
  expect(recallKindOfFile("IMG_1.HEIC")).toBe("photo");
  expect(recallKindOfFile("clip", "video/mp4")).toBe("video");
  expect(recallKindOfFile("notas.md")).toBe("text");
  expect(recallKindOfFile("dados", "application/json")).toBe("text");
  expect(recallKindOfFile("contrato.pdf")).toBe("document");
  expect(recallLabel("a\n\n b", 90)).toBe("a b");
  expect(recallLabel("x".repeat(20), 10)).toBe(`${"x".repeat(9)}…`);
});

test("holding and sliding: resting, going back in time, calling it off", () => {
  const start = { y: 500 };
  expect(recallIndexAt(start, { y: 500 - RECALL_REST_PX + 1 }, 5)).toBeNull();
  expect(recallIndexAt(start, { y: 500 - RECALL_REST_PX }, 5)).toBe(0);
  expect(recallIndexAt(start, { y: 500 - RECALL_REST_PX - RECALL_STEP_PX }, 5)).toBe(1);
  expect(recallIndexAt(start, { y: 0 }, 5)).toBe(4);
  expect(recallIndexAt(start, { y: 500 + RECALL_CANCEL_PX + 1 }, 5)).toBe("cancel");
  expect(recallIndexAt(start, { y: 400 }, 0)).toBeNull();
  expect(recallStep(null, "ArrowUp", 3)).toBe(0);
  expect(recallStep(1, "ArrowUp", 3)).toBe(2);
  expect(recallStep(2, "ArrowUp", 3)).toBe(2);
  expect(recallStep(2, "ArrowDown", 3)).toBe(1);
  expect(recallStep(0, "End", 3)).toBe(2);
  expect(recallStep(1, "x", 3)).toBe(1);
  expect(recallStep(1, "ArrowUp", 0)).toBeNull();
});

test("a message brought back joins the draft after it, never in its place", () => {
  expect(draftWithRecalled("", "antigo")).toBe("antigo");
  expect(draftWithRecalled("meu rascunho  \n", "antigo")).toBe("meu rascunho\n\nantigo");
});

test("a message that speaks of a file it doesn't carry", () => {
  expect(forgottenAttachment("faz uma legenda pra essa foto")).toBe("photo");
  expect(forgottenAttachment("Revisa esse vídeo?")).toBe("video");
  expect(forgottenAttachment("segue em anexo o orçamento")).toBe("file");
  expect(forgottenAttachment("see the attached PDF")).toBe("document");
  expect(forgottenAttachment("o pdf abaixo tem os números")).toBe("document");
  // Something it carries, a link, a file of a moment ago, or one already in the conversation: no question.
  expect(forgottenAttachment("essa foto", { attached: true })).toBeNull();
  expect(forgottenAttachment("olha essa foto https://x.com/a.jpg")).toBeNull();
  expect(forgottenAttachment("essa foto", { lastFileAgoMs: 60_000 })).toBe(null);
  expect(forgottenAttachment("essa foto", { lastFileAgoMs: FORGOTTEN_RECENT_FILE_MS + 1 })).toBe("photo");
  expect(forgottenAttachment("melhora a foto que você mandou")).toBeNull();
  expect(forgottenAttachment("bom dia, tudo certo?")).toBeNull();
  expect(forgottenAttachment("")).toBeNull();
});

const REF = { id: "f1", version: 1, title: "praia.jpg" };
const HASH = "a".repeat(64);

test("the same bytes go as the file that is there; anything failing uploads as before", async () => {
  let uploads = 0;
  const upload = async () => {
    uploads += 1;
    return { id: `new${uploads}`, version: 1, title: "copia.jpg" };
  };
  const found = await reuseOrUpload({
    conversation: "c",
    size: 10,
    hash: async () => HASH,
    find: async () => REF,
    upload,
  });
  expect(found).toEqual({ ref: REF, reused: true });
  expect(uploads).toBe(0);
  // Not found, no route, no hash, a hash that isn't one, too big, a failing question: an upload.
  for (const input of [
    { find: async () => null },
    {},
    { hash: async () => null },
    { hash: async () => "nope" },
    { size: 100, maxBytes: 10 },
    { find: async () => Promise.reject(new Error("offline")) },
    { hash: async () => Promise.reject(new Error("no crypto")) },
  ]) {
    const out = await reuseOrUpload({ conversation: "c", size: 10, hash: async () => HASH, upload, ...input });
    expect(out.reused).toBe(false);
  }
  expect(uploads).toBe(7);
});

test("the same file added twice at once asks and uploads once", async () => {
  let asks = 0;
  let uploads = 0;
  const input = {
    conversation: "c",
    size: 10,
    hash: async () => HASH,
    find: async () => {
      asks += 1;
      await new Promise((r) => setTimeout(r, 5));
      return null;
    },
    upload: async () => {
      uploads += 1;
      return REF;
    },
  };
  const [a, b] = await Promise.all([reuseOrUpload(input), reuseOrUpload(input)]);
  expect(asks).toBe(1);
  expect(uploads).toBe(1);
  expect(a).toEqual({ ref: REF, reused: false });
  expect(b).toEqual({ ref: REF, reused: true });
});

test("hashes as the server keeps them", async () => {
  expect(hexOf(new Uint8Array([0, 15, 255]))).toBe("000fff");
  expect(await sha256Hex(new TextEncoder().encode("abc").buffer as ArrayBuffer)).toBe(
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
});

test("videos past the old 64 MiB cut-off are hashed without reading them whole", async () => {
  const part = new Uint8Array(1024 * 1024).fill(13);
  const bytes = new Blob([...Array(65).fill(part), "end"]);
  const expected = new Bun.CryptoHasher("sha256");
  for (let i = 0; i < 65; i++) expected.update(part);
  expected.update("end");
  const digest = await fileDigest({
    size: bytes.size,
    slice: bytes.slice.bind(bytes),
    arrayBuffer: () => {
      throw new Error("whole-file read");
    },
  });
  expect(digest).toBe(expected.digest("hex"));
});

test("batch only new uploads, keeping each approved file with its own result", async () => {
  const calls: string[][] = [];
  const ref = (file: File) => ({ id: file.name, version: 1, title: file.name });
  const grouped = groupUploads(
    async (files) => {
      calls.push(files.map((file) => file.name));
      return files.map(ref);
    },
    async (file) => ref(file),
  );
  const approved = ["blurred.png", "prior.pdf", "report.csv"].map((name) => new File(["ok"], name));
  const results = await Promise.all(
    approved.map((file, i) =>
      reuseOrUpload({
        conversation: "one batch",
        size: file.size,
        hash: async () => String(i).repeat(64),
        find: async () => (i === 1 ? ref(file) : null),
        upload: () => grouped(file),
      }),
    ),
  );
  expect(calls).toEqual([["blurred.png", "report.csv"]]);
  expect(results.map(({ ref }) => ref.id)).toEqual(approved.map((file) => file.name));
  expect(results[1]?.reused).toBe(true);
});
