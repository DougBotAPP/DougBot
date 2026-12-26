import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { reviewLinksIn } from "@dougbot/client";
import { captionOptionsOf } from "@dougbot/client/lib/copy-craft";
import React, { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { reviewIdsOf } from "../src/features/review/logic";
import { fold, matches } from "../src/features/search/logic";
import { ICONS } from "../src/ui/icons.data";
import { VOICE_METABALL_SHADER, voiceMetaballOrbits } from "../src/ui/motion/vidro-lima";

const src = (rel: string) => readFileSync(join(import.meta.dir, "../src", rel), "utf8");

/** Extracts the body of a top-level function declaration up to the next top-level declaration. */
function functionSource(file: string, signature: string): string {
  const start = file.indexOf(signature);
  expect(start).toBeGreaterThanOrEqual(0);
  const next = file.slice(start + signature.length).search(/\n(?:export |function |const |interface |type )/);
  return next < 0 ? file.slice(start) : file.slice(start, start + signature.length + next);
}

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
});

describe("MessageRow child components: 0-hook outer guards and lossless prechecks", () => {
  test("all 9 untouched MessageRow child files short-circuit before calling React hooks", () => {
    const checks: [string, string][] = [
      ["features/files/GenerationsInReply.tsx", "export function GenerationsInReply("],
      ["features/chat/AgentReceipts.tsx", "export function FilesTextOnlyFix("],
      ["features/chat/AgentReceipts.tsx", "export const AgentReceiptLine = memo(function AgentReceiptLine("],
      ["features/chat/AgentReceipts.tsx", "export const EveryoneLine = memo(function EveryoneLine("],
      ["features/chat/AgentReceipts.tsx", "export const ReceiptMark = memo(function ReceiptMark("],
      ["features/chat/CopyCraft.tsx", "export function CaptionCombine("],
      ["features/chat/CopyCraft.tsx", "export function RevisionDetails("],
      ["features/chat/CopyCraft.tsx", "export function StandingOffer("],
      ["features/chat/ProofLine.tsx", "export function ProofLine("],
      ["features/chat/ReachLines.tsx", "export function ReachLines("],
      ["features/chat/HiddenInstructionsLine.tsx", "export function HiddenInstructionsLine("],
      ["features/chat/HouseAwayLine.tsx", "export function HouseAwayLine("],
      ["features/chat/TeamChecks.tsx", "export function TeamChecks("],
      ["features/review/ReviewChatCard.tsx", "export function ReviewChatCards("],
    ];
    for (const [file, sig] of checks) {
      const body = functionSource(src(file), sig);
      // No React hook call (`useXxx(`) may occur in the outer guard wrapper.
      expect({ file, sig, hooks: body.match(/\buse[A-Z]\w*\(/g) ?? [] }).toEqual({ file, sig, hooks: [] });
    }
    // OwnReceiptMark calls only `useSteerState` before checking `markOf` and mounting the remaining hooks.
    const ownReceipt = functionSource(src("features/chat/AgentReceipts.tsx"), "function OwnReceiptMark(");
    expect(ownReceipt.match(/\buse[A-Z]\w*\(/g)).toEqual(["useSteerState("]);
  });

  test("CopyCraft caption precheck has zero false negatives across every OPTION_HEADER and OPTION_WORDS variant", () => {
    const copyCraft = src("features/chat/CopyCraft.tsx");
    const match = /const MAYBE_CAPTION_OPTION =\s*\/(.+)\/([a-z]+);/.exec(copyCraft);
    expect(match).not.toBeNull();
    const re = new RegExp(match?.[1] ?? "", match?.[2] ?? "");
    const precheck = (body: string) =>
      body.length >= 60 && (body.includes("\n") || body.includes("\r")) && (re.test(body) || body.includes("__"));

    const longA = "Primeira frase longa para testar a combinacao. Segunda frase longa para encerrar bem.";
    const longB = "Outra abertura envolvente para o seu publico. Fechamento claro convidando a responder.";
    const headedVariants = [
      `Opção 1:\n${longA}\n\nOpção 2:\n${longB}`,
      `Opcao 1:\n${longA}\n\nOpcao 2:\n${longB}`,
      `OPÇÃO A:\n${longA}\n\nOPÇÃO B:\n${longB}`,
      `__Opção 1 — Direta__\n${longA}\n\n__Opção 2 — Leve__\n${longB}`,
      `**Option 1**:\n${longA}\n\n**Option 2**:\n${longB}`,
      `### Legenda 1 — Direta\n${longA}\n\n### Legenda 2 — Leve\n${longB}`,
      `Caption 1:\n${longA}\n\nCaption 2:\n${longB}`,
      `Versão 1:\n${longA}\n\nVersão 2:\n${longB}`,
      `Versao 1:\n${longA}\n\nVersao 2:\n${longB}`,
      `Version 1:\n${longA}\n\nVersion 2:\n${longB}`,
      `Alternativa 1:\n${longA}\n\nAlternativa 2:\n${longB}`,
      `Alternative A:\n${longA}\n\nAlternative B:\n${longB}`,
      `Sugestão 1:\n${longA}\n\nSugestão 2:\n${longB}`,
      `Sugestao 1:\n${longA}\n\nSugestao 2:\n${longB}`,
      `Opção 1:\r${longA}\r\rOpção 2:\r${longB}`,
    ];
    const numberedVariants = [
      `Aqui estao duas opções:\n1. ${longA}\n2. ${longB}`,
      `Duas opcões para escolher:\n1. ${longA}\n2. ${longB}`,
      `Two options for the post:\n1. ${longA}\n2. ${longB}`,
      `Duas legendas:\n1. ${longA}\n2. ${longB}`,
      `Two captions:\n1. ${longA}\n2. ${longB}`,
      `Duas versões:\n1. ${longA}\n2. ${longB}`,
      `Two versions:\n1. ${longA}\n2. ${longB}`,
      `Duas alternativas:\n1. ${longA}\n2. ${longB}`,
      `Two alternatives:\n1. ${longA}\n2. ${longB}`,
    ];
    const negativeSamples = [
      "Oi! Tudo certo, ja enviei o relatorio de vendas para o time de marketing.",
      "Mensagem 1: Verifiquei os dados da campanha no CRM.\n- Alcance: 42.180\n- Conversões: 118\n- Vendas: 42",
      "Aqui estao os 3 passos:\n1. Abrir painel e conferir numeros da semana.\n2. Atualizar planilha do time.",
      `Opção 1: ${longA}`,
    ];

    for (const body of [...headedVariants, ...numberedVariants]) {
      const full = captionOptionsOf(body);
      expect(full.length).toBeGreaterThanOrEqual(2);
      expect(precheck(body)).toBe(true);
    }
    for (const body of negativeSamples) {
      expect(captionOptionsOf(body)).toEqual([]);
      expect(precheck(body)).toBe(false);
    }
  });

  test("ReviewChatCards precheck matches reviewLinksIn and meta.videoReview.id with zero false negatives", () => {
    const orgId = "11111111-1111-1111-1111-111111111111";
    const reviewId = "22222222-2222-2222-2222-222222222222";
    const precheck = (body: string, meta: unknown) => {
      const decided =
        meta && typeof meta === "object" ? (meta as { videoReview?: { id?: unknown } }).videoReview?.id : undefined;
      if (typeof decided === "string") return true;
      if (body.includes("/review/")) return true;
      return body.includes("/") && /\/review\//i.test(body);
    };
    const cases: { body: string; meta: unknown; expected: string[] }[] = [
      { body: "Mensagem comum sem link", meta: {}, expected: [] },
      { body: "Veja https://example.com/blog/post", meta: {}, expected: [] },
      { body: `Revise em https://app.dougbot.app/org/${orgId}/review/${reviewId}`, meta: {}, expected: [reviewId] },
      { body: `Revise em https://app.dougbot.app/org/${orgId}/REVIEW/${reviewId}`, meta: {}, expected: [reviewId] },
      { body: "Aprovado!", meta: { videoReview: { id: reviewId } }, expected: [reviewId] },
    ];
    for (const c of cases) {
      const full = reviewIdsOf(reviewLinksIn(c.body), orgId, c.meta);
      expect(full).toEqual(c.expected);
      if (full.length > 0) expect(precheck(c.body, c.meta)).toBe(true);
    }
    expect(precheck("Mensagem comum sem link", {})).toBe(false);
    expect(precheck("Veja https://example.com/blog/post", {})).toBe(false);
  });
});

describe("Icon: memo bailout and zero ThemeContext subscription when color is provided", () => {
  function loadRealIcon() {
    let themeReads = 0;
    let svgRenders = 0;
    let themeInk2 = "#112233";

    const SvgStub = (props: Record<string, unknown>) => {
      svgRenders += 1;
      return createElement("svg", { width: props.width, height: props.height }, props.children as React.ReactNode);
    };
    const CircleStub = (props: Record<string, unknown>) =>
      createElement("circle", { cx: props.cx, cy: props.cy, r: props.r, stroke: props.stroke, fill: props.fill });
    const PathStub = (props: Record<string, unknown>) =>
      createElement("path", { d: props.d, stroke: props.stroke, fill: props.fill });
    const RectStub = (props: Record<string, unknown>) =>
      createElement("rect", { x: props.x, y: props.y, width: props.width, height: props.height, stroke: props.stroke });

    const source = src("ui/Icon.tsx");
    const transpiled = new Bun.Transpiler({
      loader: "tsx",
      target: "bun",
      tsconfig: { compilerOptions: { jsx: "react" } },
    }).transformSync(source);
    // Strip ESM import/export lines and evaluate the real Icon.tsx module body against local stubs.
    const body = transpiled
      .replace(/^import\s+[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
      .replace(/\bexport\s+const\s+Icon\b/, "const Icon")
      .replace(/\bexport\s+\{[^}]*\};?/g, "");
    const factory = new Function(
      "React",
      "memo",
      "Svg",
      "Circle",
      "Path",
      "Rect",
      "ICONS",
      "useTheme",
      `${body}\nreturn { Icon, IconSvg, ThemedIcon };`,
    );
    const mod = factory(React, React.memo, SvgStub, CircleStub, PathStub, RectStub, ICONS, () => {
      themeReads += 1;
      return { colors: { ink2: themeInk2 } };
    }) as { Icon: React.ComponentType<{ name: keyof typeof ICONS; size?: number; color?: string }> };
    return {
      Icon: mod.Icon,
      get themeReads() {
        return themeReads;
      },
      get svgRenders() {
        return svgRenders;
      },
      setThemeInk2(next: string) {
        themeInk2 = next;
      },
    };
  }

  test("skips useTheme completely when color is passed, and uses theme.colors.ink2 when color is omitted", () => {
    const env = loadRealIcon();
    const coloredHtml = renderToStaticMarkup(createElement(env.Icon, { name: "check", size: 16, color: "#9CFA05" }));
    expect(env.themeReads).toBe(0);
    expect(coloredHtml).toContain('stroke="#9CFA05"');
    expect(coloredHtml).toContain('width="16"');

    const themedHtml = renderToStaticMarkup(createElement(env.Icon, { name: "check", size: 20 }));
    expect(env.themeReads).toBe(1);
    expect(themedHtml).toContain('stroke="#112233"');
  });

  test("React.memo bails out on parent re-renders when name, size, and color are unchanged", async () => {
    const env = loadRealIcon();
    let setTick!: (n: number) => void;
    function Host({ color }: { color: string }) {
      const [, setState] = React.useState(0);
      setTick = setState;
      return createElement(env.Icon, { name: "check", size: 18, color });
    }
    const container = document.createElement("div");
    root = createRoot(container);
    await act(async () => {
      root?.render(createElement(Host, { color: "#AABBCC" }));
    });
    expect(env.svgRenders).toBe(1);
    expect(env.themeReads).toBe(0);

    // Re-rendering the parent 5 times with identical Icon props must trigger 0 additional SVG renders.
    for (let i = 1; i <= 5; i++) {
      await act(async () => {
        setTick(i);
      });
    }
    expect(env.svgRenders).toBe(1);
    expect(env.themeReads).toBe(0);

    // Changing color re-renders Icon once with the new stroke.
    await act(async () => {
      root?.render(createElement(Host, { color: "#DDEEFF" }));
    });
    expect(env.svgRenders).toBe(2);
    expect(container.innerHTML).toContain('stroke="#DDEEFF"');
  });
});

describe("GroupedList animated threshold and ConversationSwitcher search parity", () => {
  test("GroupedList defaults animated to items.length <= 16 and honors explicit overrides", () => {
    const grouped = src("ui/Grouped.tsx");
    const maxMatch = /const GROUPED_ANIMATED_MAX = (\d+);/.exec(grouped);
    expect(Number(maxMatch?.[1])).toBe(16);
    const shouldAnimate = (count: number, animated?: boolean) => animated ?? count <= Number(maxMatch?.[1]);

    expect(shouldAnimate(1)).toBe(true);
    expect(shouldAnimate(16)).toBe(true);
    expect(shouldAnimate(17)).toBe(false);
    expect(shouldAnimate(200)).toBe(false);
    expect(shouldAnimate(4, false)).toBe(false);
    expect(shouldAnimate(50, true)).toBe(true);

    // Non-animated path renders plain <View> without calling useOpenMotion() or mounting LayoutAnimationConfig.
    const outer = functionSource(grouped, "export function GroupedList(");
    expect(outer).not.toContain("useOpenMotion");
    expect(outer).not.toContain("LayoutAnimationConfig");
    expect(outer).not.toContain("Animated.View");
    expect(outer).toContain("shouldAnimateGroupedList(items.length, animated)");
  });

  test("ConversationSwitcher pre-folded NUL-delimited haystack matches `matches(q, name, role)` identically", () => {
    const switcher = src("features/chat/ConversationSwitcher.tsx");
    expect(switcher).toContain("<GroupedList animated={false}>");
    expect(switcher).toContain("useMemo<PreparedConversation[]>");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: verifying NUL-delimited haystack template in source
    expect(switcher).toContain("`${foldedName}\\0${foldedRole}`");

    const haystackOf = (name: string, role?: string | null) => {
      const foldedName = fold(name);
      const foldedRole = role ? fold(role) : "";
      return foldedRole ? `${foldedName}\0${foldedRole}` : foldedName;
    };
    const rows = [
      { name: "Ada", role: "Diretora de Criação" },
      { name: "João Silva", role: "Análise Financeira" },
      { name: "#lançamento-q4", role: null },
      { name: "Maria", role: "" },
      { name: "Pedro", role: "   " },
    ];
    const queries = [
      "",
      "   ",
      "ada",
      "ADA",
      "criacao",
      "criação",
      "joao",
      "financeira",
      "lancamento",
      "a d", // Must NOT match across "Ada" + "Diretora" boundary!
      "a\0d",
      "xyz",
    ];
    for (const r of rows) {
      const hay = haystackOf(r.name, r.role);
      for (const q of queries) {
        if (q.includes("\0")) continue;
        const needle = fold(q);
        const fast = !needle || hay.includes(needle);
        const ref = matches(q, r.name, r.role);
        expect({ row: r, q, fast }).toEqual({ row: r, q, fast: ref });
      }
    }
  });
});

describe("vidro-lima orbit uniform hoisting and Skia / virtualization / AgentLookScreen guards", () => {
  test("voiceMetaballOrbits matches the original SkSL satellite orbit equations across inputs and guards NaN", () => {
    const reference = (size: number, orbR: number, timeSec: number, level: number, active: number) => {
      const center = size * 0.5;
      const maxR = Math.max(center - 2, 1);
      const orbitBase = Math.min(Math.max(orbR, 20), maxR * 0.68);
      const lv = Math.min(Math.max(level, 0), 1.5);
      const act = Math.min(Math.max(active, 0), 1);
      const reachScale = 0.45 + (1 - 0.45) * act;
      const radScale = 0.55 + (1 - 0.55) * act;
      const r0 = orbitBase * (0.28 + 0.05 * lv) * radScale;
      const r1 = orbitBase * (0.24 + 0.05 * lv) * radScale;
      const r2 = orbitBase * (0.26 + 0.04 * lv) * radScale;
      const r3 = orbitBase * (0.22 + 0.05 * lv) * radScale;
      const oDist0 =
        Math.min(maxR * 0.9 - r0, orbitBase * (1.1 + 0.12 * Math.sin(timeSec * 1.35) + 0.16 * lv)) * reachScale;
      const oDist1 =
        Math.min(maxR * 0.9 - r1, orbitBase * (1.16 + 0.14 * Math.cos(timeSec * 1.05) + 0.15 * lv)) * reachScale;
      const oDist2 =
        Math.min(maxR * 0.9 - r2, orbitBase * (1.12 + 0.13 * Math.sin(timeSec * 1.22 + 1.1) + 0.18 * lv)) * reachScale;
      const oDist3 =
        Math.min(maxR * 0.9 - r3, orbitBase * (1.08 + 0.12 * Math.cos(timeSec * 1.45 + 2.1) + 0.16 * lv)) * reachScale;
      const a0 = timeSec * 0.88;
      const a1 = -timeSec * 0.72 + 1.62;
      const a2 = timeSec * 0.64 + 3.22;
      const a3 = -timeSec * 0.82 + 4.84;
      return {
        uO0: [Math.cos(a0) * oDist0, Math.sin(a0) * oDist0] as [number, number],
        uO1: [Math.cos(a1) * oDist1, Math.sin(a1) * oDist1] as [number, number],
        uO2: [Math.cos(a2) * oDist2, Math.sin(a2) * oDist2] as [number, number],
        uO3: [Math.cos(a3) * oDist3, Math.sin(a3) * oDist3] as [number, number],
      };
    };

    for (const size of [20, 180, 300, 420]) {
      for (const orbR of [10, 60, 90, 200]) {
        for (const timeSec of [0, 0.75, 4.2, 123.45]) {
          for (const level of [0, 0.5, 1.2, 2.0]) {
            for (const active of [0, 0.45, 0.85, 1]) {
              const got = voiceMetaballOrbits(size, orbR, timeSec, level, active);
              const exp = reference(size, orbR, timeSec, level, active);
              for (const k of ["uO0", "uO1", "uO2", "uO3"] as const) {
                expect(got[k][0]).toBeCloseTo(exp[k][0], 10);
                expect(got[k][1]).toBeCloseTo(exp[k][1], 10);
              }
            }
          }
        }
      }
    }

    const safe = voiceMetaballOrbits(
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NaN,
      Number.NEGATIVE_INFINITY,
      Number.NaN,
    );
    for (const k of ["uO0", "uO1", "uO2", "uO3"] as const) {
      expect(Number.isFinite(safe[k][0])).toBe(true);
      expect(Number.isFinite(safe[k][1])).toBe(true);
    }

    // VOICE_METABALL_SHADER consumes precomputed uO0..uO3 uniforms instead of computing 12 trig ops per pixel.
    for (const u of ["uniform float2 uO0;", "uniform float2 uO1;", "uniform float2 uO2;", "uniform float2 uO3;"]) {
      expect(VOICE_METABALL_SHADER).toContain(u);
    }
    expect(VOICE_METABALL_SHADER).not.toContain("oDist0");
    expect(VOICE_METABALL_SHADER).not.toContain("cos(a0)");
  });

  test("Skia shader compiles, idle canvases, background call clock, stickers virtualization, and AgentLookScreen stay guarded", () => {
    // MicKey guards getVidroEffect on !reduced && (grown || recording || rippling).
    const dictation = src("features/voice/useDictation.tsx");
    expect(dictation).toContain("const bridgeActive = !simple && !reduced && (grown || recording || rippling);");
    expect(dictation).toContain(
      'const bridgeEffect = bridgeActive ? getVidroEffect("dictation-bridge", DICTATION_BRIDGE_SHADER) : null;',
    );

    // DougStage guards shader compile and Skia canvas on !reduced.
    const stage = src("ui/stage/DougStage.tsx");
    expect(stage).toContain('const auraEffect = reduced ? null : getVidroEffect("vidro-orb", VIDRO_ORB_SHADER);');
    expect(stage).toContain("{!reduced && auraEffect ? (");

    // HoldButton guards shader compile on !theme.reducedMotion and mounts HoldLiquidCanvas only while clockOn.
    const hold = src("ui/HoldButton.tsx");
    expect(hold).toContain("simple || theme.colors.accent || theme.reducedMotion");
    expect(hold).toContain("const showShaderCanvas = useShaderFill && clockOn;");
    expect(hold).toContain("{showShaderCanvas && holdEffect ? (");

    // VoiceOrb pauses useVoiceClock when !appActive, guards canvases on !reduced, and GlassDisc uses NativeLinearGradient without Skia Canvas.
    const orb = src("features/call/VoiceOrb.tsx");
    expect(orb).toContain("const appActive = useAppActive();");
    expect(orb).toContain("}, !reduced && appActive);");
    expect(orb).toContain("if (reduced) return <VoiceOrbCalm {...props} />;");
    const disc = functionSource(orb, "export function GlassDisc(");
    expect(disc).toContain("NativeLinearGradient");
    expect(disc).not.toContain("<Canvas");

    // MediaPickerSheet StickerTab virtualizes with FlatList, uses O(1) Map, and memoizes StickerCell.
    const picker = src("features/chat/MediaPickerSheet.tsx");
    const stickerTab = functionSource(picker, "function StickerTab(");
    expect(stickerTab).toContain("<FlatList");
    expect(stickerTab).toContain("initialNumToRender={4}");
    expect(stickerTab).toContain("windowSize={3}");
    expect(stickerTab).toContain("maxToRenderPerBatch={3}");
    expect(stickerTab).toContain("removeClippedSubviews");
    expect(stickerTab).toContain("onViewableItemsChanged={onViewableItemsChanged}");
    expect(stickerTab).not.toContain("sections.find(");
    expect(stickerTab).not.toContain("useEffect(refresh)");
    expect(picker).toContain("const StickerCell = memo(function StickerCell(");

    // AgentLookScreen memoizes LookPickers, stabilizes pickLook with useCallback, and sets live={false} on material tiles.
    const look = src("features/agents/AgentLookScreen.tsx");
    expect(look).toContain("const pickLook = useCallback(");
    expect(look).toContain("export const LookPickers = memo(function LookPickers(");
    const pickersBody = look.slice(look.indexOf("export const LookPickers = memo("));
    const avatarTags = pickersBody.match(/<AgentAvatar[\s\S]*?\/>/g) ?? [];
    expect(avatarTags.length).toBeGreaterThanOrEqual(5);
    for (const tag of avatarTags) {
      expect(tag).toContain("live={false}");
    }
  });
});
