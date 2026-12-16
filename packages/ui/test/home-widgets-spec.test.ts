import { expect, test } from "bun:test";
import {
  ALL_HOME_WIDGET_TEMPLATES,
  applyHomeWidgetStateOps,
  HOME_WIDGET_ANIMATION_PRESETS,
  HOME_WIDGET_ICONS,
  HOME_WIDGET_TEMPLATES,
  type HomeWidgetSpec,
  manifestOfSpec,
  manifestWidens,
  maskPrivateState,
  validateHomeWidgetSpec,
} from "../src/home-widgets";

const base = (): HomeWidgetSpec => ({
  version: 1,
  title: "Teste",
  accent: "lime",
  platforms: ["ios", "android", "web"],
  kind: "local",
  stateSchema: { wins: { type: "counter", initial: 1, min: 0, max: 9 } },
  actions: { win: { kind: "state", ops: [{ op: "inc", path: "wins", by: 1 }] } },
  blocks: [
    { id: "t", type: "text", style: "title", text: "Teste" },
    { id: "c", type: "counter", key: "wins", label: "Vitórias" },
  ],
});

test("every built-in template and the blank spec pass the HomeWidgetSpec v1 validator", () => {
  for (const template of ALL_HOME_WIDGET_TEMPLATES) {
    const checked = validateHomeWidgetSpec(template.spec);
    expect(checked.ok ? null : checked.errors).toBeNull();
  }
  const ids = HOME_WIDGET_TEMPLATES.map((t) => t.id);
  expect(ids).toContain("placar");
  expect(ids).toContain("reuniao");
  expect(ids).toContain("agua");
  expect(ids).toContain("pedidos");
  expect(ids).toContain("contagem");
  expect(ids).toContain("mercado");
  expect(HOME_WIDGET_TEMPLATES.map((t) => t.id)).toContain("habitos");
  expect(ALL_HOME_WIDGET_TEMPLATES.map((t) => t.id)).toContain("habitos");
  const agua = HOME_WIDGET_TEMPLATES.find((t) => t.id === "agua");
  const progress = agua?.spec.blocks?.find((b) => b.type === "progress");
  expect(progress && "max" in progress ? progress.max : null).toBe(8);
});

test("spec validation accepts visual and detailed density and rejects unknown values", () => {
  const visual = validateHomeWidgetSpec({ ...base(), density: "visual" });
  expect(visual.ok).toBe(true);
  if (visual.ok) expect(visual.value.density).toBe("visual");
  const detailed = validateHomeWidgetSpec({ ...base(), density: "detailed" });
  expect(detailed.ok).toBe(true);
  if (detailed.ok) expect(detailed.value.density).toBe("detailed");
  const invalid = validateHomeWidgetSpec({ ...base(), density: "compact" });
  expect(invalid.ok).toBe(false);
  if (!invalid.ok) expect(invalid.errors.some((e) => e.path === "density")).toBe(true);
});

test("spec validation rejects bad fields, unknown primitives, missing state keys, unsafe URLs and oversized payloads", () => {
  const missingTitle = validateHomeWidgetSpec({ ...base(), title: "  " });
  expect(missingTitle.ok).toBe(false);
  if (!missingTitle.ok) expect(missingTitle.errors[0]?.path).toBe("title");

  const badVersion = validateHomeWidgetSpec({ ...base(), version: 2 });
  expect(badVersion.ok).toBe(false);

  const badType = validateHomeWidgetSpec({ ...base(), stateSchema: { x: { type: "object" } } });
  expect(badType.ok).toBe(false);

  const unknownPrimitive = validateHomeWidgetSpec({ ...base(), blocks: [{ type: "iframe" }] });
  expect(unknownPrimitive.ok).toBe(false);

  const unknownKey = validateHomeWidgetSpec({ ...base(), blocks: [{ id: "c", type: "counter", key: "missing" }] });
  expect(unknownKey.ok).toBe(false);
  if (!unknownKey.ok) expect(unknownKey.errors.some((e) => e.code === "unknown_state")).toBe(true);

  const httpUrl = validateHomeWidgetSpec({
    ...base(),
    actions: { open: { kind: "open_url", url: "http://example.com" } },
  });
  expect(httpUrl.ok).toBe(false);

  const badHost = validateHomeWidgetSpec({
    ...base(),
    connector: { id: "c", scope: "read", hosts: ["http://exemplo.com/path"] },
  });
  expect(badHost.ok).toBe(false);

  const tooMany = validateHomeWidgetSpec({
    ...base(),
    blocks: Array.from({ length: 70 }, (_, i) => ({ id: `b${i}`, type: "text", text: "x" })),
  });
  expect(tooMany.ok).toBe(false);
  if (!tooMany.ok) expect(tooMany.errors.some((e) => e.code === "too_many")).toBe(true);

  const tooLong = validateHomeWidgetSpec({ ...base(), blocks: [{ type: "text", text: "x".repeat(161) }] });
  expect(tooLong.ok).toBe(false);

  const tooBig = validateHomeWidgetSpec({ ...base(), dataSchema: { pad: "x".repeat(30_000) } });
  expect(tooBig.ok).toBe(false);
  if (!tooBig.ok) expect(tooBig.errors.some((e) => e.code === "too_large")).toBe(true);
});

test("state ops: counters add deltas and clamp; bool/text/list last value wins; one invalid op rejects the batch", () => {
  const schema = {
    wins: { type: "counter" as const, initial: 0, min: 0, max: 5 },
    done: { type: "bool" as const, initial: false },
    note: { type: "text" as const, initial: "", maxLength: 8 },
    items: { type: "list" as const, initial: [], maxItems: 2 },
  };
  const first = applyHomeWidgetStateOps(schema, { wins: 4, done: false, note: "a", items: [] }, [
    { opId: "a", path: "wins", op: "inc", by: 3 },
    { opId: "b", path: "done", op: "toggle" },
    { opId: "c", path: "note", op: "set", value: "ok" },
    { opId: "d", path: "items", op: "push", value: "leite" },
  ]);
  expect(first.ok).toBe(true);
  if (first.ok) expect(first.state).toEqual({ wins: 5, done: true, note: "ok", items: ["leite"] });

  const dec = applyHomeWidgetStateOps(schema, { wins: 0, done: true, note: "", items: [] }, [
    { opId: "e", path: "wins", op: "dec", by: 2 },
  ]);
  expect(dec.ok && dec.state.wins).toBe(0);

  const invalid = applyHomeWidgetStateOps(schema, { wins: 1, done: false, note: "", items: [] }, [
    { opId: "f", path: "wins", op: "inc", by: 1 },
    { opId: "g", path: "wins", op: "set", value: 99 },
  ]);
  expect(invalid.ok).toBe(false);

  const tooLong = applyHomeWidgetStateOps(schema, { wins: 0, done: false, note: "", items: [] }, [
    { opId: "h", path: "note", op: "set", value: "123456789" },
  ]);
  expect(tooLong.ok).toBe(false);

  const full = applyHomeWidgetStateOps(schema, { wins: 0, done: false, note: "", items: ["a", "b"] }, [
    { opId: "i", path: "items", op: "push", value: "c" },
  ]);
  expect(full.ok).toBe(false);

  const unknown = applyHomeWidgetStateOps(schema, { wins: 0, done: false, note: "", items: [] }, [
    { opId: "j", path: "nope", op: "inc" },
  ]);
  expect(unknown.ok).toBe(false);
});

test("manifest widens on new connector, host, read_write, AI or write action; narrowing does not widen", () => {
  const local = validateHomeWidgetSpec(base());
  expect(local.ok).toBe(true);
  if (!local.ok) return;
  const prev = manifestOfSpec(local.value);
  expect(prev.uses).toEqual([]);
  expect(prev.ai).toBe(false);

  const live = validateHomeWidgetSpec({
    ...base(),
    kind: "live",
    connector: { id: "agenda", scope: "read", hosts: ["agenda.exemplo.com"] },
  });
  expect(live.ok).toBe(true);
  if (!live.ok) return;
  const next = manifestOfSpec(live.value);
  expect(manifestWidens(prev, next)).toBe(true);

  const write = validateHomeWidgetSpec({
    ...base(),
    kind: "live",
    connector: { id: "agenda", scope: "read_write", hosts: ["agenda.exemplo.com"] },
  });
  expect(write.ok).toBe(true);
  if (!write.ok) return;
  expect(manifestWidens(next, manifestOfSpec(write.value))).toBe(true);
  expect(manifestWidens(manifestOfSpec(write.value), next)).toBe(false);

  const ai = validateHomeWidgetSpec({
    ...base(),
    actions: { ask: { kind: "ask" }, win: { kind: "state", ops: [{ op: "inc", path: "wins", by: 1 }] } },
  });
  expect(ai.ok).toBe(true);
  if (ai.ok) expect(manifestWidens(prev, manifestOfSpec(ai.value))).toBe(true);
});

test("private state is masked when the device is locked", () => {
  const schema = {
    secret: { type: "text" as const, initial: "x", private: true },
    note: { type: "text" as const, initial: "hello" },
    count: { type: "counter" as const, initial: 3, private: true },
  };
  expect(maskPrivateState(schema, { secret: "senha", note: "hello", count: 3 }, false)).toEqual({
    secret: "senha",
    note: "hello",
    count: 3,
  });
  expect(maskPrivateState(schema, { secret: "senha", note: "hello", count: 3 }, true)).toEqual({
    secret: "••••••",
    note: "hello",
    count: 0,
  });
});

test("visual and animation fields: safe presets accepted, unknown values rejected, extra unsafe fields stripped", () => {
  for (const preset of HOME_WIDGET_ANIMATION_PRESETS) {
    const checked = validateHomeWidgetSpec({ ...base(), animation: { preset, speed: "fast" } });
    expect(checked.ok ? null : checked.errors).toBeNull();
    if (checked.ok) expect(checked.value.animation).toEqual({ preset, speed: "fast" });
  }
  const full = validateHomeWidgetSpec({
    ...base(),
    icon: "heart",
    skin: "neon",
    accent: "violet",
    visual: { surface: "outline", radius: "round", pattern: "glow", align: "center" },
    animation: { preset: "bounce", speed: "slow" },
    blocks: [
      { id: "t", type: "text", style: "display", text: "Oi", align: "center", tone: "accent" },
      { id: "c", type: "counter", key: "wins", align: "center" },
      { id: "i", type: "icon", icon: "star", label: "Meta" },
      {
        id: "x",
        type: "text",
        text: "Extra",
        animation: { preset: "pulse", css: "position:fixed;background:url(https://evil.test/x)" },
        html: "<script>alert(1)</script>",
        url: "https://evil.test/",
      },
    ],
  });
  expect(full.ok ? null : full.errors).toBeNull();
  if (full.ok) {
    expect(full.value.icon).toBe("heart");
    expect(full.value.skin).toBe("neon");
    expect(full.value.accent).toBe("violet");
    expect(full.value.visual).toEqual({ surface: "outline", radius: "round", pattern: "glow", align: "center" });
    expect(full.value.animation).toEqual({ preset: "bounce", speed: "slow" });
    const node = full.value.blocks?.[3] as Record<string, unknown>;
    expect(node.animation).toBeUndefined();
    expect(node.html).toBeUndefined();
    expect(node.url).toBeUndefined();
    expect(JSON.stringify(full.value)).not.toContain("evil.test");
    expect(JSON.stringify(full.value)).not.toContain("<script");
  }
  // Animation normalizes away unknown extra keys, never passes them to the renderer.
  const stripped = validateHomeWidgetSpec({
    ...base(),
    animation: {
      preset: "shimmer",
      speed: "slow",
      keyframes: "@import url(https://evil.test/a.css)",
      html: "<b>x</b>",
    },
  });
  expect(stripped.ok).toBe(true);
  if (stripped.ok) {
    expect(stripped.value.animation).toEqual({ preset: "shimmer", speed: "slow" });
    expect(JSON.stringify(stripped.value)).not.toContain("evil.test");
  }
  const invalidPreset = validateHomeWidgetSpec({ ...base(), animation: { preset: "spin3d" } });
  expect(invalidPreset.ok).toBe(false);
  if (!invalidPreset.ok) expect(invalidPreset.errors.some((e) => e.path === "animation.preset")).toBe(true);
  const invalidSpeed = validateHomeWidgetSpec({ ...base(), animation: { preset: "pulse", speed: "turbo" } });
  expect(invalidSpeed.ok).toBe(false);
  if (!invalidSpeed.ok) expect(invalidSpeed.errors.some((e) => e.path === "animation.speed")).toBe(true);
  const invalidSkin = validateHomeWidgetSpec({ ...base(), skin: "url(https://evil.test)" });
  expect(invalidSkin.ok).toBe(false);
  if (!invalidSkin.ok) expect(invalidSkin.errors.some((e) => e.path === "skin")).toBe(true);
  const invalidVisual = validateHomeWidgetSpec({ ...base(), visual: { surface: "iframe" } });
  expect(invalidVisual.ok).toBe(false);
  if (!invalidVisual.ok) expect(invalidVisual.errors.some((e) => e.path === "visual.surface")).toBe(true);
  const invalidIcon = validateHomeWidgetSpec({ ...base(), icon: "<svg onload=alert(1)>" });
  expect(invalidIcon.ok).toBe(false);
  if (!invalidIcon.ok) expect(invalidIcon.errors.some((e) => e.code === "invalid_icon")).toBe(true);
  const invalidBlockIcon = validateHomeWidgetSpec({ ...base(), blocks: [{ type: "icon", icon: "not-an-icon" }] });
  expect(invalidBlockIcon.ok).toBe(false);
  if (!invalidBlockIcon.ok) expect(invalidBlockIcon.errors.some((e) => e.code === "invalid_icon")).toBe(true);
  const invalidBlockAlign = validateHomeWidgetSpec({
    ...base(),
    blocks: [{ type: "text", text: "x", align: "justify" }],
  });
  expect(invalidBlockAlign.ok).toBe(false);
  expect(HOME_WIDGET_ICONS).toContain("heart");
  expect(HOME_WIDGET_ICONS).toContain("trophy");
});
