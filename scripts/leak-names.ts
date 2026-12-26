/**
 * The names this repository may not carry (real clients, companies, people, addresses, domains and phones), kept only
 * as SHA-256 hashes so no protected word is written anywhere: words are normalized (NFD, no accents, lower case, split
 * on anything that isn't a letter or a digit) and compared by hash. Read by the repository's guard
 * (packages/engine/test/repo-client-leak.test.ts) and by the source offer's packer, which refuses to build an archive
 * that holds one (docs/adr/doug-0125-source-offer.md). Node's modules only: the packer runs in the Dockerfile with
 * nothing installed.
 */
import { createHash } from "node:crypto";

export const DENIED_1: ReadonlySet<string> = new Set([
  "061e40feead8e7c95d3bae54ea7a10d2e8afe4b49007ee3db2e507359199dfba",
  "0bfac83cf67a9d9d6c45c2f204689241868ddc873c4607ccaa1a89f3ea4bea03",
  "110591733245175eeaa72ea403048e6d897758261816730cd5373ce46143d714",
  "13e2dd0573126987e5e0d45383cc33e5591efc0ac276a6e8e9b6e0b534434aac",
  "1dac8da6118ead38d9debbabbff9917383a2eb5a04b2b186abd05f4534939166",
  "1f195f3170be92dfb8982e0ea21948f3fbc05c919c263ebd4d26527bf209f3b3",
  "216a5c5007c815053d8adeffb643a2f16dd87dbb2ed733b0d9a1979838431750",
  "23635671b14ff3f69e01d9f32f74ae309de09a953f6b49385b3a81b3239237db",
  "260fbe0df2ce431c17eb614a227629b4c1811556c423385ba10e16a7802d72de",
  "2853653e8a327234f669233133e36aca217b2b06585dcacbd26573cdf8a57b6f",
  "289fa7f64fddcf238dbe513fe2b36d55d525d953a4029d6019c63a86eb898d86",
  "2a6bd850e241fde4192d09efc755e109bbed6c5160c4886ebf53476f83b1bcd4",
  "31611159e7e6ff7843ea4627745e89225fc866621cfcfdbd40871af4413747cc",
  "33c6f553067230587706ccee28f13e519f0aecd3899075237ed045e4fd856f47",
  "3dd2490023f6801aceb57bde6198ef56e81f1485770608af4a7748aa92f84235",
  "3e62161cba69d04d91cc6282ce46e6b802846e1de6ec23a4bac36678ab679d80",
  "45651f2cb0f1173a7ad64ff37ab8347649aca6dbe3d334b0e930a56c93d68b84",
  "5a1ee57c73bcaf7ae523ec32709b9b0a0b1e0eea865313b9de0db1deba950a14",
  "5afdaeb411a36ca0534a59954c48bb1db71c4aad027c99f9a2a8e25e256002af",
  "66c85cd095aaa35afebaf887246bcf17ef0a7200c573f02bc2de849f53da821f",
  "680a57020d94eaa0df1c139aac035b7f53382cd05d31b0b30ae48592fa657b7b",
  "69773a88f70ddf665e2090f13dc84dc44099148ea42b41b38a2605c8b31ce4fd",
  "6b91a64d33b80830e8a2c803ee43ee171f45f9e0312b200d1235fc9836b30544",
  "6d06e35153f4cd71c850cd106d93594019326fae459b82989a357dde73aced2b",
  "6e8091fb3f0a2ba5f77a690917dd331dc7df9d7e7259c312e42c12696761b6a2",
  "72831924521887e6638e686d6d004cd6cefe48168d2d4e2c40d29115b9c611b9",
  "744fa021c05aef5313e5ea7d3da7dd2915ea05554b44f1a0b7de220f93a39b48",
  "8096e6ef1f694350e37383f52bb1754983ff568a6fcb5fd71954a5a24fd4657c",
  "80db4218688d7406fb73c9cb141228ac73fbaa0eaffa559d9187b1c3109a5b15",
  "82117e0f8b03115fd4521eb6ee1b299e1a23d6b76ed8dc5a84285c436dbe6a19",
  "86ccdd0438c410a59a3318ee851ca27aff2ca97f3db570b00e5a148484d18bdb",
  "88ea1e94cbdb9bf92ee52c1e1357d66ed4e07b3fc8df62c4460299a0fbb17c36",
  "890b17fd1596bd1b92f1f749668df6e689ab86941d0b61eadfdf94079f88a6be",
  "8ce72367c0584ff2376a8e4c2d80d46d47072a2d03e51e7ba5e56f3b986f670b",
  "8def3bf5d78abb247b4829e87b52b10d79b1cd0e2aec529930ed692ee8d1cd2c",
  "8f21c971ebcb9ddb51d84fb7eb3a4fbb4a7a86daeca7c465e4de14b983cd8b60",
  "915e739b8b9b1971cff99937a02a8a97773f13ba23a102b641f6053137b7b3fd",
  "919df93652392b73ca6bbc306b0beeb75a94a46c7f55ffc2c67916a123ecaa25",
  "93166499c4a29698b113e3671c380459c059a384f79c6a02c6c442c055f2635b",
  "95ffd299ece92304b3e95f4f65e666ba9d1bc6b85e7ea83866f447be0e5fb770",
  "960735a344291bc447210ab4dc5c361f2eb73e52b70559a8acfd56ac714fa8f8",
  "9611d66d2d183aaa44936048ca4a32a5f9b043a615e663a39248653e3ff6ec2b",
  "9840fd92005ca1ce32a16a401f78ecfae7178592da0b8e23d70eeb53c006881a",
  "9bcdae8ebc2a970a365103a52da830f3958f4f381fcfd544f7c0452ee09dba00",
  "9eee9ea706f8f1b6aa374fb217f3c1a703fe5509c721df1af37484fad20ce7f5",
  "a48fdf8507eb98e7b05aa143a93cbad2c6a5db3e18cfd3a51b9dccb7bf364108",
  "a4e0a270f8299cb4951664da78c597320bb14fb51eae275adb7f075e0732e8be",
  "a4e463d7dec930ea7f5a7d92fc3b798a167c7c206438739d4c82d96d5ebf2cfe",
  "aa64c844f5ebe0325a40ec57f7637073e1d10613cb0e6f0697e98a36317d39c1",
  "b1672099f194fb7d2ac48146fb56f5c6cf80f0c57c6b60e34bd96ae318d3a83b",
  "b1ac26d3a1e40826c1f94bad52aa1aeb417491c71b5e9e9593c1eb10bb56f0e9",
  "b7059a7ac907cd5965ebf254ec216d1d1cb58eb0205162d4c7ebd062cc893a5b",
  "be1a3c1b71afb65f93a62d8b9ec9e0d056cdbcfe4f22103350bb0662800c1ee5",
  "c2a60112db94185301c7b4d772a8200bf13a8e46f43d260d24dd5671d8b4f9dd",
  "c7e810aa5b0aeb79706f56790326183991bebc6d838edcd9cfed0d330cc54f1a",
  "cc0b8a95a883bc0b5f64a536de42349e0ce0673918a3c446255ddc8354887140",
  "d6dfc84ac61d68d4bf8cc460a65d5413cf269bc22fb51b4db6d208b13081ce18",
  "dd483ce6c83b72b01f5eb73b33f83731c037abec40924ba969c58164dbde5e44",
  "dd9a1b325db46b75a216370f190bfefc745ba73ddfdeb2fce82a0b61ed819cc9",
  "e3de5082f0c7a17311802fc8b7d175a21068874fadec6773b8b73b5d128d24c0",
  "e60894401f4685c85486fa249b995dcd8036401b3b30b2251455b2e05cac58cd",
  "ea91ef2895e43e99a6bdd29642469391dd71665471f09a8fb87a6f36c41c8269",
  "ec187a17a1a662a451a5d08f5bcb670f3be7f9fef211cb768d6a4e202b80ec80",
  "ed9a57b414b0e8155c03951f0f5f20e306631f708355e532f2bd5e07dee83172",
  "f7317e5e10ff561c93e9455a4c0fd3c3d040a35377f7df12fb863d07b3bc713a",
  "f850d59299f741d6318d2d393edc8ad06a99639430ae44fe7a565c741d837868",
  "fc31b4d727b363a75f6fe3eca421b0c7a5541a868144ebe132038f3d67e0d7d7",
  "fd78440895bdd9d7e77e6f07cee9d0e4ff79dbc0fb0854291eeb2c80d15fd925",
  "ff06535ac1029cca2fc2b86ac7355a7b4e0b8d839fc76b51d30833f4e1347ddc",
]);

export const DENIED_N: ReadonlySet<string> = new Set([
  "0325efebee212ed2fd26ef7744f7a6a19b8012b774b9f96c6f0474c9c899e0f6",
  "05fbf836f6ebb19f6d82d9c97c4dc0dd0013e7f22ebd9bcc343020deb79cbe12",
  "1e74ca66dad7af1ac3e13d5a5f0876018c724ef81c964f8057d74c5956a529a5",
  "1f5f0f5b433dd405691bfa977b051b6d82dd7c876cba335099202e7c97a036af",
  "216a5c5007c815053d8adeffb643a2f16dd87dbb2ed733b0d9a1979838431750",
  "29db6460a3d233d1660932c54c11badff770403c40b8d317d8140e6ec9fba7a0",
  "2de47b5f7eda92dd73649c08e6f727b1509ce146a802b5e1d4e1b5aa76823bca",
  "33655624715796ddbe01418128a5ff7bb36388d44212b75d8325127fa5c3fb54",
  "33a1d8e30a7a7657629961638ee08947a1f100e7242ba7b2f5fafa83c30fba5f",
  "33bd40aacd9b8487d813424da14199ca71034812ade7374cd04bd6e3d0cf19f5",
  "3591caf11783f25bd2e4288713ec8d6c53742c1f32f9faa83d92694d4798673f",
  "46838be4d9492f5fd425a54f8d419dc521b5c7ec331ac9f97644706a73ddc363",
  "4ea8e5933da5d36dbbd0feedd88b57376c461abfab634c6bdaed17c33a0010cd",
  "5212f096cebdf0e5c0fafeb813908e481a7a164902c11962b9ac6c2605fd11d6",
  "6d06e35153f4cd71c850cd106d93594019326fae459b82989a357dde73aced2b",
  "71079a0033b61796924ff5c5006c3cd7c626c3d2916262ed4974bd0ddd3c9d58",
  "83f0f88eee269a931732534c857a3443c9b59337f8b77a9236ec0d3d59effd86",
  "85ee6bbab3d78f36ff29c2ea452e9e336b17566ae609c208f048dde3c40da039",
  "89e76eba26fde3e47037309501c95b9cfb8afa2fb6c03bd7afeaee4fd7927078",
  "91def7f3885c6fc38140bca33f05a8dcac1cc9d8ed78e1082cfa0c9a9210d22f",
  "9db86d15e61fdc6f343fc12eecf37b5c8e157df4831b7e8217a33824ff59cd54",
  "ab0dd3205a1052e9093609ffbf5f2f614709bb350d077be44a0a4cad094f5f68",
  "c141ae8b92010cccde3ef82c508f20af3d9d16e056ad9141c8faf7194d416a05",
  "d386ec70ba8a3eec390366190fa30621bb23a4c7e7853e02a640165d3ddc1981",
  "d897b2d7603b3fdcec62f4b4549605aa90d6a6da32a03956b3d10ad2c3da01e3",
  "e259b9cf8a818497d31d8becdf7b5f10c392f73c587d3b3c9dadd9919536da15",
  "f5f5c838d9b0712e7f950649d8ec3342f3b7a3008d253ad033408e14b07cb85e",
]);

/** First-word hashes of multi-word denied phrases so n-gram hashing only runs when a prefix matches. */
export const FIRST_WORD_HASHES: ReadonlySet<string> = new Set([
  "07eadba2caeff4a13771cca52ab9181a2be455f45d88f6ec7c760c822c822721",
  "1508b697895abf03d55c3841f59236ab92c9ba6ba89795c8337fcf392fdee8b4",
  "222b0bd51fcef7e65c2e62db2ed65457013bab56be6fafeb19ee11d453153c80",
  "3644cb1007be9e1b14ab1654c02bf01c49b8155f64bca5089dd2ec8fd6942004",
  "586a866f990ab55e36decfffc2011f172e4452d5141c939a5436baffba11111d",
  "599853008653505aca7f0c8edf10eec8980cbd3255c6671ed0fb3178f1d047d8",
  "61098a4bf2a5e216533e5f2994d8f290308b310f2efa046548a96302afe412ea",
  "63866302165d1f77ebe4a18e27d0181869e682d375f4d5c864d92cfc17c71f81",
  "6ed8919ce20490a5e3ad8630a4fab69475297abd07db73918dd5f36fcfaeb11b",
  "6f021f0268d5dd0d4e286ad5202f57335f2a8cc568704c4f7865c97879443ef8",
  "8367cd66fdd136bba8ba23f8805bb050dd6289401c8ec3b0be44a3c233eef90d",
  "86e50149658661312a9e0b35558d84f6c6d3da797f552a9657fe0558ca40cdef",
  "948fe603f61dc036b5c596dc09fe3ce3f3d30dc90f024c85f3c82db2ccab679d",
  "9d87609a3584d3fca24b7084dc445c5b6f5b8ac2c6db3a1fb0d3ab7ffe27e042",
  "a60b85d409a01d46023f90741e01b79543a3cb1ba048eaefbe5d7a63638043bf",
  "aa33996d60e89311b4d1a920dae03c6d7fa3ae1956c52662e273aad4683e577f",
  "aa58b21b01d6b8a99c1a5856962dbac36c758a79dc0a77c2e013ce2c39ecdc8a",
  "b7c1c55f8aa0640a3c7ca8d5af950c7b7bfeeae74507cd27049f7c5795e862de",
  "bb668ca95563216088b98a62557fa1e26802563f3919ac78ae30533bb9ed422c",
  "d7b44809a0359169b755a7030186df928be6b79eff65dc6534e17aacbca31c49",
  "dafff407d7450f62b0dd0c413f9f0745d70071b8ba4d731d093804be0502184e",
  "df22016bdd63f389599331f364bc5064b1874b5cdd6c19ba52f4fab766274f2e",
  "df9fb226183955fb8d60a03c7286dbfa4bce8092675850f081850dc570ca1acf",
  "f78b6cb9224209fe21027f4f6addf57ef2fdf4392e9362095ea8de7377f5451e",
]);

/** Not text: the guard reads words, and these hold none it could read. */
export const BINARY_FILES =
  /\.(png|jpg|jpeg|webp|gif|ico|svg|woff2?|ttf|otf|eot|mp4|mov|mp3|wav|ogg|m4a|pdf|zip|gz|tar|icns|exe|dmg|dll|so|dylib|node|wasm|lock|snap|bin|p12|cer|der)$/i;
/** Files read by a person and let through: their hits are legal text or ordinary words, not a client. */
export const EXEMPT_FILES = new Set([
  "LICENSE",
  "NOTICE",
  "TRADEMARKS.md",
  "bun.lock",
  "apps/web/public/brands/README.md",
  "apps/web/public/connectors/README.md",
  "apps/server/runner/calibrate/docs/FONTES.md",
  "packages/engine/test/doug-team-leak.test.ts",
  "scripts/leak-names.ts",
]);

/**
 * A file's ordinary words that read as denied ones (a quote, a column pattern, cities of the official list): those
 * hashes alone, in that file.
 */
export const ORDINARY_WORDS: Readonly<Record<string, string | readonly string[]>> = {
  "docs/adr/0143-antigravity-brain.md": "fc31b4d727b363a75f6fe3eca421b0c7a5541a868144ebe132038f3d67e0d7d7",
  "packages/engine/src/databases/connections.ts": "1dac8da6118ead38d9debbabbff9917383a2eb5a04b2b186abd05f4534939166",
  "packages/engine/src/people/tables.gen.ts": [
    "ff06535ac1029cca2fc2b86ac7355a7b4e0b8d839fc76b51d30833f4e1347ddc",
    "fd78440895bdd9d7e77e6f07cee9d0e4ff79dbc0fb0854291eeb2c80d15fd925",
  ],
};

/** The public tunnel domain and setup option are product identifiers. Keep checking standalone
 * names, lookalike domains and every other word in the same file. */
function productIdentifiers(path: string, text: string) {
  if (!/mydoug/i.test(text)) return text;
  let source = text.replace(/\bmydoug\\?\.app\b(?![-\w]|\.[\w-])/gi, "dougbot.app");
  if (path === "packages/client/src/lib/tunnel-name.ts") source = source.replace("|mydoug|", "|dougbot|");
  if (path.startsWith("packages/setup/") || path === "install.sh" || path === "SELF_HOSTING.md") {
    source = source.replace(/--mydoug\b/g, "--tunnel").replace(/\bMYDOUG\b|DOUGBOT_SETUP_MYDOUG/g, "TUNNEL");
    if (path.endsWith(".ts")) {
      source = source.replace(/(?<=\.|const |\(|\{ )mydoug\b|\bmydoug(?=\??:)/g, "tunnel");
    }
  }
  return source;
}

const mergedDeniedCache = new WeakMap<ReadonlySet<string>, ReadonlySet<string>>();

function mergedDenied1(more?: ReadonlySet<string>): ReadonlySet<string> {
  if (!more || more.size === 0) return DENIED_1;
  let merged = mergedDeniedCache.get(more);
  if (!merged) {
    merged = new Set([...DENIED_1, ...more]);
    mergedDeniedCache.set(more, merged);
  }
  return merged;
}

export const namesIn = (path: string, text: string, cache?: Map<string, string>, more?: ReadonlySet<string>) => {
  const leaks = findHashedLeaks(
    productIdentifiers(path, text),
    mergedDenied1(more),
    DENIED_N,
    FIRST_WORD_HASHES,
    cache,
  );
  if (leaks.length === 0) return leaks;
  const ordinary = ORDINARY_WORDS[path];
  if (!ordinary) return leaks;
  if (typeof ordinary === "string") return leaks.filter((leak) => leak !== `1-gram:${ordinary}`);
  return leaks.filter((leak) => !ordinary.some((hash) => leak === `1-gram:${hash}`));
};

export const exemptFromNames = (path: string) =>
  EXEMPT_FILES.has(path) ||
  BINARY_FILES.test(path) ||
  path.startsWith("apps/desktop/resources/licenses/") ||
  path.endsWith(".source.json");

export const nameHash = (s: string) => createHash("sha256").update(s).digest("hex");

/** Open-addressed table caching per-word verdicts (safe vs hit) without storing 64-char SHA-256 hex for safe words. */
class SafeWordTable {
  private cap = 1024;
  private mask = 1023;
  private count = 0;
  private keys: (string | undefined)[] = new Array(1024);
  private hashes = new Uint32Array(1024);
  /** 0 = empty, 1 = safe (not in denied1 or firstWordHashes), 2 = hit (SHA-256 stored in `hits`). */
  private states = new Uint8Array(1024);
  private hits = new Map<string, string>();

  private grow() {
    const oldKeys = this.keys;
    const oldHashes = this.hashes;
    const oldStates = this.states;
    const nextCap = this.cap << 1;
    const nextMask = nextCap - 1;
    const nextKeys: (string | undefined)[] = new Array(nextCap);
    const nextHashes = new Uint32Array(nextCap);
    const nextStates = new Uint8Array(nextCap);
    for (let i = 0; i < oldKeys.length; i++) {
      const k = oldKeys[i];
      if (k === undefined) continue;
      const h = oldHashes[i] as number;
      let slot = h & nextMask;
      while (nextKeys[slot] !== undefined) slot = (slot + 1) & nextMask;
      nextKeys[slot] = k;
      nextHashes[slot] = h;
      nextStates[slot] = oldStates[i] as number;
    }
    this.cap = nextCap;
    this.mask = nextMask;
    this.keys = nextKeys;
    this.hashes = nextHashes;
    this.states = nextStates;
  }

  /** Probes an ASCII slice `[start, end)` in `text` (lowercased on the fly) with zero substring allocation on hit. */
  lookupAscii(text: string, start: number, len: number, h: number): { state: number; key?: string; hash?: string } {
    const keys = this.keys;
    const hashes = this.hashes;
    const mask = this.mask;
    let slot = h & mask;
    while (true) {
      const k = keys[slot];
      if (k === undefined) return { state: 0 };
      if (hashes[slot] === h && k.length === len) {
        let eq = true;
        for (let i = 0; i < len; i++) {
          let c = text.charCodeAt(start + i);
          if (c >= 65 && c <= 90) c |= 32;
          if (c !== k.charCodeAt(i)) {
            eq = false;
            break;
          }
        }
        if (eq) {
          const state = this.states[slot] as number;
          return state === 1 ? { state: 1 } : { state: 2, key: k, hash: this.hits.get(k) };
        }
      }
      slot = (slot + 1) & mask;
    }
  }

  lookupWord(word: string, h: number): { state: number; hash?: string } {
    const keys = this.keys;
    const hashes = this.hashes;
    const mask = this.mask;
    let slot = h & mask;
    while (true) {
      const k = keys[slot];
      if (k === undefined) return { state: 0 };
      if (hashes[slot] === h && k === word) {
        const state = this.states[slot] as number;
        return state === 1 ? { state: 1 } : { state: 2, hash: this.hits.get(k) };
      }
      slot = (slot + 1) & mask;
    }
  }

  insert(word: string, h: number, hitHash: string | null) {
    if ((this.count + 1) * 2 > this.cap) this.grow();
    const keys = this.keys;
    const mask = this.mask;
    let slot = h & mask;
    while (keys[slot] !== undefined) {
      if (this.hashes[slot] === h && keys[slot] === word) {
        if (hitHash !== null) {
          this.states[slot] = 2;
          this.hits.set(word, hitHash);
        }
        return;
      }
      slot = (slot + 1) & mask;
    }
    keys[slot] = word;
    this.hashes[slot] = h;
    this.states[slot] = hitHash === null ? 1 : 2;
    if (hitHash !== null) this.hits.set(word, hitHash);
    this.count++;
  }
}

const tableByCache = new WeakMap<
  Map<string, string>,
  WeakMap<ReadonlySet<string>, WeakMap<ReadonlySet<string>, SafeWordTable>>
>();

function safeTableFor(
  cache: Map<string, string> | undefined,
  denied1: ReadonlySet<string>,
  firstWordHashes: ReadonlySet<string>,
): SafeWordTable {
  if (!cache) return new SafeWordTable();
  let byD1 = tableByCache.get(cache);
  if (!byD1) {
    byD1 = new WeakMap();
    tableByCache.set(cache, byD1);
  }
  let byFirst = byD1.get(denied1);
  if (!byFirst) {
    byFirst = new WeakMap();
    byD1.set(denied1, byFirst);
  }
  let table = byFirst.get(firstWordHashes);
  if (!table) {
    table = new SafeWordTable();
    byFirst.set(firstWordHashes, table);
  }
  return table;
}

const IS_ASCII_ALNUM = new Uint8Array(128);
for (let c = 48; c <= 57; c++) IS_ASCII_ALNUM[c] = 1;
for (let c = 65; c <= 90; c++) IS_ASCII_ALNUM[c] = 1;
for (let c = 97; c <= 122; c++) IS_ASCII_ALNUM[c] = 1;

function fnv1aLower(word: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < word.length; i++) h = Math.imul(h ^ word.charCodeAt(i), 16777619) >>> 0;
  return h;
}

function normalizeNonAsciiRun(run: string): string[] {
  const cleaned = run
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const out: string[] = [];
  let i = 0;
  while (i < cleaned.length) {
    let c = cleaned.charCodeAt(i);
    if (c >= 128 || IS_ASCII_ALNUM[c] === 0) {
      i++;
      continue;
    }
    const start = i;
    while (i < cleaned.length) {
      c = cleaned.charCodeAt(i);
      if (c >= 128 || IS_ASCII_ALNUM[c] === 0) break;
      i++;
    }
    out.push(cleaned.slice(start, i));
  }
  return out;
}

/** Reads up to `need` normalized words starting after the current token position (used only on `firstWordHashes` hits). */
function peekNextWords(
  text: string,
  fromPos: number,
  tailSubwords: string[] | null,
  tailIndex: number,
  need: number,
): string[] {
  const out: string[] = [];
  if (tailSubwords) {
    for (let j = tailIndex; j < tailSubwords.length && out.length < need; j++) {
      out.push(tailSubwords[j] as string);
    }
  }
  const n = text.length;
  let i = fromPos;
  while (i < n && out.length < need) {
    let c = text.charCodeAt(i);
    if (c < 128 && IS_ASCII_ALNUM[c] === 0) {
      i++;
      continue;
    }
    const start = i;
    let nonAscii = false;
    while (i < n) {
      c = text.charCodeAt(i);
      if (c < 128) {
        if (IS_ASCII_ALNUM[c] === 0) break;
      } else {
        nonAscii = true;
      }
      i++;
    }
    if (!nonAscii) {
      out.push(text.slice(start, i).toLowerCase());
    } else {
      for (const w of normalizeNonAsciiRun(text.slice(start, i))) {
        out.push(w);
        if (out.length >= need) break;
      }
    }
  }
  return out;
}

export function findHashedLeaks(
  text: string,
  denied1: ReadonlySet<string> = DENIED_1,
  deniedN: ReadonlySet<string> = DENIED_N,
  firstWordHashes: ReadonlySet<string> = FIRST_WORD_HASHES,
  cache?: Map<string, string>,
): string[] {
  const table = safeTableFor(cache, denied1, firstWordHashes);
  const found = new Set<string>();
  const checkWord = (w1: string, h1: string, afterPos: number, tailSubwords: string[] | null, tailIndex: number) => {
    if (denied1.has(h1)) found.add(`1-gram:${h1}`);
    if (!firstWordHashes.has(h1)) return;
    const next = peekNextWords(text, afterPos, tailSubwords, tailIndex, 3);
    if (next.length === 0) return;
    let phrase = w1;
    for (let k = 0; k < next.length; k++) {
      phrase += ` ${next[k]}`;
      const hn = nameHash(phrase);
      if (deniedN.has(hn)) found.add(`${k + 2}-gram:${hn}`);
    }
  };

  const n = text.length;
  let i = 0;
  while (i < n) {
    let c = text.charCodeAt(i);
    if (c < 128 && IS_ASCII_ALNUM[c] === 0) {
      i++;
      continue;
    }
    const start = i;
    let h = 0x811c9dc5;
    let nonAscii = false;
    while (i < n) {
      c = text.charCodeAt(i);
      if (c < 128) {
        if (IS_ASCII_ALNUM[c] === 0) break;
        if (!nonAscii) {
          const lc = c >= 65 && c <= 90 ? c | 32 : c;
          h = Math.imul(h ^ lc, 16777619) >>> 0;
        }
      } else {
        nonAscii = true;
      }
      i++;
    }
    if (!nonAscii) {
      const len = i - start;
      const probed = table.lookupAscii(text, start, len, h);
      if (probed.state === 1) continue;
      if (probed.state === 2) {
        checkWord(probed.key as string, probed.hash as string, i, null, 0);
        continue;
      }
      const w1 = text.slice(start, i).toLowerCase();
      const h1 = cache?.get(w1) ?? nameHash(w1);
      if (denied1.has(h1) || firstWordHashes.has(h1)) {
        table.insert(w1, h, h1);
        checkWord(w1, h1, i, null, 0);
      } else {
        table.insert(w1, h, null);
      }
    } else {
      const subwords = normalizeNonAsciiRun(text.slice(start, i));
      for (let s = 0; s < subwords.length; s++) {
        const w1 = subwords[s] as string;
        const wh = fnv1aLower(w1);
        const probed = table.lookupWord(w1, wh);
        if (probed.state === 1) continue;
        if (probed.state === 2) {
          checkWord(w1, probed.hash as string, i, subwords, s + 1);
          continue;
        }
        const h1 = cache?.get(w1) ?? nameHash(w1);
        if (denied1.has(h1) || firstWordHashes.has(h1)) {
          table.insert(w1, wh, h1);
          checkWord(w1, h1, i, subwords, s + 1);
        } else {
          table.insert(w1, wh, null);
        }
      }
    }
  }
  return [...found];
}
