/**
 * Checks an `electron-updater` manifest (`latest*.yml`) against the files it names, the way the updater will: the
 * version, each file's size and sha512 (base64), and the top-level `path`/`sha512` naming one of them.
 *
 *   bun scripts/check-feed.ts <latest.yml> <folder with the builds> <version>
 */
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

interface Entry {
  url: string;
  sha512: string;
  size?: number;
}
interface Feed {
  version: string;
  files: Entry[];
  path?: string;
  sha512?: string;
}

export async function sha512(path: string): Promise<string> {
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) hash.update(chunk as Buffer);
  return hash.digest("base64");
}

export async function checkFeed(
  yml: string,
  dir: string,
  version: string,
): Promise<{ problems: string[]; digests: Map<string, string> }> {
  const feed = Bun.YAML.parse(readFileSync(yml, "utf8")) as Feed;
  const problems: string[] = [];
  if (feed.version !== version) problems.push(`version ${feed.version}, expected ${version}`);
  if (!Array.isArray(feed.files) || feed.files.length === 0) problems.push("no files listed");
  const digests = new Map<string, string>();
  const results = await Promise.all(
    (feed.files ?? []).map(async (entry) => {
      const file = join(dir, decodeURIComponent(entry.url));
      if (!existsSync(file)) {
        return { url: entry.url, digest: undefined as string | undefined, problems: [`${entry.url}: not in ${dir}`] };
      }
      const entryProblems: string[] = [];
      const digest = await sha512(file);
      if (digest !== entry.sha512) entryProblems.push(`${entry.url}: sha512 differs from the file`);
      if (entry.size !== undefined && entry.size !== statSync(file).size)
        entryProblems.push(`${entry.url}: size differs`);
      // An AppImage carries its block map inside the file itself (`blockMapSize`): none beside it.
      if (!existsSync(`${file}.blockmap`) && !/\.(deb|dmg|AppImage)$/.test(entry.url))
        entryProblems.push(`${entry.url}: no .blockmap`);
      return { url: entry.url, digest, problems: entryProblems };
    }),
  );
  for (const result of results) {
    if (result.digest !== undefined) digests.set(result.url, result.digest);
    problems.push(...result.problems);
  }
  if (feed.path && feed.sha512 && digests.get(feed.path) !== feed.sha512)
    problems.push(`path ${feed.path}: sha512 differs`);
  return { problems, digests };
}

if (import.meta.main) {
  const [yml, dir, version] = process.argv.slice(2);
  if (!yml || !dir || !version) {
    console.error("usage: check-feed.ts <latest.yml> <dir> <version>");
    process.exit(2);
  }
  const { problems, digests } = await checkFeed(yml, dir, version);
  if (problems.length > 0) {
    for (const p of problems) console.error(`FAIL ${yml}: ${p}`);
    process.exit(1);
  }
  console.log(`ok   ${yml}: ${[...digests.keys()].join(", ")}`);
}
