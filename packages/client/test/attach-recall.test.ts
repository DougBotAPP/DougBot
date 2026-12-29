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
      { id: "m1", body: "Faz a legenda", createdAt: "2026-12-10T11:00:00Z", author: "Ana" },
      { id: "m2", body: "faz a   LEGENDA", createdAt: "2026-12-10T12:00:00Z" },
      { id: "m3", body: "   ", createdAt: "2026-12-13T10:00:00Z" },
      { id: "malformed", body: null as never, createdAt: "2026-12-14T11:00:00Z" },
      { id: "m4", body: "indo", createdAt: "2026-12-14T10:00:00Z", local: "pending" },
    ],
  });
  expect(items.map((i) => i.key)).toEqual(["file:f2", "message:m1", "file:f1"]);
  expect(items[0]?.file).toEqual({ id: "f2", version: 1, title: "contrato.pdf" });
  expect(items[1]).toMatchObject({ kind: "message", text: "Faz a legenda", author: "Ana" });
  expect(items[2]?.kind).toBe("photo");
  expect(recallItems({ messages: [{ id: "a", body: "x", createdAt: "1" }], limit: 0 })).toEqual([]);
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

test("1–32 MiB files hash via native Web Crypto without streaming while >32 MiB files stream in 1 MiB slices", async () => {
  const twoMib = new Uint8Array(2 * 1024 * 1024);
  for (let i = 0; i < twoMib.length; i += 997) twoMib[i] = i & 255;
  const expectedTwo = new Bun.CryptoHasher("sha256").update(twoMib).digest("hex");
  const twoBlob = new Blob([twoMib]);
  let sliceCalled = false;
  const twoDigest = await fileDigest({
    size: twoBlob.size,
    slice: (...args) => {
      sliceCalled = true;
      return twoBlob.slice(...args);
    },
    arrayBuffer: twoBlob.arrayBuffer.bind(twoBlob),
  });
  expect(twoDigest).toBe(expectedTwo);
  expect(sliceCalled).toBe(false);

  const part = new Uint8Array(1024 * 1024).fill(7);
  const thirtyThree = new Blob([...Array(33).fill(part), "tail"]);
  const expected33 = new Bun.CryptoHasher("sha256");
  for (let i = 0; i < 33; i++) expected33.update(part);
  expected33.update("tail");
  const streamed = await fileDigest({
    size: thirtyThree.size,
    slice: thirtyThree.slice.bind(thirtyThree),
    arrayBuffer: () => {
      throw new Error("should stream above 32 MiB");
    },
  });
  expect(streamed).toBe(expected33.digest("hex"));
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
