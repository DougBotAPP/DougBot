import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chatTitleWidthLeft } from "../../src/features/chat/title-room";
import { translator } from "./fixtures";

const src = (file: string) => readFileSync(join(import.meta.dir, "..", "..", file), "utf8");
const flat = (file: string) => src(file).replace(/\s+/g, " ");

describe("phase 1: lightweight OLED surfaces", () => {
  test("Stage renders full-bleed radial ambient glows without stageBlobs, Skia canvas, BlurView, or boxShadow", () => {
    const stage = src("src/ui/Stage.tsx");
    expect(stage).toContain("stageLook(scheme)");
    expect(stage).toContain("stageRadialStops");
    expect(stage).not.toContain("stageBlobs");
    expect(stage).not.toContain("<Canvas");
    expect(stage).not.toContain("BlurView");
    expect(stage).not.toContain("boxShadow");
  });

  test("GlassCard uses flat glassLook solid without BlurView or boxShadow", () => {
    const card = flat("src/ui/GlassCard.tsx");
    expect(card).toContain("const simple = useSimpleMode()");
    expect(card).toContain("glassLook(scheme, kind, simple, colors)");
    expect(card).toContain("backgroundColor: look.solid");
    expect(card).not.toContain("BlurView");
    expect(card).not.toContain("boxShadow");
  });

  test("Grouped preserves GlassFill without per-row LinearGradient or tileFill", () => {
    const grouped = flat("src/ui/Grouped.tsx");
    expect(grouped).toContain("<GlassFill");
    expect(grouped).not.toContain("LinearGradient");
    expect(grouped).not.toContain("tileFill");
    expect(grouped).not.toContain("tileRim");
  });
});

describe("phase 1: native formSheet Agent Info & Settings SheetSurface", () => {
  test("_layout configures agent-info/[id] with switchSheet", () => {
    const layout = flat("app/(app)/_layout.tsx");
    expect(layout).toContain('<Stack.Screen name="agent-info/[id]" options={switchSheet} />');
  });

  test("settings-sheet wraps SettingsSheet in SheetSurface", () => {
    const route = flat("app/(app)/settings-sheet.tsx");
    expect(route).toContain("<SheetSurface>");
    expect(route).toContain("<SettingsSheet />");
    expect(route).toContain("</SheetSurface>");
  });

  test("agent-info/[id] wraps AgentInfoSheet in SheetSurface", () => {
    const route = flat("app/(app)/agent-info/[id].tsx");
    expect(route).toContain("<SheetSurface>");
    expect(route).toContain("<AgentInfoSheet");
    expect(route).toContain("</SheetSurface>");
  });
});

describe("phase 1: FloatingMenu and streamlined Chat popovers", () => {
  test("FloatingMenu supports landscape modal, Android-guarded BackHandler, anchors, and GONE_MS post-dismiss execution", () => {
    const menu = src("src/ui/FloatingMenu.tsx");
    expect(menu).toContain('supportedOrientations={["portrait", "landscape"]}');
    expect(menu).toContain('"top-center"');
    expect(menu).toContain('"top-right"');
    expect(menu).toContain('"bottom-left"');
    expect(menu).toContain("const GONE_MS = 80;");
    expect(menu).toContain("after.current = item.onPress;");
    expect(menu).toContain('if (!open || Platform.OS !== "android") return;');
    expect(menu).not.toContain("boxShadow");
  });

  test("ChatScreen wires FloatingMenu for agent pill, composer plus, and header options", () => {
    const chat = src("src/features/chat/ChatScreen.tsx");
    expect(chat).toContain("<FloatingMenu");
    expect(chat).toContain('menu === "agent"');
    expect(chat).toContain('menu === "plus"');
    expect(chat).toContain('menu === "options"');
    expect(chat).toContain("chevron={Boolean(dmAgentId)}");
    expect(chat).toContain('openPopover("agent")');
    expect(chat).toContain('openPopover("plus")');
    expect(chat).toContain('openPopover("options")');
    expect(chat).toContain("openAgentInfo(dmAgentId)");
  });

  test("ChatTitle uses left-aligned width outside iOS and guards chevron on wide room", () => {
    expect(chatTitleWidthLeft(390, 3)).toBe(182);
    const title = src("src/features/chat/ChatTitle.tsx");
    expect(title).toContain("chatTitleWidthLeft");
    expect(title).toContain("maxW >= 120");
  });

  test("new phase 1 i18n keys resolve in pt-BR and en", async () => {
    const pt = await translator("pt-BR");
    const en = await translator("en");
    expect([
      pt("mobile.vidro.chat.mainChat"),
      pt("mobile.vidro.chat.agentInfo"),
      pt("mobile.vidro.places.infoTitle"),
    ]).toEqual(["Conversa principal", "Info do agente", "Informações"]);
    expect([
      en("mobile.vidro.chat.mainChat"),
      en("mobile.vidro.chat.agentInfo"),
      en("mobile.vidro.places.infoTitle"),
    ]).toEqual(["Main chat", "Agent info", "Information"]);
  });
});
