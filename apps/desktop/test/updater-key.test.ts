import { expect, test } from "bun:test";
import { join } from "node:path";

const tauri = join(import.meta.dir, "../src-tauri");

/** The minisign key id inside a Tauri updater public key (base64 of "untrusted comment: minisign public key: <ID>\n<key>"). */
const keyId = (pubkey: string) =>
  Buffer.from(pubkey, "base64")
    .toString()
    .match(/public key: (\w+)/)?.[1];

test("the updater trusts the key every released build was signed with (doug-0113)", async () => {
  const config = await Bun.file(join(tauri, "tauri.conf.json")).json();
  expect(keyId(config.plugins.updater.pubkey)).toBe("7A0F2B5B27AB4282");
});

test("the app's version is the same in its three files", async () => {
  const config = await Bun.file(join(tauri, "tauri.conf.json")).json();
  const pkg = await Bun.file(join(tauri, "../package.json")).json();
  const cargo = (await Bun.file(join(tauri, "Cargo.toml")).text()).match(/^version = "(.+)"$/m)?.[1];
  expect({ pkg: pkg.version, cargo }).toEqual({ pkg: config.version, cargo: config.version });
});
