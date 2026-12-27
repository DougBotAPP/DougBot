import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DmTab, EndedTask } from "@dougbot/client";
import { generateSecretKeyPair, openSecret } from "../../../packages/adapters/src/secret-box";
import { type ChatSession, earlierRows, earlierSessions } from "../src/features/chat/sessions-logic";
import { outputTail } from "../src/features/chat/turn";
import { STROKE_MAX, thinPoints } from "../src/features/live-files/canvas/logic";
import { endedLatestFirst } from "../src/features/task-manager/logic";
import { APP_LINK_SITES, appLinkSite, linkRoute } from "../src/lib/link-routes";
import { sealSecretWith } from "../src/lib/secret-seal";
import { ICON_NAMES } from "../src/ui/icons.data";
import { roleMarkIcon } from "../src/ui/role-mark";

const src = (rel: string) => readFileSync(join(import.meta.dir, "../src", rel), "utf8");

describe("outputTail backward tail scan", () => {
  const naive = (output: readonly { text: string }[], max = 2000) => {
    const text = output.map((o) => o.text).join("");
    return text.length > max ? `…${text.slice(text.length - max + 1)}` : text;
  };

  test("matches full-concatenation semantics across every boundary and chunk split", () => {
    const cases: [readonly { text: string }[], number][] = [
      [[], 10],
      [[{ text: "" }, { text: "" }], 10],
      [[{ text: "abc" }], 3],
      [[{ text: "abc" }], 2],
      [[{ text: "abc" }], 1],
      [[{ text: "abc" }], 0],
      [[{ text: "a" }, { text: "bc" }], 2],
      [[{ text: "a" }, { text: "b" }, { text: "c" }], 2],
      [[{ text: "a" }, { text: "b" }], 1],
      [[{ text: "a" }, { text: "" }, { text: "bc" }, { text: "" }], 2],
      [[{ text: "x".repeat(50) }, { text: "end" }], 10],
      [[{ text: "hello " }, { text: "world" }], 11],
      [[{ text: "hello " }, { text: "world!" }], 11],
      [[{ text: "pre" }, { text: "12345" }, { text: "67890" }], 10],
      [[{ text: "line1\n" }, { text: "line2\n" }, { text: "café ✓" }], 8],
    ];
    for (const [chunks, max] of cases) {
      expect(outputTail(chunks, max)).toBe(naive(chunks, max));
    }
  });

  test("handles massive output streams without concatenating discarded prefixes", () => {
    const chunks = Array.from({ length: 10_000 }, (_, i) => ({ text: `line-${i}: ${"a".repeat(80)}\n` }));
    const got = outputTail(chunks, 2000);
    expect(got.length).toBe(2000);
    expect(got.startsWith("…")).toBe(true);
    expect(got.endsWith(chunks[chunks.length - 1]?.text ?? "")).toBe(true);
    expect(got).toBe(naive(chunks, 2000));
  });
});

describe("lazy secret-box and chunked secret-seal", () => {
  const random = (n: number) => new Uint8Array(randomBytes(n));

  test("secret-box lazy-loads secret-seal without top-level crypto imports", () => {
    const box = src("lib/secret-box.ts");
    expect(box).not.toMatch(/from\s+["']\.\/secret-seal["']/);
    expect(box).toContain('import("./secret-seal")');
    const seal = src("lib/secret-seal.ts");
    expect(seal).toContain("const ENCODER = new TextEncoder();");
    expect(seal).toContain("const B64_CHUNK = 8192;");
  });

  test("sealSecretWith round-trips small, chunk-boundary, UTF-8, and max-size secrets", async () => {
    const pair = await generateSecretKeyPair();
    const aad = "req:perf-1:org:o1";
    for (const secret of [
      "x",
      "olá mundo 🔐✓",
      "A".repeat(8191),
      "B".repeat(8192),
      "C".repeat(8193),
      "D".repeat(16 * 1024),
    ]) {
      const sealed = sealSecretWith(random, pair.publicKey, secret, aad);
      expect(await openSecret(pair.privateKey, sealed, aad)).toBe(secret);
    }
  });
});

describe("roleMarkIcon O(1) lookup", () => {
  test("matches ICON_NAMES membership and rejects prototype keys", () => {
    for (const name of ICON_NAMES) {
      expect(roleMarkIcon(name)).toBe(name);
    }
    for (const bad of ["", "nope", "toString", "constructor", "__proto__", "valueOf", "hasOwnProperty"]) {
      expect(roleMarkIcon(bad)).toBe("shield");
    }
    const code = src("ui/role-mark.ts");
    expect(code).toContain("Object.hasOwn(ICONS, icon)");
    expect(code).not.toContain(".includes(");
  });
});

describe("Schwarzian O(N) Date.parse sorting", () => {
  const mkSession = (id: string, startedAt: string, current = false): ChatSession => ({
    id,
    title: id,
    startedAt,
    lastAt: null,
    current,
  });

  test("earlierSessions and earlierRows sort newest-first with stable tie-breaking", () => {
    const list: ChatSession[] = [
      mkSession("s1", "2026-11-01T10:00:00.000Z"),
      mkSession("s2", "2026-11-03T10:00:00.000Z", true),
      mkSession("s3", "2026-11-02T10:00:00.000Z"),
      mkSession("s4", "2026-11-02T10:00:00.000Z"),
      mkSession("s5", "2026-11-05T10:00:00.000Z"),
    ];
    expect(earlierSessions(list).map((s) => s.id)).toEqual(["s5", "s3", "s4", "s1"]);
    expect(earlierSessions([])).toEqual([]);

    const tabs: DmTab[] = [
      { id: "t1", title: "Tab 1", name: null, startedAt: "2026-11-04T10:00:00.000Z", lastAt: null, used: true },
      { id: "t2", title: "Unused", name: null, startedAt: "2026-11-06T10:00:00.000Z", lastAt: null, used: false },
    ];
    expect(earlierRows({ sessions: list, tabs, baseId: "dm", channelId: "dm" }).map((r) => r.id)).toEqual([
      "s5",
      "t1",
      "s3",
      "s4",
      "s1",
    ]);
    expect(
      earlierRows({ sessions: list, tabs, baseId: "dm", channelId: "t1" }).map((r) => [r.id, r.open ?? null]),
    ).toEqual([
      ["s5", null],
      ["s2", "dm"],
      ["s3", null],
      ["s4", null],
      ["s1", null],
    ]);
  });

  test("endedLatestFirst sorts ended tasks newest-first without mutating input", () => {
    const base = {
      agentId: "a1",
      channelId: "c1",
      threadId: null,
      status: "completed",
      title: "task",
    } as unknown as EndedTask;
    const tasks: EndedTask[] = [
      { ...base, runId: "r1", finishedAt: "2026-11-01T08:00:00.000Z" },
      { ...base, runId: "r2", finishedAt: "2026-11-01T12:00:00.000Z" },
      { ...base, runId: "r3", finishedAt: "2026-11-01T10:00:00.000Z" },
      { ...base, runId: "r4", finishedAt: "2026-11-01T10:00:00.000Z" },
    ];
    const sorted = endedLatestFirst(tasks);
    expect(sorted.map((e) => e.runId)).toEqual(["r2", "r3", "r4", "r1"]);
    expect(tasks.map((e) => e.runId)).toEqual(["r1", "r2", "r3", "r4"]);
    expect(endedLatestFirst([])).toEqual([]);
  });
});

describe("thinPoints squared-distance optimization", () => {
  const naiveThin = (points: readonly number[], min: number, max = STROKE_MAX): number[] => {
    const n = Math.floor(points.length / 2) * 2;
    if (n === 0) return [];
    let step = Math.max(0, min);
    for (let round = 0; round < 24; round++) {
      const kept: number[] = [points[0] as number, points[1] as number];
      for (let i = 2; i < n; i += 2) {
        const x = points[i] as number;
        const y = points[i + 1] as number;
        const lx = kept[kept.length - 2] as number;
        const ly = kept[kept.length - 1] as number;
        const last = i === n - 2;
        if (Math.hypot(x - lx, y - ly) >= step) kept.push(x, y);
        else if (last && (x !== lx || y !== ly)) {
          if (kept.length > 2) kept.splice(kept.length - 2, 2, x, y);
          else kept.push(x, y);
        }
      }
      if (kept.length <= max) return kept;
      step = Math.max(step * 2, 1);
    }
    return points.slice(0, Math.min(max, n));
  };

  test("matches Math.hypot + splice reference across edge cases and large strokes", () => {
    const cases: [number[], number, number?][] = [
      [[], 2],
      [[5], 2],
      [[5, 5], 2],
      [[0, 0, 0.5, 0.5], 2],
      [[0, 0, 1, 0, 2, 0, 10, 0, 10.5, 0], 2],
      [[0, 0, 3, 4, 3.1, 4.1, 6, 8], 5],
      [[0, 0, 1, 1, 2, 2], 0],
      [Array.from({ length: 12_000 }, (_, i) => (i % 2 === 0 ? i * 0.5 : Math.sin(i * 0.05) * 40)), 1, 1000],
    ];
    for (const [pts, min, max] of cases) {
      expect(thinPoints(pts, min, max)).toEqual(naiveThin(pts, min, max));
    }
    const code = src("features/live-files/canvas/logic.ts");
    const fn = code.slice(code.indexOf("export function thinPoints("), code.indexOf("export function strokeShape("));
    expect(fn).not.toContain("Math.hypot");
    expect(fn).not.toContain(".splice(");
  });
});

describe("pre-indexed appLinkSite and linkRoute", () => {
  const GOOGLE = /^(?:[a-z0-9-]+\.)*google\.(?:[a-z]{2,3}|com?\.[a-z]{2})$/;
  const MAPS_GOOGLE = /^maps\.google\.(?:[a-z]{2,3}|com?\.[a-z]{2})$/;
  const naiveSite = (url: URL) => {
    const host = url.hostname.toLowerCase();
    const path = url.pathname.toLowerCase();
    return (
      APP_LINK_SITES.find((s) => {
        const hostOk =
          s.host === "google.*"
            ? GOOGLE.test(host)
            : s.host === "maps.google.*"
              ? MAPS_GOOGLE.test(host)
              : host === s.host || host.endsWith(`.${s.host}`);
        return hostOk && (!s.path || path === s.path || path.startsWith(`${s.path}/`));
      }) ?? null
    );
  };

  test("matches linear APP_LINK_SITES scan for all sites, subdomains, paths, and negatives", () => {
    const urls = [
      "https://instagram.com/p/1",
      "https://www.INSTAGRAM.com/p/1",
      "https://m.youtube.com/watch?v=1",
      "https://youtu.be/abc",
      "https://maps.google.com/?q=x",
      "https://maps.google.com.br/?q=x",
      "https://www.google.com/maps",
      "https://www.google.com/MAPS/place/A",
      "https://www.google.co.uk/maps/dir/A/B",
      "https://www.google.com/mapsx",
      "https://www.google.com/search?q=maps",
      "https://docs.google.com/document/d/1",
      "https://docs.google.com/maps/weird",
      "https://goo.gl/maps/abc",
      "https://goo.gl/other",
      "https://maps.app.goo.gl/abc",
      "https://sub.maps.app.goo.gl/abc",
      "https://notinstagram.com/p/1",
      "https://evil-google.com/maps",
      "https://dougbot.app/docs",
      "https://github.com/DougBotAPP/DougBot",
    ];
    for (const raw of urls) {
      const url = new URL(raw);
      expect([raw, appLinkSite(url)]).toEqual([raw, naiveSite(url)]);
    }
    expect(linkRoute("https://www.google.com/maps")).toBe("maps");
    expect(linkRoute("https://docs.google.com/document/d/1")).toBe("app");
    expect(linkRoute("https://dougbot.app/docs")).toBe("browser");
  });
});

describe("mobile UI memoization, modal guards, virtualization, and GPU-only animations", () => {
  test("ChannelRefText uses React.memo, hoisted EMPTY_CHANNELS, and WeakMap index", () => {
    const code = src("features/chat/ChannelRefText.tsx");
    expect(code).toContain("const EMPTY_CHANNELS: readonly Channel[] = [];");
    expect(code).toContain("new WeakMap<readonly Channel[], ChannelIndex>()");
    expect(code).toContain("export const ChannelRefText = memo(");
  });

  test("AgentModelScreen virtualizes models with SectionList and memoizes rows/shown/sections", () => {
    const code = src("features/ai/AgentAiScreen.tsx");
    const fn = code.slice(code.indexOf("export function AgentModelScreen("));
    expect(fn).toContain("<SectionList");
    expect(fn).not.toContain("<ScrollView");
    expect(fn).toContain("const rows = useMemo(");
    expect(fn).toContain("const shown = useMemo(");
    expect(fn).toContain("const sections = useMemo(");
  });

  test("useStepText stores step state instead of now and clears interval at final step", () => {
    const code = src("features/settings/hooks.ts");
    const fn = code.slice(code.indexOf("export function useStepText("));
    expect(fn).toContain("const [step, setStep] = useState(0);");
    expect(fn).toContain("if (next >= last) clearInterval(timer);");
    expect(fn).not.toContain("setNow(");
  });

  test("EventWebhookSetup memoizes GitHubSteps with stable callback and O(N) top-5 ISO selection", () => {
    const code = src("features/routines/EventWebhookSetup.tsx");
    expect(code).toContain("const GitHubSteps = memo(");
    expect(code).toContain("const test = useCallback(");
    expect(code).toContain("useMemo(() => topQuickRepos(");
    expect(code).not.toContain("localeCompare");
  });

  test("PhoneLive, ServerDown, and AppLockPage guard closed Modal subtrees", () => {
    expect(src("features/devices/PhoneLive.tsx")).toMatch(/\{mode === "control" \? \(\s*<Modal\b/);
    expect(src("features/server/ServerDown.tsx")).toMatch(/\{switching \? \(\s*<Modal\b/);
    const lock = src("features/app-lock/AppLockPage.tsx");
    expect(lock).toMatch(/\{pinFlow !== null \? \(\s*<PinFlowModal\b/);
    expect(lock).toContain("if (!visible) return null;");
  });

  test("SlideButton, EffortRamp, HeaderStatusPill, and OrganizeScreen avoid Yoga layout animation", () => {
    const slide = src("ui/SlideButton.tsx");
    const fillBlock = slide.slice(slide.indexOf("const fillStyle ="), slide.indexOf("const labelStyle ="));
    expect(fillBlock).toContain("translateX: x.value - max");
    expect(fillBlock).not.toContain("width:");

    const ramp = src("features/ai/EffortRamp.tsx");
    const barBlock = ramp.slice(ramp.indexOf("function EffortBar("), ramp.indexOf("export const useEffortChoice"));
    expect(barBlock).toContain("scaleX: frac");
    expect(barBlock).toContain("translateX:");
    expect(barBlock).not.toContain("width: `");

    const pill = src("features/shell/HeaderStatusPill.tsx");
    const shimmerBlock = pill.slice(pill.indexOf("const shimmerStyle ="), pill.indexOf("const dougPhase ="));
    expect(shimmerBlock).not.toContain("width:");
    expect(pill).toContain("const ElapsedLabel = memo(");
    expect(pill).toContain("<ElapsedLabel");

    const organize = src("features/dashboards/OrganizeScreen.tsx");
    const footBlock = organize.slice(organize.indexOf("function Footprint("), organize.indexOf("const styles ="));
    expect(footBlock).toContain("scaleX: sx.value");
    expect(footBlock).toContain("scaleY: sy.value");
    expect(footBlock).not.toMatch(/width:\s*reduced/);
  });

  test("push/stale hoists store reads outside loop and runs stale batches concurrently", () => {
    const code = src("features/push/stale.ts");
    const fn = code.slice(code.indexOf("export async function sweepStalePushes("));
    expect(fn).toContain("const currentPlace = placeKey();");
    expect(fn).toContain("const servers = signedInServers();");
    expect(fn).toContain("const accounts = placeAccounts();");
    expect(fn).toContain("Promise.all(batches.map(");
  });

  test("MapArea caches tile sources in a ref Map and memoizes tiles and pins", () => {
    const code = src("features/chat/Answers.tsx");
    const fn = code.slice(code.indexOf("export function MapArea("), code.indexOf("export function AnswerMapScreen("));
    expect(fn).toContain("useRef(new Map<string,");
    expect(fn).toContain("const tiles = useMemo(");
    expect(fn).toContain("const pins = useMemo(");
  });

  test("WidgetTile memoizes tile and chart body and isolates 60s clock in TileFooter", () => {
    const code = src("features/dashboards/WidgetTile.tsx");
    expect(code).toContain("export const WidgetTile = memo(");
    expect(code).toContain("const TileBody = memo(");
    expect(code).toContain("const TileFooter = memo(");
    const staticFn = code.slice(code.indexOf("function StaticWidgetTile("), code.indexOf("function TileShell("));
    expect(staticFn).not.toContain("useWidgetWords");
    const shellFn = code.slice(code.indexOf("function TileShell("), code.indexOf("const TileFooter ="));
    expect(shellFn).not.toContain("useWidgetWords");
  });
});
