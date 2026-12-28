import { describe, expect, test } from "bun:test";
import {
  BLOCK_LIMITS,
  type BlockSpec,
  BlockSpecError,
  blockSpecText,
  compileBlock,
  dryRunBlock,
  parseBlockSpec,
  VIDEO_TEMPLATE_PREVIEW,
  viewBlock,
} from "../src/blocks/spec";

const pt = { locale: "pt-BR", thousand: "mil" };
const en = { locale: "en", thousand: "k" };

const item = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: `Estilo ${id}`,
  summary: "Uma linha sobre o estilo.",
  aspect: "9:16",
  previewUrl: `/video-templates/${id}.gif`,
  tags: ["Câmera virtual", "Lettering", "Motion blur", "Waveform"],
  ...over,
});

const spec = (part: Record<string, unknown>) => ({ parts: [{ type: "video_templates", ...part }] });

describe("a card of editing styles", () => {
  test("parses, compiles and draws, the recommended style first, three tags, the pick in the reader's words", () => {
    const parsed = parseBlockSpec(
      spec({ prompt: "Escolha um estilo.", recommended: "b", items: [item("a"), item("b", { aspect: "16:9" })] }),
    );
    expect(dryRunBlock(parsed)).toEqual([]);
    const view = viewBlock(compileBlock(parsed), {}, pt);
    const part = view.parts[0];
    if (part?.kind !== "video_templates") throw new Error("not a card of styles");
    expect(part.prompt).toBe("Escolha um estilo.");
    expect(part.allowReference).toBe(true);
    expect(part.items.map((x) => x.id)).toEqual(["b", "a"]);
    expect(part.items[0]?.recommended).toBe(true);
    expect(part.items[0]?.aspect).toBe("16:9");
    expect(part.items[1]?.tags).toEqual(["Câmera virtual", "Lettering", "Motion blur"]);
    expect(part.items[1]?.say).toBe("Quero editar no estilo Estilo a (a).");
    expect(part.words).toEqual({
      use: "Usar estilo",
      recommended: "Recomendado",
      reference: "Enviar vídeo de referência",
      referenceSay: "Vou enviar uma referência para você estudar o estilo.",
      choose: "Escolher por mim",
      chooseSay: "Pode escolher o estilo por mim e seguir com a edição.",
    });
    // No semicolon or em dash in what a person reads.
    for (const w of [...Object.values(part.words), ...part.items.map((x) => x.say)]) expect(w).not.toMatch(/[;—]/);
  });

  test("keeps the same shapes together, the recommended style's first", () => {
    const wide = { aspect: "16:9" };
    const order = (part: Record<string, unknown>) => {
      const view = viewBlock(compileBlock(parseBlockSpec(spec(part))), {}, pt).parts[0];
      if (view?.kind !== "video_templates") throw new Error("not a card of styles");
      return view.items.map((x) => x.id);
    };
    const items = [item("a"), item("b", wide), item("c"), item("d", wide)];
    expect(order({ items })).toEqual(["a", "c", "b", "d"]);
    expect(order({ recommended: "d", items })).toEqual(["d", "b", "a", "c"]);
    expect(order({ recommended: "c", items })).toEqual(["c", "a", "b", "d"]);
  });

  test("speaks English to an English reader, and can leave out the reference row", () => {
    const parsed = parseBlockSpec(spec({ allowReference: false, items: [item("a")] }));
    const part = viewBlock(compileBlock(parsed), {}, en).parts[0];
    if (part?.kind !== "video_templates") throw new Error("not a card of styles");
    expect(part.allowReference).toBe(false);
    expect(part.words.use).toBe("Use style");
    expect(part.items[0]?.say).toBe("I want to edit in the Estilo a style (a).");
  });

  test("its words are found when the block is kept in the Drive", () => {
    const text = blockSpecText(parseBlockSpec(spec({ prompt: "Escolha.", items: [item("a")] })));
    expect(text).toContain("Escolha.");
    expect(text).toContain("Estilo a");
    expect(text).toContain("Lettering");
  });

  test("takes only the app's own previews", () => {
    for (const ok of ["/video-templates/edit-falando-premium.gif", "/video-templates/a1.webp"]) {
      expect(VIDEO_TEMPLATE_PREVIEW.test(ok)).toBe(true);
      expect(() => parseBlockSpec(spec({ items: [item("a", { previewUrl: ok })] }))).not.toThrow();
    }
    for (const bad of [
      "https://evil.example/video-templates/a.gif",
      "//evil.example/video-templates/a.gif",
      "javascript:alert(1)",
      "data:image/gif;base64,R0lGODlh",
      "/video-templates/../secret.gif",
      "/video-templates/a/../../b.gif",
      "/video-templates/A.gif",
      "/video-templates/a.png",
      "/video-templates/a.gif?x=1",
      "/video-templates/a.gif#x",
      "/video-templates/.gif",
      "video-templates/a.gif",
      "/other/a.gif",
      " /video-templates/a.gif",
      "/video-templates/a.gif\n",
    ]) {
      expect(VIDEO_TEMPLATE_PREVIEW.test(bad)).toBe(false);
      expect(() => parseBlockSpec(spec({ items: [item("a", { previewUrl: bad })] }))).toThrow(BlockSpecError);
    }
    // A spec that skipped the parser still draws nothing from another server: the web reads only what parsing kept.
    expect(() => parseBlockSpec(spec({ items: [item("a", { previewUrl: 42 })] }))).toThrow(/previewUrl/);
  });

  test("refuses what a card can't show", () => {
    const refuses = (part: Record<string, unknown>, what: RegExp) =>
      expect(() => parseBlockSpec(spec(part))).toThrow(what);
    refuses({ items: [] }, /items must list 1 to 12/);
    refuses({ items: Array.from({ length: BLOCK_LIMITS.videoTemplates + 1 }, (_, i) => item(`s${i}`)) }, /1 to 12/);
    refuses({ items: [item("a"), item("a")] }, /used twice/);
    refuses({ items: [item("Bad Id")] }, /lowercase/);
    refuses({ items: [item("a", { aspect: "1:1" })] }, /aspect is one of/);
    refuses({ items: [item("a", { name: "" })] }, /name is missing/);
    refuses({ items: [item("a", { tags: Array(7).fill("x") })] }, /tags must list 1 to 6/);
    refuses({ recommended: "z", items: [item("a")] }, /recommended must be the id/);
    refuses({ allowReference: "yes", items: [item("a")] }, /allowReference/);
  });

  test("a spec written as the server writes it round-trips through the parser unchanged", () => {
    const written: BlockSpec = {
      parts: [
        {
          type: "video_templates",
          prompt: "Escolha um estilo.",
          recommended: "a",
          items: [
            {
              id: "a",
              name: "A",
              summary: "S",
              aspect: "9:16",
              previewUrl: "/video-templates/a.gif",
              tags: ["x"],
            },
          ],
        },
      ],
    };
    expect(parseBlockSpec(written)).toEqual(written);
  });
});
