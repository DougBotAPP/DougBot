import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { namesIn } from "../../../scripts/leak-names";
import { carriesHouseText } from "../../../scripts/source-offer";
import {
  asCarried,
  buildSonyCraft,
  Cleaner,
  cameraLines,
  craftIntegrity,
  craftLeaks,
  firstSentence,
  joinedParts,
  leaksOf,
  mergeCraft,
  missingScripts,
  PLACEHOLDER,
  rebaseScripts,
  recipeOfText,
  reflow,
  renamedMentions,
  ruleLine,
  rulesOf,
  SONY_SKILLS,
  scopedNames,
  scriptLeaksOf,
  scriptPath,
  sentencesOf,
  splitJoined,
  withoutFileIndex,
  withoutNamedSentences,
  withoutNamesInParentheses,
} from "../scripts/build-sony-craft";
import { DOUG_TEAM_DIR, GENERATED, renderDougTeamFiles } from "../scripts/doug-team-build";
import { dougAgent, dougSkills } from "../src/doug-team";
import { textsOfFolder } from "../src/doug-team/texts-load";
import { VIDEO_TEMPLATES } from "../src/video-templates";
import { zip } from "../src/zip";

/*
 * The SONY's roster and the compiler of its craft (docs/adr/doug-0030-time-doug.md, doug-0063): the roster holds the
 * 22 house skills with frontmatter only, and `build-sony-craft.ts` turns an archive into texts that hold no name,
 * contact, address or private path. The real archive is never here: the compiler is tested on a made-up one.
 */

const NEW_SKILLS = [
  "tecnicas-de-movimento-e-camera",
  "render-nuvem-modal",
  "timeline-e-filmcraft",
  "melhoria-continua-edicao",
];

describe("the SONY's roster", () => {
  test("is the video lead with all 22 house skills, the four new ones right after the first two", () => {
    const sony = dougAgent("sony");
    expect(sony).toMatchObject({
      name: "SONY",
      handle: "sony",
      role: "Editor-chefe de Vídeo",
      bot: "sony",
      needsComputer: true,
    });
    expect(sony?.line).toContain("corte pela forma de onda");
    expect(sony?.skills).toEqual([...SONY_SKILLS]);
    expect(sony?.skills.slice(0, 6)).toEqual(["direcao-de-video", "corte-pela-forma-de-onda", ...NEW_SKILLS]);
    expect(new Set(sony?.skills).size).toBe(22);
    const house = dougSkills();
    expect(sony?.skills.filter((s) => !house.has(s))).toEqual([]);
    expect(sony?.thirdPartySkills.length).toBeGreaterThan(20);
    expect(sony?.routines.every((r) => r.paused)).toBe(true);
  });

  test("each new skill names itself, in kebab case, with a description the app can show", () => {
    for (const slug of [...NEW_SKILLS, "recorte-de-pessoa"]) {
      const skill = dougSkills().get(slug);
      expect(slug).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      expect(slug.length).toBeLessThanOrEqual(64);
      expect(skill?.description.length).toBeGreaterThan(200);
      expect(skill?.description.length).toBeLessThanOrEqual(1024);
    }
  });

  test("every roster file is frontmatter only (the texts are the house's, kept apart)", () => {
    const files = [
      ...readdirSync(join(DOUG_TEAM_DIR, "agents")).map((f) => `agents/${f}`),
      ...readdirSync(join(DOUG_TEAM_DIR, "skills")).map((d) => `skills/${d}/SKILL.md`),
    ];
    const carrying = files.filter((f) =>
      carriesHouseText(`packages/engine/src/doug-team/${f}`, readFileSync(join(DOUG_TEAM_DIR, f))),
    );
    expect(carrying).toEqual([]);
  });

  test("the files it changed hold no name, address, e-mail or phone", () => {
    for (const f of [
      "agents/sony.md",
      ...[...NEW_SKILLS, "recorte-de-pessoa", "direcao-de-video", "corte-pela-forma-de-onda"].map(
        (s) => `skills/${s}/SKILL.md`,
      ),
    ]) {
      const text = readFileSync(join(DOUG_TEAM_DIR, f), "utf8");
      expect({ f, leaks: [...namesIn(f, text), ...leaksOf(text)] }).toEqual({ f, leaks: [] });
    }
  });

  test("the generated file is the roster as it is now (bun run doug-team:build)", async () => {
    expect(await Bun.file(GENERATED).text()).toBe(renderDougTeamFiles(DOUG_TEAM_DIR));
  });
});

/** A script the prose cleaner used to break: a capitalized class, an attribute like a domain, an index by `nome`. */
const SCRIPT = [
  "import sys",
  "class Elem:",
  "    pass",
  "def ler(args, cache, nome):",
  "    return args.com, cache[nome], Elem()",
  'if __name__ == "__main__":',
  "    print(ler(sys.argv, {}, 0))",
  "",
].join("\n");
const PYTHON = Bun.which("python3") ?? false;

/** The house's own copy of two scripts, laid out as a texts folder: one fixes the archive's, one is new. */
function houseCopy(dir: string) {
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell variable, not a template literal
  write("skills/versoes-e-entrega/scripts/folha.sh", '#!/bin/bash\nPY="${PY:-python3}"\n$PY folha.py "$1"\n');
  write("skills/versoes-e-entrega/scripts/qa_studio.py", "import sys\nprint(sys.argv[1:])\n");
  // A skill the archive doesn't feed keeps the base's files: the house's copy isn't taken for it.
  write("skills/recorte-de-pessoa/scripts/outro.py", "print(1)\n");
  return dir;
}

/** A made-up archive laid out as the house's: its standing text, its manual with rules, a recipe and the library. */
function fakeArchive(dir: string) {
  const root = "editor-video-dougbot";
  const manual = zip([
    [
      "editor-video-zim/SKILL.md",
      "---\nname: editor-video-zim\ndescription: Manual de teste.\n---\n# Manual\n\nCarregue sempre e leia tudo. Fale com fulano@exemplo.com.br ou (11) 98765-4321.\n",
    ],
    [
      "editor-video-zim/references/regras/corte-e-ritmo.md",
      [
        "# Regras: corte e ritmo",
        "",
        "**R01. Corte sempre pela forma de onda.**",
        "Cada borda cai em silêncio real de pelo menos 80 ms. Padrão Quixabeira: olhe 1 s em volta.",
        "Por quê: em 26/10 a Quixabeira perdeu uma palavra, segundo",
        "o relatório da revisão.",
        "Fonte: `/home/alguem/kit/onda.py`.",
        "",
        "**R02. Vale curto dentro da palavra não é silêncio.**",
        "A oclusão de 20 a 40 ms não conta (≥ 1,40x no padrão Quixabeira).",
        "Ela dura, p. ex., 30 ms. O corte espera o fim dela.",
      ].join("\n"),
    ],
    [
      "editor-video-zim/references/regras/camera-reenquadre-motion.md",
      [
        "# Regras: câmera",
        "",
        "**R44. Jump cut: mudar posição e escala.**",
        "Corte dentro do mesmo ângulo alterna 1,00/1,12 no padrão Quixabeira.",
      ].join("\n"),
    ],
    ["editor-video-zim/references/clientes/quixabeira.md", "# Quixabeira\n\nTudo do cliente.\n"],
  ]);
  const outer = zip([
    [
      `${root}/1-agente/instrucoes-permanentes.md`,
      "# Instruções\n\nCole isto.\n\n---\n\nVocê é o editor. Leia a ficha (`references/clientes/`). Veja https://exemplo.com/x e o ok do Quixabeira por escrito; nada sobe antes.\n",
    ],
    [`${root}/2-skills-dougbot/0-mestre/editor-video-zim.zip`, manual],
    [`${root}/3-acervo/ferramentas-nuvem/LEIA-ME.md`, "# Nuvem\n\nToken em `~/.modal.toml`. Use L40S.\n"],
    [`${root}/3-acervo/scripts-comuns/qa_texto.py`, SCRIPT],
    [`${root}/3-acervo/scripts-comuns/folha.sh`, '#!/bin/bash\nPY=/home/alguem/venv/bin/python\n$PY folha.py "$1"\n'],
  ]);
  const path = join(dir, "archive.zip");
  writeFileSync(path, outer);
  return path;
}

describe("the craft compiler", () => {
  test("builds the agent and all 21 skills, with no name, contact, address or private path left", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sony-craft-"));
    try {
      const { craft, report } = await buildSonyCraft({
        zip: fakeArchive(dir),
        deny: ["Quixabeira"],
        codeFrom: houseCopy(join(dir, "casa")),
        python: PYTHON,
      });
      expect(Object.keys(craft.agents)).toEqual(["sony"]);
      expect(Object.keys(craft.skills).sort()).toEqual([...SONY_SKILLS].sort());
      const all = JSON.stringify(craft);
      for (const gone of [
        "Quixabeira",
        "quixabeira",
        "fulano@",
        "98765",
        "exemplo.com",
        "/home/alguem",
        "~/.modal",
        "26/10",
      ])
        expect({ gone, found: all.includes(gone) }).toEqual({ gone, found: false });
      expect(craftLeaks(craft)).toEqual([]);
      // The client's file never goes in; the rule does, its number kept, its incident and source gone.
      expect(Object.keys(craft.skillFiles["direcao-de-video"] ?? {}).some((p) => p.includes("clientes"))).toBe(false);
      const rules = craft.skillFiles["corte-pela-forma-de-onda"]?.["references/regras/corte-e-ritmo.md"] ?? "";
      expect(rules).toContain("pelo menos 80 ms");
      // A style's rule keeps its scope: never a rule for every video.
      expect(rules).toContain("(≥ 1,40x no padrão de uma receita específica)");
      expect(rules).toContain("Padrão de uma receita específica: olhe 1 s em volta.");
      expect(rules).not.toContain("Por quê");
      const agent = craft.agents.sony ?? "";
      expect(agent).toContain("# SONY, Editor-chefe de Vídeo");
      expect(agent).toContain("a memória do workspace sobre o cliente");
      expect(agent).toContain("o ok da pessoa responsável por escrito");
      expect(agent).toContain("present_video_templates");
      expect(agent).toContain("US$ 30");
      expect(agent).toContain("set_review_timeline");
      // Each rule whole, never cut inside a sentence (an abbreviation's period doesn't end one).
      expect(agent).toContain(
        "- **R01.** Corte sempre pela forma de onda. Cada borda cai em silêncio real de pelo menos 80 ms. Padrão de uma receita específica: olhe 1 s em volta.",
      );
      expect(agent).toContain("Ela dura, p. ex., 30 ms. O corte espera o fim dela.");
      expect(agent).not.toContain(PLACEHOLDER);
      // Precedence first, the camera by the product's policy (the house's camera rules stay in their skill).
      expect(agent.indexOf("## 0. Hierarquia de precedência")).toBeLessThan(agent.indexOf("## Regras máximas"));
      for (const said of [
        "analyze_reference_video",
        "check_video_edit",
        "run_skill_script",
        "## 1. Câmera e EDL por ideia",
      ])
        expect(agent).toContain(said);
      expect(agent).not.toContain("**R44.**");
      expect(agent).toContain(
        cameraLines([{ name: "x", camera: VIDEO_TEMPLATES[0]?.cameraPolicy }])[0]?.slice(4) ?? "-",
      );
      const camera =
        craft.skillFiles["tecnicas-de-movimento-e-camera"]?.["references/regras/camera-reenquadre-motion.md"];
      expect(camera).toContain("alterna 1,00/1,12 no padrão de uma receita específica");
      // Scripts as written: what the cleaner used to break stays; the house's copy wins and adds; every name resolves.
      expect(craft.skillFiles["versoes-e-entrega"]?.["scripts/qa_texto.py"]).toBe(SCRIPT);
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell variable, not a template literal
      expect(craft.skillFiles["versoes-e-entrega"]?.["scripts/folha.sh"]).toContain('PY="${PY:-python3}"');
      expect(craft.skillFiles["versoes-e-entrega"]?.["scripts/qa_studio.py"]).toBe("import sys\nprint(sys.argv[1:])\n");
      expect(craft.skillFiles["recorte-de-pessoa"]).toBeUndefined();
      expect(report.scripts).toEqual({ archive: 2, house: 1, added: 1 });
      expect(missingScripts(craft)).toEqual([]);
      expect(craftIntegrity(craft, { python: PYTHON })).toEqual([]);
      expect(report.archiveSkills).toEqual({ used: 1, client: 0, thirdParty: 0, unknown: 0 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a script that leaks fails the build: it is fixed in the house's copy, never cleaned", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sony-craft-"));
    try {
      await expect(buildSonyCraft({ zip: fakeArchive(dir), deny: ["Quixabeira"], python: PYTHON })).rejects.toThrow(
        /skillFiles\/versoes-e-entrega\/scripts\/folha\.sh: path/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a base bundle keeps its texts; the SONY's skills keep theirs and gain the file index", () => {
    const craft = {
      agents: { sony: "# SONY novo" },
      skills: {
        "direcao-de-video": "# novo\n\n## Arquivos desta skill\n\n- `references/a.md`\n",
        "render-nuvem-modal": "# nuvem\n",
      },
      skillFiles: { "direcao-de-video": { "references/a.md": "a" } },
    };
    const merged = mergeCraft(craft, {
      agents: { rosa: "# ROSA", sony: "# SONY velho" },
      skills: { "direcao-de-video": "# texto da casa" },
    });
    expect(merged.agents).toEqual({ rosa: "# ROSA", sony: "# SONY novo" });
    expect(merged.skills["direcao-de-video"]).toBe(
      "# texto da casa\n\n## Arquivos desta skill\n\n- `references/a.md`\n",
    );
    expect(merged.skills["render-nuvem-modal"]).toBe("# nuvem\n");
    expect(merged.skillFiles?.["direcao-de-video"]).toEqual({ "references/a.md": "a" });
    // A house body that already lists its files keeps one index: the one of the files shipped now.
    const again = mergeCraft(craft, {
      agents: {},
      skills: { "direcao-de-video": "# da casa\n\n## Arquivos desta skill\n\n- `velho.md`\n\n## Depois\n\nfim\n" },
    });
    expect(again.skills["direcao-de-video"]).toBe(
      "# da casa\n\n## Depois\n\nfim\n\n## Arquivos desta skill\n\n- `references/a.md`\n",
    );
    expect(withoutFileIndex("# a\n\n## Arquivos desta skill\n\n- `x`\n")).toBe("# a");
    expect(withoutFileIndex("# a\n\ntexto")).toBe("# a\n\ntexto");
  });

  test("a recipe's texts name its scripts where the skill keeps them", () => {
    const files = { "receitas/estudo/scripts/vt.py": "", "receitas/estudo.md": "", "scripts/own.py": "" };
    expect(recipeOfText("receitas/estudo.md")).toBe("estudo");
    expect(recipeOfText("receitas/estudo.parte-2.md")).toBe("estudo");
    expect(recipeOfText("receitas/estudo/notas/a.md")).toBe("estudo");
    expect(recipeOfText("references/a.md")).toBeNull();
    expect(recipeOfText("receitas/estudo/scripts/vt.py")).toBeNull();
    expect(
      rebaseScripts(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the skill folder's variable in a recipe, not a template literal
        'VT = python "${CLAUDE_SKILL_DIR}/scripts/vt.py"; rode `scripts/vt.py`, `scripts/own.py` ou `scripts/falta.py`',
        "estudo",
        files,
      ),
    ).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the skill folder's variable in a recipe, not a template literal
      'VT = python "${CLAUDE_SKILL_DIR}/receitas/estudo/scripts/vt.py"; rode `receitas/estudo/scripts/vt.py`, `scripts/own.py` ou `scripts/falta.py`',
    );
    // A folder of the recipe is rebased like a script; one the skill keeps at its root is not.
    expect(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the skill folder's variable in a recipe, not a template literal
      rebaseScripts('SK="${CLAUDE_SKILL_DIR}/motor"; S="${CLAUDE_SKILL_DIR}/scripts"', "azul", {
        "receitas/azul/motor/a.py": "",
        "scripts/b.py": "",
        "receitas/azul/scripts/c.py": "",
      }),
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the skill folder's variable in a recipe, not a template literal
    ).toBe('SK="${CLAUDE_SKILL_DIR}/receitas/azul/motor"; S="${CLAUDE_SKILL_DIR}/scripts"');
    // The recipe's own install folder is the skill's, before cleaning writes the recipe's name as the skill's.
    expect(
      asCarried(
        'PY="$HOME/.claude/skills/kinetic-x/.venv/bin/python"\nR="~/.claude/skills/kinetic-x/scripts/m.py"\n~/.claude/skills/outra/x.py',
        "kinetic-x",
      ),
    ).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the skill folder's variable in a recipe, not a template literal
      'PY="${CLAUDE_SKILL_DIR}/.venv/bin/python"\nR="${CLAUDE_SKILL_DIR}/scripts/m.py"\n~/.claude/skills/outra/x.py',
    );
    expect(renamedMentions("rode `scripts/m.py` e receitas/a/motor/. Fim.")).toBe(
      "rode `scripts/m.py` e receitas/a/motor/. Fim.",
    );
  });

  test("the cleaner's pieces: names by list, tokens, parentheses, rules and wrapped lines", () => {
    const cleaner = new Cleaner([], new Set(["corte", "onda"]), new Set(["quixabeira"]));
    expect(cleaner.clean("Corte da Quixabeira em https://exemplo.com e /home/x/y.", true)).toBe(
      "Corte da [nome] em (link) e <pasta>",
    );
    expect(cleaner.clean("Por quê: um caso\ncom data.\n\n- regra fica", true)).toBe("\n- regra fica");
    expect(withoutNamesInParentheses("escala (≥ 1,40x no padrão [nome]) e (do [nome])")).toBe(
      "escala (≥ 1,40x no padrão de uma receita específica) e",
    );
    expect(rulesOf("**R07. Título.**\nCorpo da regra.\n\nSegue aqui.\n\n**R08. Outra.**\n\n## Seção\n\nfora")).toEqual([
      { id: "R07", title: "Título.", body: "Corpo da regra.\n\nSegue aqui." },
      { id: "R08", title: "Outra.", body: "" },
    ]);
    expect(reflow("1. uma linha\n   que segue\n\n| a |\n| b |")).toBe("1. uma linha que segue\n\n| a |\n| b |");
    expect(leaksOf("veja https://github.com/a/b")).toEqual([]);
    expect(leaksOf("veja https://exemplo.com")).toEqual(["link"]);
  });

  test("a name written into another word is still a name: in the texts, the gate and the scripts' file names", () => {
    const hash = createHash("sha256").update("quixabeira").digest("hex");
    expect(joinedParts("QuixabeiraV2")).toEqual(["Quixabeira", "V", "2"]);
    expect(joinedParts("LUTQuixabeira")).toEqual(["LUT", "Quixabeira"]);
    expect(joinedParts("quixabeira")).toBeNull();
    expect(splitJoined("cubes/QuixabeiraSilva_v1.cube")).toBe("cubes/Quixabeira Silva_v 1.cube");
    const cleaner = new Cleaner([], new Set(["voz", "avatar", "fixos", "fonte"]), new Set(["quixabeira"]));
    expect(cleaner.clean("Voz QuixabeiraV2 e avatar fixos.", true)).toBe("Voz [nome] e avatar fixos.");
    expect(cleaner.clean("Fonte EditorQuixabeira.", true)).toBe("Fonte [nome].");
    // The gate reads the joined word as the name it holds; a script with it fails the build.
    expect(leaksOf("Voz QuixabeiraV2", new Set([hash]))).toEqual([`name 1-gram:${hash}`]);
    expect(scriptLeaksOf("lut = 'cubes/QuixabeiraSilva_v1.cube'", new Set([hash]))).toEqual([`name 1-gram:${hash}`]);
    expect(leaksOf("PowerPoint e YouTube", new Set([hash]))).toEqual([]);
  });

  test("a name that points at a style keeps the style's scope, as the recipe's alias when the name is one recipe's", () => {
    const hash = createHash("sha256").update("quixabeira").digest("hex");
    const cleaner = new Cleaner(
      [],
      new Set(["escala", "corte"]),
      new Set(["quixabeira"]),
      new Map([[hash, "receita-x"]]),
    );
    expect(cleaner.clean("Escala de 1,40x no padrão Quixabeira.", true)).toBe(
      "Escala de 1,40x no padrão da receita `receita-x`.",
    );
    expect(cleaner.clean("Corte (≥ 1,40x no estilo da Quixabeira).", true)).toBe(
      "Corte (≥ 1,40x no estilo da receita `receita-x`).",
    );
    expect(scopedNames("o caso [nome] e a [receita:y]")).toBe("o caso de uma receita específica e a [nome]");
    expect(withoutNamedSentences("- Padrão [nome]: ≥ 1,40x. Fale com [nome] antes.")).toBe(
      "- Padrão de uma receita específica: ≥ 1,40x.",
    );
  });

  test("sentences end where they end: never inside quotes, parentheses, code or after an abbreviation", () => {
    expect(sentencesOf('Use "1. depois 2." sempre. Ex. o corte (aprox. 3 s. ok). `a. B` fim. Sim.')).toEqual([
      'Use "1. depois 2." sempre.',
      "Ex. o corte (aprox. 3 s. ok).",
      "`a. B` fim.",
      "Sim.",
    ]);
    // A lowercase word after a period continues the sentence (a list, a number, a unit).
    expect(sentencesOf("Até 1,40x. no máximo. Fim.")).toEqual(["Até 1,40x. no máximo.", "Fim."]);
    expect(firstSentence("Corte seco, p. ex. no plano. Depois.")).toBe("Corte seco, p. ex. no plano.");
    const long = `${"Frase longa com muitas palavras. ".repeat(40)}`;
    const line = ruleLine({ id: "R09", title: "Título.", body: long });
    expect(line.length).toBeLessThanOrEqual(760);
    expect(line.endsWith(".")).toBe(true);
  });

  test("scripts: only public hosts and the machine's own folders, and every mark the cleaner leaves is refused", () => {
    expect(scriptLeaksOf("u = 'https://api.pexels.com/v1'; h = os.path.expanduser('~/.sam2/ckpt')")).toEqual([]);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a script's own template literal, as text
    expect(scriptLeaksOf("u = `http://127.0.0.1:${port}/index.html`")).toEqual([]);
    expect(scriptLeaksOf("u = 'https://minha-empresa.com.br/x'")).toEqual(["link"]);
    expect(scriptLeaksOf("PY=/home/alguem/venv/bin/python")).toEqual(["path"]);
    expect(scriptLeaksOf("sys.path.insert(0, os.path.expanduser('~/.claude/skills/outra/engine'))")).toEqual(["path"]);
    expect(scriptPath("receitas/a/motor/eng/cenas.py")).toBe("receitas/a/motor/eng/cenas.py");
    const files = (f: Record<string, string>) => ({ skillFiles: { "edit-falando": f } });
    expect(craftIntegrity(files({ "a.py": "x = cache[nome]\ny = [nome] + z\n" }), { python: PYTHON })).toEqual([]);
    expect(craftIntegrity(files({ "a.py": "import [nome] as G\n" }), { python: false })).toEqual([
      "skillFiles/edit-falando/a.py: a mark the cleaner leaves",
    ]);
    expect(craftIntegrity(files({ "a.js": "const u = '<domínio>';\n" }), { python: false })[0]).toContain("a mark");
    expect(craftIntegrity(files({ "b.sh": "if then fi (\n" }), { python: false })[0]).toContain(
      "skillFiles/edit-falando/b.sh:",
    );
    expect(craftIntegrity(files({ "c.mjs": "const = 1;\n" }), { python: false })[0]).toContain(
      "skillFiles/edit-falando/c.mjs:",
    );
    if (PYTHON) {
      const broken = craftIntegrity(
        files({ "d.py": "def f(:\n  pass\n", "e.py": "x = [1](2)\n", "f.py": "ok = 1\n" }),
        {
          python: PYTHON,
        },
      );
      expect(broken).toHaveLength(2);
      expect(broken[0]).toContain("skillFiles/edit-falando/d.py:");
      expect(broken[1]).toContain("skillFiles/edit-falando/e.py:");
    }
    // A script a text names must be there: in its own skill, the one it names, or (for the agent) any of the SONY's.
    const craft = {
      agents: { sony: "Rode `versoes-e-entrega:scripts/qa_studio.py` e `scripts/nao_existe.py`." },
      skills: { "edit-falando": "Use `receitas/r/motor/a.py` e `tecnicas-de-movimento-e-camera:scripts/b.py`." },
      skillFiles: {
        "versoes-e-entrega": { "scripts/qa_studio.py": "" },
        "edit-falando": { "receitas/r/motor/a.py": "" },
      },
    };
    expect(missingScripts(craft)).toEqual([
      "agents/sony: scripts/nao_existe.py",
      "skills/edit-falando: tecnicas-de-movimento-e-camera:scripts/b.py",
    ]);
  });
});

/*
 * The house's texts folder (kept apart, `DOUG_TEAM_TEXTS_DIR`): its scripts parse and leak nothing, and every script
 * the SONY's agent text and skills tell to run is there.
 */
const MATERIAL = process.env.DOUG_TEAM_TEXTS_DIR;
describe("the house's texts, kept apart", () => {
  test.if(Boolean(MATERIAL))("every script parses, leaks nothing, and each one the SONY's texts name is there", () => {
    const texts = textsOfFolder(MATERIAL as string);
    const craft = { agents: { ...texts.agents }, skills: { ...texts.skills }, skillFiles: { ...texts.skillFiles } };
    const scripts = Object.entries(craft.skillFiles).flatMap(([slug, f]) =>
      Object.keys(f)
        .filter((p) => /\.(py|sh|js|jsx|mjs|ts)$/.test(p))
        .map((p) => `${slug}/${p}`),
    );
    expect(scripts.length).toBeGreaterThan(100);
    // No script is split in parts or renamed to a placeholder any more.
    expect(scripts.filter((p) => /\.parte-\d+\.|(^|\/)x(\.|\/)/.test(p))).toEqual([]);
    const leaks = craftLeaks({ skillFiles: craft.skillFiles }).filter((l) => /\.(py|sh|js|jsx|mjs|ts)[ :]/.test(l));
    expect(leaks).toEqual([]);
    expect(craftIntegrity(craft, { python: PYTHON })).toEqual([]);
  });

  test("craftLeaks catches Windows Work paths without trailing slash, path-only leaks, env-var tokens, and allows don't", () => {
    const workPath = String.raw`E:\Work\ClientSample`;
    const sampleHash = createHash("sha256").update("quixabeirasample").digest("hex");
    const extra = new Set([sampleHash]);

    const proseAndScriptLeaks = craftLeaks(
      {
        skills: { "edit-falando": `Consulte ${workPath} e use QUÍXABEIRA? Wait: don't copy.` },
        skillFiles: {
          "edit-falando": {
            "scripts/quixabeirasample_tool.py": `BASE = r"${workPath}"\nKEY = "QUIXABEIRASAMPLE_WORK"\n# don't touch\n`,
          },
        },
      },
      extra,
    );
    expect(proseAndScriptLeaks.some((l) => l.startsWith("skills/edit-falando: path"))).toBe(true);
    expect(
      proseAndScriptLeaks.some((l) => l.startsWith("skillFiles/edit-falando/scripts/quixabeirasample_tool.py (path):")),
    ).toBe(true);
    expect(
      proseAndScriptLeaks.some((l) => l.startsWith("skillFiles/edit-falando/scripts/quixabeirasample_tool.py: path")),
    ).toBe(true);
    expect(proseAndScriptLeaks.some((l) => l.includes(sampleHash))).toBe(true);

    // CRAFT_NAMES are enforced even when no extra hash set is passed, while English "don't" stays clean.
    expect(craftLeaks({ skills: { "edit-falando": "Please don't add flash cuts." } })).toEqual([]);
    const builtInWord = String.fromCharCode(106, 97, 99, 107);
    expect(craftLeaks({ skills: { "edit-falando": `Contact ${builtInWord} later.` } }).length).toBeGreaterThan(0);

    // Lowercase Windows paths in both prose and Python scripts are caught, and hidden dotfiles are discovered.
    const lowerWork = String.raw`e:\work\projects`;
    const lowerUsers = String.raw`c:\users\dev`;
    const lowerHits = craftLeaks({
      skills: { "edit-falando": `Consult ${lowerWork} and ${lowerUsers}` },
      skillFiles: {
        "edit-falando": {
          "scripts/p.py": `P = r"${lowerWork}"\nU = r"${lowerUsers}"\n`,
        },
      },
    });
    expect(lowerHits.filter((l) => l.includes(": path")).length).toBe(4);

    const hiddenTmp = mkdtempSync(join(tmpdir(), "sony-hidden-guard-"));
    try {
      mkdirSync(join(hiddenTmp, "skills/edit-falando/.hidden"), { recursive: true });
      writeFileSync(join(hiddenTmp, "skills/edit-falando/.secret.md"), `Use ${lowerWork}\n`);
      writeFileSync(join(hiddenTmp, "skills/edit-falando/.hidden/run.py"), `X = r"${lowerWork}"\n`);
      const dotScan = [
        ...new Bun.Glob("{agents,skills}/**/*").scanSync({ cwd: hiddenTmp, onlyFiles: true, dot: true }),
      ];
      expect(dotScan.sort()).toEqual(["skills/edit-falando/.hidden/run.py", "skills/edit-falando/.secret.md"]);
    } finally {
      rmSync(hiddenTmp, { recursive: true, force: true });
    }
  });
});
