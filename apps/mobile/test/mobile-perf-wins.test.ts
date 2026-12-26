import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { WalletHistory } from "@dougbot/client";
import { botPoseAt } from "@dougbot/ui/motion/bot-motion";
import { SOLTA } from "@dougbot/ui/motion/doug-face";
import { WALK } from "@dougbot/ui/motion/doug-walk";
import type { TFunction } from "i18next";
import { parseInline } from "../src/features/chat/logic";
import { blurCropRect } from "../src/features/chat/print-blur";
import { stoppedByLimit } from "../src/features/chats/row-status";
import { featureKeysEn } from "../src/features/i18n/keys.en";
import { type EmptyPlace, firstUseCopy } from "../src/features/shared/first-use";
import { historyLines, monthName } from "../src/features/wallet/logic";
import {
  EYES_IN_MATRIX,
  walkAllMatrix,
  walkPoseMatrix,
  walkTileMatrix,
  ZERO_MATRIX,
} from "../src/ui/motion/walk-matrix";

const MOBILE_ROOT = join(import.meta.dir, "..");
const readMobile = (rel: string) => readFileSync(join(MOBILE_ROOT, rel), "utf8");

/** Strip line and block comments when verifying source code calls. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

/** Exact reference 3x3 row-major matrix multiplication (matches Skia `Matrix.concat`). */
function mul3(a: readonly number[], b: readonly number[]): number[] {
  const out = new Array<number>(9).fill(0);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      out[r * 3 + c] =
        (a[r * 3] ?? 0) * (b[c] ?? 0) + (a[r * 3 + 1] ?? 0) * (b[3 + c] ?? 0) + (a[r * 3 + 2] ?? 0) * (b[6 + c] ?? 0);
    }
  }
  return out;
}

const translate3 = (x: number, y: number) => [1, 0, x, 0, 1, y, 0, 0, 1];
const scale3 = (sx: number, sy: number = sx) => [sx, 0, 0, 0, sy, 0, 0, 0, 1];
const rotate3 = (rad: number) => {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [c, -s, 0, s, c, 0, 0, 0, 1];
};

describe("1. Cold-boot module decoupling (first-use, WideShell, sounds)", () => {
  test("firstUseCopy matches featureKeysEn.empty for every place, role, and workspace mode without runtime import", () => {
    const src = readMobile("src/features/shared/first-use.ts");
    expect(src).toContain('import type { featureKeysEn } from "../i18n/keys.en"');
    expect(src).not.toMatch(/^import\s+\{\s*featureKeysEn\s*\}/m);

    const places = Object.keys(featureKeysEn.empty) as EmptyPlace[];
    expect(places.length).toBeGreaterThanOrEqual(22);

    for (const place of places) {
      const words = featureKeysEn.empty[place] as Record<string, string>;
      for (const acts of [true, false]) {
        for (const personal of [true, false]) {
          const viewer = !acts && "viewerTitle" in words;
          const baseTitle = viewer ? "viewerTitle" : "title";
          const baseText = viewer ? "viewerText" : "text";
          const expectedTitle = personal && `${baseTitle}Personal` in words ? `${baseTitle}Personal` : baseTitle;
          const expectedText = personal && `${baseText}Personal` in words ? `${baseText}Personal` : baseText;
          expect(firstUseCopy(place, acts, personal)).toEqual({
            title: `mobile.empty.${place}.${expectedTitle}`,
            text: `mobile.empty.${place}.${expectedText}`,
          });
        }
      }
    }
  });

  test("WideShell lazily loads tablet-only secondary screens instead of top-level phone imports", () => {
    const src = readMobile("src/features/wide/WideShell.tsx");
    expect(src).not.toMatch(/^import\s+\{[^}]*PortalScreen/m);
    expect(src).not.toMatch(/^import\s+\{[^}]*ReviewsScreen/m);
    expect(src).not.toMatch(/^import\s+\{[^}]*ToolsScreen/m);
    expect(src).toContain("PAGE_LOADERS");
    expect(src).toContain("resolvePage(");
  });

  test("sounds.ts wraps all 35 MP3 requires in lazy thunks and defers audio mode IPC until play()", () => {
    const src = readMobile("src/lib/sounds.ts");
    const eagerRequires = src.match(/(?<!=>\s)require\("@dougbot\/ui\/sfx\/files\//g) ?? [];
    expect(eagerRequires.length).toBe(0);
    const lazyRequires = src.match(/=>\s*require\("@dougbot\/ui\/sfx\/files\//g) ?? [];
    expect(lazyRequires.length).toBe(35);
    expect(src).toContain("ensureAudioMode()");
    const hookSlice = src.slice(src.indexOf("export function useSounds("));
    expect(hookSlice).not.toContain("setAudioModeAsync");
  });
});

describe("2. Idle Skia GPU surface gating (NoticeIsland, IslandGlass, PullDoug)", () => {
  test("NoticeIsland mounts outer Skia canvas and shader only when expanded, dragging, or rippling", () => {
    const src = readMobile("src/features/island/NoticeIsland.tsx");
    expect(src).toContain(
      'const wantsOuterCanvas = !simple && !reducedMotion && shape !== "none" && (expanded || dragging || rippling);',
    );
    expect(src).toContain('wantsOuterCanvas ? getVidroEffect("island-outer", ISLAND_OUTER_SHADER) : null');
    expect(src).toContain("{outerEffect ? (");
  });

  test("IslandGlass renders native RN rest sheen at idle and gates bevel shader/canvas on bevelActive", () => {
    const src = readMobile("src/features/island/IslandGlass.tsx");
    expect(src).toContain("bevelActive?: boolean");
    expect(src).toContain('wantsBevel ? getVidroEffect("island-bevel", ISLAND_BEVEL_SHADER) : null');
    expect(src).toContain("styles.restSheen");
  });

  test("PullDoug gates SVG parsing, shader compile, and Skia canvas behind UI-thread scroll engagement", () => {
    const src = readMobile("src/ui/motion/PullDoug.tsx");
    expect(src).toContain("useAnimatedReaction");
    expect(src).toContain('from "react-native-worklets"');
    expect(src).toContain("scheduleOnRN");
    expect(src).toContain("if (!engaged) return null;");
    expect(src).not.toMatch(/^const\s+PULL_DROP_EFFECT\s*=\s*Skia\.RuntimeEffect/m);
  });
});

describe("3. Main Chats List hot path (JS row caches + Android native batched props & sampling)", () => {
  test("stoppedByLimit caches agent id Set per alerts reference with exact membership parity", () => {
    expect(stoppedByLimit(undefined).size).toBe(0);
    expect(stoppedByLimit([]).size).toBe(0);
    expect(stoppedByLimit(undefined)).toBe(stoppedByLimit([]));

    const alerts = [{ agents: [{ id: "a1" }, { id: "a2" }] }, { agents: [{ id: "a2" }, { id: "a3" }] }];
    const first = stoppedByLimit(alerts);
    const second = stoppedByLimit(alerts);
    expect(second).toBe(first);
    expect([...first].sort()).toEqual(["a1", "a2", "a3"]);

    const other = [{ agents: [{ id: "a9" }] }];
    expect(stoppedByLimit(other)).not.toBe(first);
    expect([...stoppedByLimit(other)]).toEqual(["a9"]);
  });

  test("ConversationRowView computes when.short once per row and caches kit specs, ARGB colors, and headers", () => {
    const src = readMobile("src/features/chats/ConversationRowView.tsx");
    const shortCalls = src.match(/when\.short\(/g) ?? [];
    expect(shortCalls.length).toBe(1);
    expect(src).toContain("cachedKitFaceSpec(");
    expect(src).toContain("cachedArgb(");
    expect(src).toContain("rowAppHeaders()");
  });

  test("AndroidChatRow batches prop commits via OnViewDidUpdateProps, subsamples avatars, and caches ellipsized text", () => {
    const mod = readMobile(
      "modules/android-chat-row/android/src/main/java/app/dougbot/androidchatrow/AndroidChatRowModule.kt",
    );
    expect(mod).toContain("OnViewDidUpdateProps");
    expect(mod).toContain("view.flushPropUpdates()");

    const view = readMobile(
      "modules/android-chat-row/android/src/main/java/app/dougbot/androidchatrow/AndroidChatRowView.kt",
    );
    expect(view).toContain("private var dirtyPaints = false");
    expect(view).toContain("private var dirtyAvatar = false");
    expect(view).toContain("private var dirtyTextLayout = false");
    expect(view).toContain("fun flushPropUpdates()");

    // No property setter calls syncPaints(), refreshAvatarBitmap(), or invalidate() eagerly.
    const settersBlock = view.slice(view.indexOf("fun setShape("), view.indexOf("fun flushPropUpdates()"));
    expect(settersBlock).not.toContain("syncPaints()");
    expect(settersBlock).not.toContain("refreshAvatarBitmap()");
    expect(settersBlock).not.toContain("invalidate()");

    // Byte-capped LruCache + inJustDecodeBounds subsampling
    expect(view).toContain("BITMAP_CACHE_MAX_BYTES = 16 * 1024 * 1024");
    expect(view).toContain("value.allocationByteCount");
    expect(view).toContain("inJustDecodeBounds = true");
    expect(view).toContain("calculateInSampleSize(");

    // Steady-state draw helpers use cached ellipsized CharSequences instead of raw TextUtils.ellipsize
    const drawBlock = view.slice(
      view.indexOf("private fun drawOneLine("),
      view.indexOf("private fun ellipsizedTitle("),
    );
    expect(drawBlock).not.toContain("TextUtils.ellipsize(");
  });
});

describe("4. Composer keystroke double-commit & SendPop idle canvas gating", () => {
  test("Composer bails out collapsed selection updates, gates mention caret state, and lazily builds RING_PATH", () => {
    const src = readMobile("src/ui/Composer.tsx");
    expect(src).toContain("function getRingPath()");
    expect(src).not.toContain("const RING_PATH =");
    expect(src).toContain("prev.start === prev.end && next.start === next.end");
    expect(src).toContain("caretRef");
    expect(src).toContain("}, [float, floating]);");
    expect(src).toContain("const SendButton = memo(");
  });

  test("SendPop mounts Skia shockwave canvas and compiles shader only while active", () => {
    const src = readMobile("src/ui/motion/send-pop.tsx");
    expect(src).toContain('active && !reduced ? getVidroEffect("send-shockwave", SEND_SHOCKWAVE_SHADER) : null');
    expect(src).toContain("{active && !reduced ? (");
  });
});

describe("5. BotVivoMobile argument-order fix & GPU-only eye transforms", () => {
  test("botPoseAt actually evolves over time for active states (regression for swapped t/estadoCode args)", () => {
    const seed = 42;
    const p1 = botPoseAt(2, seed, 1.25, 1.25, false);
    const p2 = botPoseAt(2, seed, 2.5, 2.5, false);
    expect(p1.lift !== p2.lift || p1.roll !== p2.roll || p1.gazeX !== p2.gazeX).toBe(true);

    // Confirm the old swapped argument order froze on non-integer times:
    const frozen1 = botPoseAt(1.25, seed, 2, 0, false);
    const frozen2 = botPoseAt(2.5, seed, 2, 0, false);
    expect(frozen1).toEqual(frozen2);

    const src = readMobile("src/agent/BotVivoMobile.tsx");
    expect(src).toContain("botPoseAt(estadoSv.value, seed, t, Math.max(0, t - start), false)");
    expect(src).not.toContain("botPoseAt(t, seed, estadoCode");
  });

  test("BotLiveLayer eye animated styles animate GPU transforms only (zero width/height/borderRadius mutations)", () => {
    const src = readMobile("src/agent/BotVivoMobile.tsx");
    const eyeBlock = src.slice(src.indexOf("const leftEyeStyle = useAnimatedStyle("), src.indexOf("const showChama ="));
    expect(eyeBlock).toContain("scaleX");
    expect(eyeBlock).toContain("scaleY");
    expect(eyeBlock).not.toMatch(/\b(width|height|borderRadius|borderTopLeftRadius|borderBottomLeftRadius):/);
  });
});

describe("6. Root navigation re-render isolation (CallProvider, ShareInbox, _layout)", () => {
  test("CallProvider isolates usePathname inside CallBarHost mounted only during active calls", () => {
    const src = stripComments(readMobile("src/features/call/CallProvider.tsx"));
    const providerBody = src.slice(src.indexOf("export function CallProvider("), src.indexOf("function CallBarHost("));
    expect(providerBody).not.toContain("usePathname(");
    expect(providerBody).toContain("{current ? <CallBarHost");
    const hostBody = src.slice(src.indexOf("function CallBarHost("), src.indexOf("function CallBar("));
    expect(hostBody).toContain("usePathname()");
  });

  test("ShareInbox reads current route lazily via navigation container ref instead of subscribing to usePathname", () => {
    const src = readMobile("src/features/share/ShareInbox.tsx");
    expect(src).not.toContain("usePathname");
    expect(src).toContain("useNavigationContainerRef()");
    expect(src).toContain("getCurrentRoute()");
  });

  test("root layout memoizes FoldSession.Provider value", () => {
    const src = readMobile("app/_layout.tsx");
    expect(src).toContain("const foldSession = useMemo(() => ({ choice, choose }), [choice]);");
    expect(src).toContain("<FoldSession.Provider value={foldSession}>");
  });
});

describe("7. Cold-boot native IPCs, competing HTTP queries, and tab place memoization", () => {
  test("AppLockProvider defers biometric capability IPC and skips no-op privacy screen disable at cold boot", () => {
    const src = readMobile("src/features/app-lock/AppLockProvider.tsx");
    expect(src).toContain("if (!settings.enabled && !settings.biometricEnabled) return;");
    expect(src).toContain("nativePrivacyEngagedRef");
  });

  test("push provider skips redundant pushOffers storage write on initial mount", () => {
    const src = readMobile("src/providers/push.tsx");
    expect(src).toContain("persistedOffers");
    expect(src).toContain("if (persistedOffers.current === offers) return;");
  });

  test("useAppIconBadge gates useWhatsApp when whatsapp is hidden and useTabPlaces memoizes reviewFeedRows", () => {
    const queries = readMobile("src/features/shared/queries.ts");
    expect(queries).toContain('const whatsappOn = !hiddenTools?.includes("whatsapp");');
    expect(queries).toContain("useWhatsApp(orgId, whatsappOn)");

    const tabPlaces = readMobile("src/features/shell/useTabPlaces.ts");
    expect(tabPlaces).toContain("const toReview = useMemo(");
    expect(tabPlaces).toContain('reviewFeedRows(reviews, id, "all", false)');
  });
});

describe("8. Chat cards & ThreadLink timer isolation", () => {
  test("parseInline caches parsed spans per text with exact structural parity", () => {
    const sample = "Run `deploy` with **caution** and see https://dougbot.app before @ana approves";
    const first = parseInline(sample);
    const second = parseInline(sample);
    expect(second).toBe(first);
    expect(first.some((t) => t.kind === "code" && t.text === "deploy")).toBe(true);
    expect(first.some((t) => t.kind === "bold" && t.text === "caution")).toBe(true);
    expect(first.some((t) => t.kind === "link" && t.href === "https://dougbot.app")).toBe(true);
    expect(first.some((t) => t.kind === "mention" && t.text === "@ana")).toBe(true);
    expect(parseInline("")).toEqual([]);
  });

  test("cards.tsx memoizes ApprovalInline, uses WeakMap approval indexing, and isolates ThreadLink useNow tick", () => {
    const cards = readMobile("src/features/chat/cards.tsx");
    expect(cards).toContain("approvalIndexCache = new WeakMap<");
    expect(cards).toContain("const ApprovalInlineMemo = memo(");
    const threadLink = cards.slice(cards.indexOf("export function ThreadLink("));
    expect(threadLink).not.toContain("useNow(");
    expect(threadLink).toContain("<ActiveThreadWork");
  });
});

describe("9. Global Text primitive fast path", () => {
  test("Text.tsx caches color/family/scaled styles and bypasses StyleSheet.flatten on plain styles", () => {
    const src = readMobile("src/ui/Text.tsx");
    expect(src).toContain("COLOR_STYLE_CACHE");
    expect(src).toContain("FAMILY_STYLE_CACHE");
    expect(src).toContain("SCALED_VARIANT_CACHE");
    expect(src).toContain("function inspectTextStyle(");
    expect(src).toContain("function resolvedFamily(");
  });
});

describe("10. Cached Intl formatters in wallet/logic and flat signature in headerActions", () => {
  test("wallet Intl formatters produce exact locale outputs and reuse cached Intl instances", () => {
    const src = readMobile("src/features/wallet/logic.ts");
    expect(src).toContain("const numFormats = new Map<string, Intl.NumberFormat>();");
    expect(src).toContain("const brlFormats = new Map<string, Intl.NumberFormat>();");
    expect(src).toContain("const monthFormats = new Map<string, Intl.DateTimeFormat>();");

    const refMonth = (lang: string, month: string) => {
      const [y, m] = month.split("-").map(Number);
      return new Intl.DateTimeFormat(lang, { month: "long", timeZone: "UTC" }).format(
        new Date(Date.UTC(y ?? 2026, (m ?? 1) - 1, 15)),
      );
    };
    expect(monthName("pt-BR", "2026-04")).toBe(refMonth("pt-BR", "2026-04"));
    expect(monthName("en", "2026-04")).toBe(refMonth("en", "2026-04"));

    const t = ((key: string, opts?: Record<string, unknown>) =>
      opts?.amount ? `${key}:${String(opts.amount)}` : key) as unknown as TFunction;
    const history: WalletHistory = {
      topups: [
        {
          id: "t1",
          status: "pending",
          amountBrl: 49.9,
          credits: 500,
          createdAt: "2026-04-12T09:00:00Z",
          approvedAt: null,
        },
      ],
      ledger: [
        {
          id: "l1",
          kind: "usage",
          service: "web-search",
          credits: -15,
          balanceAfter: 100,
          createdAt: "2026-04-12T10:30:00Z",
        },
        {
          id: "l2",
          kind: "topup",
          service: null,
          credits: 500,
          balanceAfter: 600,
          createdAt: "2026-04-12T11:00:00Z",
        },
      ],
    } as unknown as WalletHistory;
    const rows = historyLines(t, history, "pt-BR");
    expect(rows.length).toBe(3);
    expect(rows[0]?.what).toBe(
      `wallet.history.waiting:${new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(49.9)}`,
    );
    expect(rows[1]?.credits).toBe("−15");
    expect(rows[2]?.credits).toBe("+500");
  });

  test("headerActions builds a flat key signature with zero JSON.stringify / JSON.parse round-trips", () => {
    const src = readMobile("src/ui/headerActions.tsx");
    expect(src).not.toContain("JSON.stringify");
    expect(src).not.toContain("JSON.parse");
    expect(src).toContain("actionListSignature");
  });
});

describe("11. PrintReview cropped blur & DougWalkStage zero-JSI 3x3 matrices", () => {
  test("blurCropRect pads by 3*sigma, clamps cleanly to bounds, and reduces blur pixels by >100x on a text-line mask", () => {
    const W = 2048;
    const H = 4096;
    // Typical single-line credential/email redaction on a 2048x4096 screenshot (~15% width, ~1.2% height).
    const crop = blurCropRect({ left: 0.1, top: 0.2, right: 0.25, bottom: 0.212 }, W, H, W, H);
    const fullPixels = W * H;
    const cropPixels = crop.dst.wide * crop.dst.tall;

    expect(crop.dst.left).toBe(Math.max(0, crop.clip.left - Math.ceil(crop.sigma * 3)));
    expect(crop.dst.top).toBe(Math.max(0, crop.clip.top - Math.ceil(crop.sigma * 3)));
    expect(crop.dst.left + crop.dst.wide).toBeLessThanOrEqual(W);
    expect(crop.dst.top + crop.dst.tall).toBeLessThanOrEqual(H);
    expect(fullPixels / cropPixels).toBeGreaterThan(100);

    // Corner mask clamps safely at [0, 0] and maps proportionally when image and surface dimensions differ.
    const corner = blurCropRect({ left: 0, top: 0, right: 0.1, bottom: 0.1 }, 1000, 2000, 2000, 4000);
    expect(corner.dst.left).toBe(0);
    expect(corner.dst.top).toBe(0);
    expect(corner.src.left).toBe(0);
    expect(corner.src.top).toBe(0);
    expect(corner.src.wide).toBeCloseTo(corner.dst.wide * 2, 5);
    expect(corner.src.tall).toBeCloseTo(corner.dst.tall * 2, 5);

    const review = readMobile("src/features/chat/PrintReview.tsx");
    expect(review).toContain("blurCropRect(");
    expect(review).toContain("drawImageRect(");
    expect(review).toContain("filter.dispose()");
    expect(review).toContain("paint.dispose()");
  });

  test("walk-matrix pure 3x3 helpers match reference Skia Matrix concatenations to <1e-9 with zero Skia.Matrix calls", () => {
    expect(EYES_IN_MATRIX).toEqual([SOLTA.scale, 0, SOLTA.tx, 0, SOLTA.scale, SOLTA.ty, 0, 0, 1]);
    expect(ZERO_MATRIX).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 1]);

    const samples = [
      {
        tileX: 120,
        tileY: 340,
        T: 108,
        raiseY: 18,
        landX: -0.25,
        landY: 0.4,
        shrink: 0.72,
        lift: -0.15,
        tile: 0.85,
        tileTurn: -0.6,
      },
      { tileX: 0, tileY: 512, T: 96, raiseY: 0, landX: 0.5, landY: -0.3, shrink: 1, lift: 0, tile: 1, tileTurn: 1 },
    ];
    for (const s of samples) {
      const refAll = [
        translate3(s.tileX, s.tileY - s.raiseY),
        scale3(s.T),
        translate3(s.landX + 0.5, s.landY + 0.5),
        scale3(s.shrink),
        translate3(-0.5, s.lift - 0.5),
      ].reduce(mul3);
      const gotAll = walkAllMatrix(s.tileX, s.tileY, s.T, s.raiseY, s);
      for (let i = 0; i < 9; i++) expect(gotAll[i]).toBeCloseTo(refAll[i] ?? 0, 9);

      const refTile = [translate3(0.5, 0.5), scale3(s.tile * s.tileTurn, s.tile), translate3(-0.5, -0.5)].reduce(mul3);
      const gotTile = walkTileMatrix(s);
      for (let i = 0; i < 9; i++) expect(gotTile[i]).toBeCloseTo(refTile[i] ?? 0, 9);
    }

    const poses = [
      { x: 180, y: 260, size: 78, turn: 14.5, squashX: 1.08, squashY: 0.92, blink: 0, lookX: 0, lookY: 0, smile: 0 },
      { x: 95, y: 410, size: 64, turn: -22, squashX: 0.91, squashY: 1.11, blink: 0, lookX: 0, lookY: 0, smile: 0 },
    ];
    for (const p of poses) {
      const off = p.size * WALK.base;
      const rad = (p.turn * Math.PI) / 180;
      const refPose = [
        translate3(p.x, p.y + off),
        scale3(p.squashX, p.squashY),
        translate3(0, -off),
        rotate3(rad),
        scale3(p.size / 120),
        translate3(-60, -60),
      ].reduce(mul3);
      const gotPose = walkPoseMatrix(p);
      for (let i = 0; i < 9; i++) expect(gotPose[i]).toBeCloseTo(refPose[i] ?? 0, 9);
    }

    const stage = stripComments(readMobile("src/ui/motion/DougWalkStage.tsx"));
    expect(stage).not.toContain("Skia.Matrix(");
    expect(stage).toContain("walkAllMatrix(");
    expect(stage).toContain("walkTileMatrix(");
    expect(stage).toContain("walkPoseMatrix(");
  });
});
