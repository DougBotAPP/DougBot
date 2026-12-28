import { chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { type BlobStore, badBlobRange, readableRange } from "./blob";

/**
 * Platform storage in a folder on this server's disk (`FILES_DIR`), for a
 * self-hosted server without a bucket. Each object is the file at its key,
 * with its content type in a `.type` file beside it (no stored key ends in
 * `.type`). Can't sign URLs: downloads are streamed by the server after its
 * checks.
 */
export function createDiskBlobStore(root: string): BlobStore {
  const base = resolve(root);
  // Parts of some keys come from people (skill file paths): no key reaches outside the folder.
  const pathOf = (key: string) => {
    const path = resolve(base, key);
    if (!path.startsWith(`${base}${sep}`)) throw new Error(`blob key outside the files folder: ${key}`);
    return path;
  };
  const missing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as { code?: string }).code ?? "");
  const MAX_KNOWN_DIRS = 4096;
  const knownDirs = new Set<string>();
  const rememberDir = (dir: string) => {
    if (knownDirs.has(dir)) return;
    if (knownDirs.size >= MAX_KNOWN_DIRS) {
      const oldest = knownDirs.values().next().value;
      if (oldest !== undefined) knownDirs.delete(oldest);
    }
    knownDirs.add(dir);
  };
  const withDir = async (dir: string, write: () => Promise<void>) => {
    if (knownDirs.has(dir)) {
      try {
        await write();
        return;
      } catch (error) {
        if ((error as { code?: string }).code !== "ENOENT") throw error;
        knownDirs.delete(dir);
      }
    }
    // Readable by the server's user alone: other accounts on the host never see uploads.
    await mkdir(dir, { recursive: true, mode: 0o700 });
    rememberDir(dir);
    await write();
  };
  return {
    kind: "disk",
    async put(key, body, { contentType }) {
      const path = pathOf(key);
      await withDir(dirname(path), async () => {
        await Promise.all([
          writeFile(path, body, { mode: 0o600 }),
          writeFile(`${path}.type`, contentType, { mode: 0o600 }),
        ]);
      });
    },
    async putFile(key, source, { contentType }) {
      const path = pathOf(key);
      await withDir(dirname(path), async () => {
        // File to file, copied by the kernel where it can: the bytes never pass through memory whole.
        // `createPath: false` prevents Bun from auto-creating missing folders with default umask instead of 0o700.
        await Bun.write(path, Bun.file(source), { createPath: false });
        await Promise.all([chmod(path, 0o600), writeFile(`${path}.type`, contentType, { mode: 0o600 })]);
      });
    },
    async get(key) {
      const path = pathOf(key);
      try {
        const [body, contentType] = await Promise.all([readFile(path), readFile(`${path}.type`, "utf8")]);
        // Zero-copy Uint8Array view over Node's Buffer avoids doubling peak RAM on large reads.
        return { body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength), contentType };
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
    async getRange(key, start, end) {
      if (!readableRange(start, end)) throw badBlobRange(start, end);
      const path = pathOf(key);
      const file = Bun.file(path);
      try {
        const size = file.size;
        const from = Math.min(start, Math.max(0, size - 1));
        const to = Math.min(Math.max(from, end), Math.max(0, size - 1));
        const [body, contentType] = await Promise.all([
          // Only the part asked for is read off the disk: a player's jump to the last second never reads the whole file.
          file.slice(from, to + 1).arrayBuffer(),
          readFile(`${path}.type`, "utf8"),
        ]);
        return { body: new Uint8Array(body), contentType, total: size };
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
    async stream(key) {
      const file = Bun.file(pathOf(key));
      return (await file.exists()) ? file.stream() : null;
    },
    async streamRange(key, start, end) {
      if (!readableRange(start, end)) throw badBlobRange(start, end);
      const path = pathOf(key);
      const file = Bun.file(path);
      if (!(await file.exists())) return null;
      const size = file.size;
      if (start >= size) return null;
      const contentType = await readFile(`${path}.type`, "utf8").catch(() => "application/octet-stream");
      return { stream: file.slice(start, Math.min(end, size - 1) + 1).stream(), contentType, total: size };
    },
    async delete(key) {
      const path = pathOf(key);
      await Promise.all([rm(`${path}.type`, { force: true }), rm(path, { force: true })]);
    },
    async deletePrefix(prefix) {
      const path = pathOf(prefix);
      // Recursive, so the prefix must name its folder as written: `orgs//` resolves to every workspace's folder.
      if (`${relative(base, path).split(sep).join("/")}/` !== prefix) throw new Error(`not a folder prefix: ${prefix}`);
      knownDirs.clear();
      await rm(path, { recursive: true, force: true });
      knownDirs.clear();
    },
    async list(prefix, limit = 1000) {
      // Walk the deepest folder the prefix names, then keep the keys that start with the whole prefix.
      const folder = prefix.slice(0, prefix.lastIndexOf("/") + 1);
      let names: string[];
      try {
        names = await readdir(folder ? pathOf(folder) : base, { recursive: true });
      } catch (error) {
        if (missing(error)) return [];
        throw error;
      }
      const files = new Set(names);
      const relPrefix = prefix.slice(folder.length);
      const keys: string[] = [];
      for (const raw of names) {
        if (raw.endsWith(".type")) continue;
        const name = sep === "/" ? raw : raw.split(sep).join("/");
        if ((relPrefix && !name.startsWith(relPrefix)) || !files.has(`${raw}.type`)) continue;
        keys.push(`${folder}${name}`);
      }
      keys.sort();
      return keys.length > limit ? keys.slice(0, limit) : keys;
    },
    async signedUrl() {
      return null;
    },
  };
}
