/**
 * Writes a build's size and sha512 again in an `electron-updater` manifest (`latest-mac.yml`), for a file that changed
 * after electron-builder wrote them (the .dmg, once stapled). Only that entry's two lines change.
 *
 *   bun scripts/refresh-feed.ts <latest.yml> <folder with the builds> <file>
 */
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The manifest's text with `url`'s entry saying `sha512` and `size`; throws when the entry isn't there. */
export function refreshEntry(text: string, url: string, sha512: string, size: number): string {
  const lines = text.split("\n");
  const at = lines.findIndex((line) => line.trim() === `- url: ${url}`);
  if (at < 0) throw new Error(`${url} is not in the manifest`);
  let seen = 0;
  for (let i = at + 1; i < lines.length && /^\s+(sha512|size|blockMapSize|arch):/.test(lines[i] as string); i++) {
    const line = lines[i] as string;
    const indent = line.slice(0, line.length - line.trimStart().length);
    if (line.trim().startsWith("sha512:")) lines[i] = `${indent}sha512: ${sha512}`;
    else if (line.trim().startsWith("size:")) lines[i] = `${indent}size: ${size}`;
    else continue;
    seen++;
  }
  if (seen !== 2) throw new Error(`${url}: the entry has no sha512 and size`);
  return lines.join("\n");
}

/** Streams `path` through SHA-512 without buffering the full file in RAM. */
export async function fileDigest(path: string): Promise<{ sha512: string; size: number }> {
  const size = statSync(path).size;
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return { sha512: hash.digest("base64"), size };
}

if (import.meta.main) {
  const [yml, dir, file] = process.argv.slice(2);
  if (!yml || !dir || !file) {
    console.error("usage: refresh-feed.ts <latest.yml> <dir> <file>");
    process.exit(2);
  }
  const { sha512, size } = await fileDigest(join(dir, file));
  writeFileSync(yml, refreshEntry(readFileSync(yml, "utf8"), file, sha512, size));
}
