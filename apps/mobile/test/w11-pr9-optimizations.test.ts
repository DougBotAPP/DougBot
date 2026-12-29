import { describe, expect, test } from "bun:test";
import { pbkdf2Sync } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { RunConsultation } from "@dougbot/client";
import { asExchanges, firstOfRun, groupsByRun } from "@dougbot/client/lib/consult-group";
import { DB_FONTES_DEFAULT, DB_FONTES_IOS, dbFontesFor } from "../src/brand/tokens";
import { hashPinAsyncWith, verifyPinHashAsync } from "../src/features/app-lock/pin";
import { consultIndexOf, firstMessageIdByRunOf, firstMessageIdForRun } from "../src/features/chat/consult-index";
import { pipelineOrdered, runWithConcurrency } from "../src/lib/concurrency";

const ROOT = join(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const mobileRequire = createRequire(join(ROOT, "package.json"));

/** Reads OpenType `name` table record ID 6 (PostScript font name) directly from a TTF buffer. */
function readTtfPostScriptName(buf: Buffer): string {
  const numTables = buf.readUInt16BE(4);
  let nameOffset = 0;
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    if (buf.toString("ascii", rec, rec + 4) === "name") {
      nameOffset = buf.readUInt32BE(rec + 8);
      break;
    }
  }
  const count = buf.readUInt16BE(nameOffset + 2);
  const strOffset = nameOffset + buf.readUInt16BE(nameOffset + 4);
  let fallback = "";
  for (let i = 0; i < count; i++) {
    const rec = nameOffset + 6 + i * 12;
    const platformId = buf.readUInt16BE(rec);
    const nameId = buf.readUInt16BE(rec + 6);
    const length = buf.readUInt16BE(rec + 8);
    const offset = buf.readUInt16BE(rec + 10);
    if (nameId !== 6) continue;
    const slice = buf.subarray(strOffset + offset, strOffset + offset + length);
    if (platformId === 3 || platformId === 0) {
      let out = "";
      for (let j = 0; j < slice.length; j += 2) out += String.fromCharCode(slice.readUInt16BE(j));
      return out;
    }
    fallback = slice.toString("latin1");
  }
  return fallback;
}

describe("Native PBKDF2-HMAC-SHA256 App Lock parity & fallback", () => {
  test("native PBKDF2-HMAC-SHA256 digest is byte-identical to pure-JS @noble/hashes", async () => {
    let nativeCalls = 0;
    const nativeSimulator = async (password: string, salt: Uint8Array, iterations: number, keyLength: number) => {
      nativeCalls++;
      return new Uint8Array(pbkdf2Sync(password, salt, iterations, keyLength, "sha256"));
    };
    for (const pin of ["000000", "258013", "123456", "908172"]) {
      const salt = new Uint8Array(16).map((_, i) => (i * 19 + pin.length) & 0xff);
      const fixedSalt = () => salt;
      const fromJs = await hashPinAsyncWith(fixedSalt, pin, 2_000);
      const fromNative = await hashPinAsyncWith(fixedSalt, pin, 2_000, nativeSimulator);
      expect(fromNative).toEqual(fromJs);
      expect(await verifyPinHashAsync(fromJs, pin, nativeSimulator)).toBe(true);
      expect(await verifyPinHashAsync(fromNative, pin)).toBe(true);
      expect(await verifyPinHashAsync(fromNative, "999999", nativeSimulator)).toBe(false);
    }
    expect(nativeCalls).toBe(12);
  });

  test("falls back seamlessly to pure-JS PBKDF2 when native deriver throws, returns null, or returns wrong length", async () => {
    const salt = new Uint8Array(16).fill(0x5a);
    const fixedSalt = () => salt;
    const expected = await hashPinAsyncWith(fixedSalt, "432198", 1_000);
    const failing = async () => {
      throw new Error("module unavailable");
    };
    const returningNull = async () => null;
    const wrongLength = async () => new Uint8Array(16);

    expect(await hashPinAsyncWith(fixedSalt, "432198", 1_000, failing)).toEqual(expected);
    expect(await hashPinAsyncWith(fixedSalt, "432198", 1_000, returningNull)).toEqual(expected);
    expect(await hashPinAsyncWith(fixedSalt, "432198", 1_000, wrongLength)).toEqual(expected);
    expect(await verifyPinHashAsync(expected, "432198", failing)).toBe(true);
    expect(await verifyPinHashAsync(expected, "432198", returningNull)).toBe(true);
    expect(await verifyPinHashAsync(expected, "432198", wrongLength)).toBe(true);
  });

  test("local Expo module defines async native PBKDF2 on both iOS (CommonCrypto) and Android (JCE)", () => {
    const config = JSON.parse(read("modules/pbkdf2/expo-module.config.json"));
    expect(config).toEqual({
      platforms: ["apple", "android"],
      apple: { modules: ["Pbkdf2Module"] },
      android: { modules: ["app.dougbot.pbkdf2.Pbkdf2Module"] },
    });
    const swift = read("modules/pbkdf2/ios/Pbkdf2Module.swift");
    expect(swift).toContain('Name("Pbkdf2")');
    expect(swift).toContain('AsyncFunction("deriveKey")');
    expect(swift).toContain("CCKeyDerivationPBKDF");
    expect(swift).toContain("kCCPRFHmacAlgSHA256");

    const kotlin = read("modules/pbkdf2/android/src/main/java/app/dougbot/pbkdf2/Pbkdf2Module.kt");
    expect(kotlin).toContain("package app.dougbot.pbkdf2");
    expect(kotlin).toContain('Name("Pbkdf2")');
    expect(kotlin).toContain('AsyncFunction("deriveKey")');
    expect(kotlin).toContain('SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")');
    expect(kotlin).toContain("spec.clearPassword()");

    expect(read("src/features/app-lock/store.ts")).toContain("deriveKey: nativeDerivePbkdf2");
  });
});

describe("iOS Frame-0 native fonts", () => {
  test("every iOS PostScript font name matches OpenType name ID 6 in the bundled TTF", () => {
    const bundled: [keyof typeof DB_FONTES_IOS, string][] = [
      ["titulo800", "@expo-google-fonts/manrope/800ExtraBold/Manrope_800ExtraBold.ttf"],
      ["titulo700", "@expo-google-fonts/manrope/700Bold/Manrope_700Bold.ttf"],
      ["titulo500", "@expo-google-fonts/manrope/500Medium/Manrope_500Medium.ttf"],
      ["texto400", "@expo-google-fonts/inter/400Regular/Inter_400Regular.ttf"],
      ["texto500", "@expo-google-fonts/inter/500Medium/Inter_500Medium.ttf"],
      ["texto600", "@expo-google-fonts/inter/600SemiBold/Inter_600SemiBold.ttf"],
      ["texto700", "@expo-google-fonts/inter/700Bold/Inter_700Bold.ttf"],
      ["codigo400", "@expo-google-fonts/jetbrains-mono/400Regular/JetBrainsMono_400Regular.ttf"],
      ["codigo500", "@expo-google-fonts/jetbrains-mono/500Medium/JetBrainsMono_500Medium.ttf"],
    ];
    for (const [token, pkgPath] of bundled) {
      const ttfPath = mobileRequire.resolve(pkgPath);
      const psName = readTtfPostScriptName(readFileSync(ttfPath));
      expect(DB_FONTES_IOS[token]).toBe(psName);
    }
    expect(dbFontesFor("ios")).toBe(DB_FONTES_IOS);
    expect(dbFontesFor("android")).toBe(DB_FONTES_DEFAULT);
    expect(dbFontesFor("web")).toBe(DB_FONTES_DEFAULT);
    expect(dbFontesFor(undefined)).toBe(DB_FONTES_DEFAULT);
  });

  test("native fonts.ts returns true synchronously with zero TTF imports; fonts.web.ts keeps useFonts", () => {
    const nativeFonts = read("src/providers/fonts.ts");
    expect(nativeFonts).toContain("return true;");
    expect(nativeFonts).not.toContain("@expo-google-fonts");
    expect(nativeFonts).not.toContain("useFonts");

    const webFonts = read("src/providers/fonts.web.ts");
    expect(webFonts).toContain("useFonts(FONT_MAP)");
    expect(webFonts).toContain("@expo-google-fonts/manrope");
    expect(webFonts).toContain("@expo-google-fonts/inter");
    expect(webFonts).toContain("@expo-google-fonts/jetbrains-mono");
  });
});

describe("ConsultGroup WeakMap indexing & shared clock", () => {
  const mkConsult = (id: string, runId: string, createdAt: string, agentId = "a1", consultedAgentId = "a2") =>
    ({
      id,
      runId,
      agentId,
      consultedAgentId,
      consultedRunId: `cr-${id}`,
      status: "answered",
      kind: "question",
      question: "q",
      answer: "a",
      waiting: null,
      waitingSince: null,
      createdAt,
      answeredAt: createdAt,
      expiresAt: createdAt,
    }) as unknown as RunConsultation;

  test("consultIndexOf caches per snapshot identity and matches groupsByRun(asExchanges(list)) exactly", () => {
    const list = [
      mkConsult("c1", "r1", "2026-12-01T10:00:00.000Z"),
      mkConsult("c2", "r2", "2026-12-01T10:01:00.000Z"),
      mkConsult("c3", "r3", "2026-12-01T10:30:00.000Z", "a1", "a3"),
    ];
    const first = consultIndexOf(list);
    const second = consultIndexOf(list);
    expect(second).toBe(first);
    expect(first.byRun).toEqual(groupsByRun(asExchanges(list)));
    expect([...first.idSet]).toEqual(["c1", "c2", "c3"]);
    expect(first.byId.get("c2")?.id).toBe("c2");
    expect(consultIndexOf([...list])).not.toBe(first);
  });

  test("firstMessageIdForRun matches firstOfRun([...messages, ...thread], runId) with zero copies", () => {
    const main = [
      { id: "m2", agentRunId: "r1", createdAt: "2026-12-01T10:02:00.000Z" },
      { id: "m1", agentRunId: "r1", createdAt: "2026-12-01T10:01:00.000Z" },
      { id: "m3", agentRunId: "r2", createdAt: "2026-12-01T10:05:00.000Z" },
      { id: "m4", agentRunId: null, createdAt: "2026-12-01T10:00:00.000Z" },
    ];
    const thread = [
      { id: "t1", agentRunId: "r2", createdAt: "2026-12-01T10:03:00.000Z" },
      { id: "t2", agentRunId: "r1", createdAt: "2026-12-01T10:01:00.000Z" }, // tie: main wins
      { id: "t3", agentRunId: "r3", createdAt: "2026-12-01T10:09:00.000Z" },
    ];
    expect(firstMessageIdByRunOf(main)).toBe(firstMessageIdByRunOf(main));
    for (const runId of ["r1", "r2", "r3", "missing"]) {
      expect(firstMessageIdForRun(main, thread, runId)).toBe(firstOfRun([...main, ...thread], runId));
    }
  });

  test("ConsultGroup and WorkLine use shared useNow without local setInterval timers", () => {
    const consult = read("src/features/chat/ConsultGroup.tsx");
    expect(consult).not.toContain("setInterval(");
    expect(consult).toContain("useNow(1000, live)");
    expect(consult).toContain("useNow(1000, anyOpen)");

    const work = read("src/features/chat/WorkLine.tsx");
    expect(work).not.toContain("setInterval(");
    expect(work).toContain("useNow(30_000, live)");
  });
});

describe("Bounded concurrency & strict gallery ordering", () => {
  test("runWithConcurrency caps in-flight work at limit and preserves result order", async () => {
    let active = 0;
    let peak = 0;
    const items = Array.from({ length: 20 }, (_, i) => i);
    const out = await runWithConcurrency(items, 6, async (x) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, (20 - x) % 7));
      active--;
      return x * 10;
    });
    expect(peak).toBe(6);
    expect(out).toEqual(items.map((x) => x * 10));
  });

  test("pipelineOrdered downloads concurrently up to limit while committing strictly in index order", async () => {
    let activePrep = 0;
    let peakPrep = 0;
    let activeCommit = 0;
    let peakCommit = 0;
    const committed: number[] = [];
    const results: [number, boolean][] = [];
    const items = Array.from({ length: 18 }, (_, i) => i);

    const summary = await pipelineOrdered(
      items,
      6,
      async (n) => {
        activePrep++;
        peakPrep = Math.max(peakPrep, activePrep);
        // Deliberately make earlier items slower than later items to stress ordering.
        await new Promise((r) => setTimeout(r, (5 - (n % 6) + 1) * 3));
        activePrep--;
        if (n === 7) throw new Error("download failed");
        return `uri-${n}`;
      },
      async (uri, n) => {
        activeCommit++;
        peakCommit = Math.max(peakCommit, activeCommit);
        try {
          await new Promise((r) => setTimeout(r, 1));
          expect(uri).toBe(`uri-${n}`);
          if (n === 12) throw new Error("gallery write failed");
          committed.push(n);
        } finally {
          activeCommit--;
        }
      },
      (ok, i) => results.push([i, ok]),
    );

    expect(peakPrep).toBeGreaterThan(1);
    expect(peakPrep).toBeLessThanOrEqual(6);
    expect(peakCommit).toBe(1);
    expect(committed).toEqual(items.filter((n) => n !== 7 && n !== 12));
    expect(results.map(([i]) => i)).toEqual(items);
    expect(summary).toEqual({ succeeded: 16, failed: 2 });
  });

  test("source.ts, ChannelMembers.tsx, and ConnectAi.tsx use bounded concurrency 6 and batched setLinked", () => {
    expect(read("src/features/files/source.ts")).toContain("pipelineOrdered(\n      pictures,\n      6,");
    expect(read("src/features/chat/ChannelMembers.tsx")).toContain("runWithConcurrency([...selected], 6,");
    const connect = read("src/features/ai/ConnectAi.tsx");
    expect(connect).toContain("runWithConcurrency(to, 6,");
    expect(connect).toContain("setLinked((l) => [...l, ...succeeded])");
  });
});

describe("Virtualized screens, hoisted hooks, Android Kotlin, Apple Watch & Live Activity invariants", () => {
  test("IssuesScreen, RoutinesScreen, PortalScreen, AuditScreen, ImageViewer, WhatsAppChatsScreen, TeamNowScreen", () => {
    const issues = read("src/features/issues/IssuesScreen.tsx");
    expect(issues).toContain("<PushedLargeTitleList");
    expect(issues).toContain("useUnreadTasks(orgId)");
    expect(issues).toContain("function AdminTeamView(");
    expect(issues).toContain("function MemberTeamView(");
    const adminBody = issues.slice(
      issues.indexOf("function AdminTeamView("),
      issues.indexOf("function MemberTeamView("),
    );
    expect(adminBody).not.toContain("useIssues(");

    const routines = read("src/features/routines/RoutinesScreen.tsx");
    expect(routines).toContain("<PushedLargeTitleList");
    expect(routines).toContain("useRoutineMenuOpener");
    const rowBody = routines.slice(routines.indexOf("const RoutineListRow = memo("));
    expect(rowBody).not.toContain("useNamesComputers(");
    expect(rowBody).not.toContain("useRoutineMenu(");

    const viewer = read("src/features/files/ImageViewer.tsx");
    expect(viewer).toContain("useMemo(() => decodeFileList(rawFiles), [rawFiles])");
    expect(viewer).toContain("windowSize={3}");
    expect(viewer).toContain("const Thumb = memo(");

    const qr = read("src/features/files/DeliveryKit.tsx");
    expect(qr).toContain("QR_SETTLE_MS = 350");
    expect(qr).toContain("Image.getCachePathAsync(copy.cacheKey)");

    const portal = read("src/features/portal/PortalScreen.tsx");
    expect(portal).toContain("virtualList={virtualList}");
    expect(portal).toContain("useMemo(() => new Map(clients.map(");

    const audit = read("src/features/settings/AuditScreen.tsx");
    expect(audit).toContain("<FlatList");
    expect(audit).toContain("const AuditRowView = memo(");

    const wa = read("src/features/whatsapp/WhatsAppChatsScreen.tsx");
    expect(wa).toContain("getItemLayout={getChatLayout}");

    const teamNow = read("src/features/agents/TeamNowScreen.tsx");
    expect(teamNow).toContain("const workByAgent = useMemo(");
    expect(teamNow).toContain("const waitingByAgent = useMemo(");
  });

  test("Android PDF cache & PdfPages query caching + getItemLayout", () => {
    const kt = read("modules/device-files/android/src/main/java/app/dougbot/devicefiles/DeviceFilesModule.kt");
    expect(kt).toContain("private class CachedPdf(");
    expect(kt).toContain("synchronized(pdfLock)");
    expect(kt).toContain("OnDestroy {");
    expect(kt).toContain("BufferedOutputStream(part.outputStream(), 32768)");

    const pdf = read("src/features/files/PdfPages.tsx");
    expect(pdf).toContain("PDF_CACHE_GC_MS = 5 * 60_000");
    expect(pdf).toContain("getItemLayout={getItemLayout}");
    expect(pdf).toContain("prev.width === w && prev.height === h ? prev :");
  });

  test("AndroidStageView coalesces props in flush() via OnViewDidUpdateProps with preallocated buffers", () => {
    const view = read("modules/android-stage/android/src/main/java/app/dougbot/androidstage/AndroidStageView.kt");
    expect(view).toContain("private val stopColors = IntArray(OFFSETS.size)");
    expect(view).toContain("private val shaderMatrix = Matrix()");
    expect(view).toContain("fun flush()");
    const glowBody = view.slice(view.indexOf("private fun glow("), view.indexOf("private fun parse("));
    expect(glowBody).not.toContain("IntArray(");
    expect(glowBody).not.toContain("Matrix()");

    const mod = read("modules/android-stage/android/src/main/java/app/dougbot/androidstage/AndroidStageModule.kt");
    expect(mod).toContain("OnViewDidUpdateProps { view: AndroidStageView ->");
    expect(mod).toContain("view.flush()");
  });

  test("Apple Watch isolates audioLevel in WatchAudioMeter, caches ISO8601 formatters, and pre-groups agents/runs", () => {
    const store = read("targets/watch/Services/WatchStore.swift");
    expect(store).toContain("final class WatchAudioMeter: ObservableObject");
    expect(store).toContain("let audioMeter = WatchAudioMeter()");
    expect(store).not.toContain("@Published var audioLevel");
    expect(store).toContain("private(set) var agentsById: [String: WatchAgent]");
    expect(store).toContain("private(set) var runsByAgent: [String: [WatchActiveRun]]");

    const api = read("targets/watch/Services/WatchAPIClient.swift");
    expect(api).toContain("private static let isoParser = CachedISO8601Parser()");
    expect(api).toContain("let runsByAgent = Dictionary(grouping: runs, by: \\.agentId)");

    const root = read("targets/watch/Views/WatchRootView.swift");
    expect(root).toContain(".environmentObject(store.audioMeter)");

    const call = read("targets/watch/Views/LiveCallView.swift");
    const callBody = call.slice(0, call.indexOf("private struct LiveAuroraGlow:"));
    expect(callBody).not.toContain("audioMeter");
    expect(callBody).not.toContain("audioLevel");
  });

  test("Live Activity & WatchBridge run face I/O asynchronously, reuse a single Skia surface, and cache WidgetKit images", () => {
    const liveMod = read("modules/live-activity/ios/LiveActivityModule.swift");
    expect(liveMod).toContain('AsyncFunction("saveFace")');
    expect(liveMod).toContain("DispatchQueue.global(qos: .utility).async");
    expect(liveMod).toContain("private static let folder: URL?");

    const watchMod = read("modules/watch-bridge/ios/WatchBridgeModule.swift");
    expect(watchMod).toContain('AsyncFunction("transferFace")');
    expect(watchMod).toContain("private static let facesFolder: URL?");

    const face = read("src/features/live-activity/face.ts");
    expect(face).toContain("renderFaceOnSurface");
    expect(face).toContain("live-face-hashes.json");
    expect(face).toContain("liveActivities.saveFace(file, png)");

    const dougLook = read("targets/live-activity/DougLook.swift");
    expect(dougLook).toContain("private static let folder: URL?");
    expect(dougLook).toContain("NSCache<NSString, UIImage>");
    expect(dougLook).toContain("store.countLimit = 12");

    const watchWidget = read("targets/watch-widget/DougWatchWidget.swift");
    expect(watchWidget).toContain("private static let facesFolder: URL?");
    expect(watchWidget).toContain("NSCache<NSString, UIImage>");
    expect(watchWidget).toContain("store.countLimit = 12");
  });
});
