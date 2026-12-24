import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { BadUpload, readStreamedUpload, readStreamedUploadBatch, UploadTooLarge } from "../src/http/multipart-stream";

const url = "http://localhost/upload";
const file = Bun.file(new URL("../../../README.md", import.meta.url));
const bytes = new Uint8Array(await file.arrayBuffer());
const digest = createHash("sha256").update(bytes).digest("hex");
const limits = {
  maxFileBytes: bytes.length,
  maxTotalBytes: bytes.length * 2,
  maxFiles: 1,
  fieldBytes: 8192,
  fileField: "attachment",
};

// Send the same multipart body with its length or with the boundary split across stream chunks.
async function send(names: string[], chunk: number) {
  const form = new FormData();
  form.set("title", "Documentação");
  for (const name of names) form.append(name, file, "README.md");
  const response = new Response(form);
  const headers = new Headers(response.headers);
  const raw = new Uint8Array(await response.arrayBuffer());
  if (!chunk) {
    headers.set("content-length", String(raw.length));
    return new Request(url, { method: "POST", headers, body: raw });
  }
  return stream(raw, headers, chunk);
}

function stream(raw: Uint8Array, headers: Headers, chunk: number) {
  let offset = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (offset >= raw.length) return c.close();
      c.enqueue(raw.subarray(offset, offset + chunk));
      offset += chunk;
    },
  });
  return new Request(url, { method: "POST", headers, body });
}

const chunks = [0, 1, 37, bytes.length + 800];
test("batch size one still accepts plural fields and rejects a second file, single uploads keep only the first", async () => {
  for (const chunk of chunks) {
    const options = { ...limits, inMemoryMaxBytes: bytes.length * 4 };
    const plural = await readStreamedUploadBatch(await send(["attachments"], chunk), options);
    try {
      expect(plural.files.map((f) => f.sha256)).toEqual([digest]);
    } finally {
      await plural.discard();
    }
    const names = ["attachment", "attachment"];
    await expect(readStreamedUploadBatch(await send(names, chunk), options)).rejects.toBeInstanceOf(BadUpload);
    const single = await readStreamedUpload(await send(names, chunk), options);
    try {
      expect(single.file?.sha256).toBe(digest);
    } finally {
      await single.discard();
    }
    await expect(
      readStreamedUploadBatch(await send(names, chunk), {
        ...options,
        maxFiles: 2,
        maxTotalBytes: bytes.length * 2 - 1,
      }),
    ).rejects.toBeInstanceOf(UploadTooLarge);
  }
});

// 95bfd22392
test("storage and bytes are independent of framing on both sides of the memory threshold", async () => {
  for (const chunk of chunks)
    for (const inMemoryMaxBytes of [0, bytes.length - 1, bytes.length, bytes.length + 1, bytes.length * 4]) {
      const options = { ...limits, inMemoryMaxBytes };
      const one = await readStreamedUpload(await send(["attachment"], chunk), options);
      const batch = await readStreamedUploadBatch(await send(["attachment", "attachments"], chunk), {
        ...options,
        maxFiles: 2,
        maxTotalBytes: bytes.length * 4,
      });
      const files = [one.file, ...batch.files];
      try {
        expect(files).toHaveLength(3);
        expect(one.fields).toEqual({ title: "Documentação" });
        expect(batch.fields).toEqual(one.fields);
        for (const f of files) {
          if (!f) throw Error("missing file");
          expect(Boolean(f.path)).toBe(bytes.length > inMemoryMaxBytes);
          expect(f.size).toBe(bytes.length);
          expect(f.sha256).toBe(digest);
          expect(f.head).toEqual(bytes.slice(0, 1024 * 1024));
          expect(f.bytes ?? new Uint8Array(await Bun.file(f.path).arrayBuffer())).toEqual(bytes);
        }
      } finally {
        await one.discard();
        await batch.discard();
      }
      for (const f of files) if (f?.path) expect(existsSync(f.path)).toBe(false);
    }
});

test("the header limit is the same when a chunk ends inside its separator", async () => {
  const opening = "--doug\r\n";
  const prefix = 'Content-Disposition: form-data; name="title"\r\nX-Note: ';
  const title = "Documentação";
  for (const length of [16383, 16384, 16385]) {
    const raw = Buffer.from(`${opening}${prefix.padEnd(length, "x")}\r\n\r\n${title}\r\n--doug--\r\n`);
    for (const split of [0, 1, 2, 3, 4, raw.length]) {
      const headers = new Headers({ "content-type": "multipart/form-data; boundary=doug" });
      if (!split) headers.set("content-length", String(raw.length));
      const request = stream(raw, headers, opening.length + length + split);
      const read = readStreamedUpload(request, { ...limits, maxFileBytes: raw.length, inMemoryMaxBytes: raw.length });
      if (length > 16384) await expect(read).rejects.toBeInstanceOf(BadUpload);
      else {
        const upload = await read;
        try {
          expect(upload.fields.title).toBe(title);
        } finally {
          await upload.discard();
        }
      }
    }
  }
});
