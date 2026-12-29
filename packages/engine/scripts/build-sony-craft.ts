/**
 * The SONY's craft, compiled from the house's audiovisual archive into the Doug team's texts
 * (docs/adr/doug-0030-time-doug.md, docs/adr/doug-0063-protected-house-material.md §5):
 *
 *   bun packages/engine/scripts/build-sony-craft.ts --zip <archive.zip> --out <out.json> [--base <texts.json>]
 *   bun packages/engine/scripts/build-sony-craft.ts --src <folder> --out <out.json> [--deny <words.txt>]
 *   … [--code-from <texts folder>]   (the house's own copy of each script: it wins over the archive's, and adds new ones)
 *   … [--sfx-out <pack.tar.gz>]   (also packs the archive's recorded sound effects for the audio bank)
 *
 * The archive (the house editor's manual, its rules, recipes, scripts and libraries) is never in this repository and
 * neither is what this writes: `--out` goes beside the other texts (`.doug-texts/`, ignored by git), as the bundle
 * `DOUG_TEAM_TEXTS` reads (`{ agents, skills, skillFiles }`). With `--base`, the other templates and skills of an
 * existing bundle are carried over and the SONY's are added on top.
 *
 * This file holds no craft: it reads every text from the archive and only decides where each one goes, by path or by
 * the SHA-256 of an archive skill's name (some name clients), and how it is cleaned. The few lines written here are
 * the product's own wiring (which tool shows the templates, where the timeline goes) and the product's rules for every
 * video (`PRODUCT_RULES`: no web-page look, no sound made in code, where sounds and storage come from), never the
 * house's method.
 *
 * With `--sfx-out`, the archive's recorded effects (`3-acervo/sfx-biblioteca/` and the SFX folders of the recipes'
 * own zips) are packed once each (by SHA-256) with an `index.json` for the audio bank (`audio-bank-build.ts`'s format)
 * and the library's `sfx_index.json`, as a `.tar.gz` that goes to the bank's storage, never into git; the index, with
 * no names in it, also becomes `som-do-video`'s `references/sfx-pack-index.json`.
 *
 * Cleaning, in order: the paragraphs that tell why a rule exists and where it came from (incidents, clients, dates) are
 * dropped; addresses, e-mails, phones, private paths, keys and ids are replaced; the archive's own skill names become the
 * house skill that carries them; then names are replaced by `[nome]`: the repository's denied names (by hash,
 * `scripts/leak-names.ts`, plus the material guard's list), names derived from the archive's client folders, words given
 * with `--deny`, and any capitalized word the product's vocabulary and the archive's prose never write in lower case.
 * A name that points at one recipe's style ("padrão <nome>") keeps that scope as the recipe's neutral alias ("padrão da
 * receita `x`"), so a rule written for one style never reads as a rule for every style.
 * Last, every text written is checked again (denied names, e-mails, phones, links outside GitHub, private paths): a line
 * that still holds one is dropped, and the build fails if anything survives that.
 *
 * Scripts are never cleaned: the cleaner reads prose, and a word swapped inside code breaks it. A script goes as it was
 * written (from `--code-from` when the house keeps its own copy, else from the archive) or the build fails: a script
 * that names someone, holds a private path or calls a private address is fixed in the house's copy, never here. Every
 * script must also parse (`python3 -m py_compile` with syntax warnings as errors, `bash -n`, the JavaScript parser),
 * hold none of the marks the cleaner leaves in prose, and every script a skill or the agent tells to run must exist.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { DENIED_1, DENIED_N, FIRST_WORD_HASHES, namesIn } from "../../../scripts/leak-names";
import type { AudioBankIndex } from "../src/video-audio-bank";
import { inflateZipEntry, listZip } from "../src/zip";
import { buildAudioBankIndex, inferCategory } from "./audio-bank-build";

const ENGINE = resolve(import.meta.dir, "..");
const REPO = resolve(ENGINE, "../..");
const ROSTER = join(ENGINE, "src/doug-team");

const SHA_CACHE_MAX = 50_000;
const shaCache = new Map<string, string>();
function sha(s: string): string {
  let h = shaCache.get(s);
  if (h === undefined) {
    h = createHash("sha256").update(s).digest("hex");
    if (shaCache.size >= SHA_CACHE_MAX) shaCache.clear();
    shaCache.set(s, h);
  }
  return h;
}

/** The SONY's 23 house skills, in the order its roster lists them. */
export const SONY_SKILLS = [
  "direcao-de-video",
  "corte-pela-forma-de-onda",
  "tecnicas-de-movimento-e-camera",
  "render-nuvem-modal",
  "timeline-e-filmcraft",
  "melhoria-continua-edicao",
  "recorte-de-pessoa",
  "edit-falando",
  "lettering-gigante",
  "tela-dividida",
  "cortes-de-live",
  "depoimento-em-shorts",
  "motion-editorial-papel",
  "documentario-e-vlog",
  "motion-premium-kinetic-type",
  "edicao-premium-3d",
  "animacao-explicativa",
  "filme-de-lancamento",
  "reels-de-imovel-por-renders",
  "direcao-de-cena-ia",
  "estudar-referencia",
  "som-do-video",
  "versoes-e-entrega",
] as const;
export type SonySkill = (typeof SONY_SKILLS)[number];

/**
 * Each archive skill by the SHA-256 of its frontmatter name: the house skills it feeds and the neutral folder its files
 * go under (`receitas/<alias>/`), or why it stays out. A skill not listed stays out too, and the report says so.
 */
interface ArchiveSkill {
  to?: SonySkill[];
  alias?: string;
  /** Its body is the manual's front page: its references are mapped one by one (`MANUAL_REFERENCES`). */
  manual?: true;
  out?: "client" | "third-party";
}
const ARCHIVE_SKILLS: Readonly<Record<string, ArchiveSkill>> = {
  "161a774a7d15318225ea7be80b0bd3c0299dcda21f80262972c1d93d7f145ca7": {
    to: ["direcao-de-video"],
    alias: "manual",
    manual: true,
  },
  cbda1e18180d5cefaaeb3983b55af7353344d2c7b4bf809b13e6aa1847940e94: {
    to: ["cortes-de-live"],
    alias: "cortes-de-live-premium",
  },
  c14ae0441a34e03270b0d3c74ef863582c15830874f24e331ba998c0f8439e3b: {
    to: ["motion-premium-kinetic-type"],
    alias: "kinetic-preto-e-dourado",
  },
  "340e702bd3fb9f55117c1e674826a9e4b773aa90ffd8520a4ddeaf4f29842f10": {
    to: ["edicao-premium-3d"],
    alias: "azul-com-telas-3d",
  },
  f5a8eb858711134d8127dc90421549105a64538c968b2b007f13be64e9f789f0: {
    to: ["edit-falando"],
    alias: "falando-premium-emocional",
  },
  d2d77f22c3ad0360a9128272a1bfb770e6cb76d0ccb7b2c845b63c249c39c815: {
    to: ["motion-premium-kinetic-type", "timeline-e-filmcraft"],
    alias: "ads-pro-palestra",
  },
  "758e91ef9657697b550c7907059c8c803a03658c58eab5705881d43d7305f608": {
    to: ["filme-de-lancamento"],
    alias: "promo-clean-cinema",
  },
  cee6c33cc000d886720dc54f9c5fc1aa74619dd56b8a94b5ea834aaf2da6c790: {
    to: ["motion-premium-kinetic-type"],
    alias: "lettering-prata-em-cascata",
  },
  b31470f50d73d681091b85545c6510816f44ddc31558dc859474535aadadf7f5: {
    to: ["melhoria-continua-edicao"],
    alias: "licoes-das-revisoes",
  },
  "0df95f429e7de9398df5fbbbd2b299941ba049ce97dfce88820a2195d3e3f15f": {
    to: ["edicao-premium-3d"],
    alias: "showreel-toda-palavra-visual",
  },
  e5d8d0c5ed0cfd360dcc245eb6f380a437a288a7fe9b7bc14a78f80d537f8081: {
    to: ["tela-dividida"],
    alias: "tela-dividida-premium",
  },
  c7d2ebf0459b33f1944f50093dbb04f5e1ae8e15fa7aaf7b8e93ec67d4c6cfd7: {
    to: ["depoimento-em-shorts", "timeline-e-filmcraft"],
    alias: "depoimento-em-9-shorts",
  },
  "1c46ed3ba146bfee3b6f4ec6db57db44d88862fc5a253e6b595a0b20897af978": {
    to: ["edit-falando", "documentario-e-vlog"],
    alias: "do-bruto-ao-mp4",
  },
  "75df55f1382ff75281f9f59849127b0508638096148e70c7bf772c18eaa05c18": {
    to: ["estudar-referencia"],
    alias: "estudo-quadro-a-quadro",
  },
  "40c4986f61454ef881e4f065851879a3c269e67a62cecaa7eeeee0706fd3b56d": {
    to: ["versoes-e-entrega"],
    alias: "fluxo-da-tarefa",
  },
  d50d70cf235c0d8bc5bf923819a3b15a747903743ae39b7528eada00b2969901: {
    to: ["filme-de-lancamento", "animacao-explicativa"],
    alias: "promo-de-produto",
  },
  b80cb1aa00ceeb93b9cfd68b82d9812e7683e4472412a33aff09718585e0b8c3: {
    to: ["versoes-e-entrega"],
    alias: "versoes-empilhadas",
  },
  "586c1f60fef49a529e6c33f4079fcf16ac400c55d949c96881ee92dd3079984c": {
    to: ["direcao-de-video"],
    alias: "diretor-do-qg",
  },
  c8bb2b3ee7d3b78a74f41c7dcc22022affa8251c57c0954810010846dba83688: {
    to: ["render-nuvem-modal"],
    alias: "render-na-nuvem",
  },
  "16c33573ed5e26f83b76208509f27febbbacaec45e3264cddbaefa01797b1fdc": {
    to: ["filme-de-lancamento"],
    alias: "promo-de-ferramenta",
  },
  // One client's flow, avatar or voice: never the house's.
  ae5687246d2cdcd13ad451f1bda76ac694e9a2a4afa8629e80ac3818b3cd222f: { out: "client" },
  "7af08c84f735e1ef8c26ec91ff6731480cd9488aacbb76d492f60c1b0e54f0ec": { out: "client" },
  "546ae3d7fff7bdf794f229cdd355a5e0def2d81f0bcad952ad68cd6e5ef12b4e": { out: "client" },
  "93edfbf8be214434071e79a0df2fb443b89a4a2ff4cb3a1c4817c3eb8c86ba1e": { out: "client" },
  "040d1e9497099eda4943512cdb6b5df30b72438a43cf4a0d4c7a90acf227d4af": { out: "client" },
  // Someone else's prompts with no verified license (the roster's `unresolved`): never copied into house texts.
  "1e4ad66d81c719ad6e1e0a8c0e38328352431212d0dd46d9e854d2be3d48cf7d": { out: "third-party" },
  "0349fab445ba7fbefd8ba2bd8dbf17285c854de9560811a25e5c3f146369ffd4": { out: "third-party" },
  "01ad9fe231a91c609fd22ade81c65308003346ef0721cbce5a1e03adea1198ed": { out: "third-party" },
  "2be9b29752449342d1cb1d54a7e9458b11e5738b7e9d72dc72bbf60ee517db28": { out: "third-party" },
  cbb7f7dddf2f590ebdd3fab744bab8b0ed0ae9883f070f2c523f89e4068be62c: { out: "third-party" },
  cde13e64ab15c97af1e8c0d34c0a3c22ed1a87dee13027e1467dc90bb416ed43: { out: "third-party" },
  "20be32ee8a609e1142a6faac79acfd8b20a15901a2c27a1a66cfa9e7ab5ee8f7": { out: "third-party" },
};

/** The manual's references (under its `references/`) and the house skills each one goes to. Client files never do. */
const MANUAL_REFERENCES: Readonly<Record<string, SonySkill[]>> = {
  "regras-de-ouro.md": ["direcao-de-video", "melhoria-continua-edicao"],
  "roteamento.md": ["direcao-de-video"],
  "contradicoes-resolvidas.md": ["direcao-de-video"],
  "erros-que-nao-voltam.md": ["direcao-de-video", "melhoria-continua-edicao", "versoes-e-entrega"],
  "ferramentas-de-terceiros.md": ["direcao-de-video"],
  "ferramentas-e-ambiente.md": ["render-nuvem-modal"],
  "fluxo-no-dougbot.md": ["versoes-e-entrega", "timeline-e-filmcraft"],
  "capas-e-thumbnails.md": ["versoes-e-entrega"],
  "motion-e-promo.md": ["filme-de-lancamento", "animacao-explicativa", "motion-editorial-papel"],
  "motion-e-promo-receitas.md": ["filme-de-lancamento", "animacao-explicativa", "motion-premium-kinetic-type"],
  "motion-e-promo-render.md": ["filme-de-lancamento", "tecnicas-de-movimento-e-camera", "timeline-e-filmcraft"],
  "filmes-com-ia.md": ["direcao-de-cena-ia"],
  "filmes-com-ia-prompts-e-qa.md": ["direcao-de-cena-ia"],
  "regras/corte-e-ritmo.md": [
    "corte-pela-forma-de-onda",
    "cortes-de-live",
    "depoimento-em-shorts",
    "documentario-e-vlog",
  ],
  "regras/texto-lettering-legenda.md": [
    "tecnicas-de-movimento-e-camera",
    "motion-premium-kinetic-type",
    "motion-editorial-papel",
    "edit-falando",
  ],
  "regras/camera-reenquadre-motion.md": [
    "tecnicas-de-movimento-e-camera",
    "edit-falando",
    "edicao-premium-3d",
    "reels-de-imovel-por-renders",
  ],
  "regras/audio.md": ["som-do-video", "documentario-e-vlog"],
  "regras/cor.md": ["direcao-de-video", "edit-falando"],
  "regras/qa-e-entrega.md": ["versoes-e-entrega", "melhoria-continua-edicao"],
  "regras/fluxo-aprovacao-comunicacao.md": ["versoes-e-entrega", "melhoria-continua-edicao"],
  "regras/infra-e-render.md": ["render-nuvem-modal"],
  "regras/geracao-com-ia.md": ["direcao-de-cena-ia", "reels-de-imovel-por-renders"],
};

/** The library's files (paths under the archive's root) and where each goes, as `<skill>:<path in the skill>`. */
const LIBRARY_FILES: Readonly<Record<string, string[]>> = {
  "1-agente/prova-do-editor.md": ["melhoria-continua-edicao:references/prova-do-editor.md"],
  "3-acervo/ferramentas-nuvem/LEIA-ME.md": ["render-nuvem-modal:references/nuvem-comandos.md"],
  "3-acervo/ferramentas-nuvem/nuvem.py": ["render-nuvem-modal:scripts/nuvem.py"],
  "3-acervo/scripts-comuns/pod/onda.py": ["corte-pela-forma-de-onda:scripts/onda.py"],
  "3-acervo/scripts-comuns/pod/bordas.py": ["corte-pela-forma-de-onda:scripts/bordas.py"],
  "3-acervo/scripts-comuns/receita_fireside/ferramentas/voz_cauda.py": [
    "corte-pela-forma-de-onda:scripts/voz_cauda.py",
  ],
  "3-acervo/scripts-comuns/alinhar.py": ["tecnicas-de-movimento-e-camera:scripts/alinhar.py"],
  "3-acervo/scripts-comuns/rastrear_multi.py": ["tecnicas-de-movimento-e-camera:scripts/rastrear_multi.py"],
  "3-acervo/scripts-comuns/qa_boca.py": [
    "tecnicas-de-movimento-e-camera:scripts/qa_boca.py",
    "versoes-e-entrega:scripts/qa_boca.py",
  ],
  "3-acervo/scripts-comuns/qa_texto.py": ["versoes-e-entrega:scripts/qa_texto.py"],
  "3-acervo/scripts-comuns/qa_texto_fala.py": ["versoes-e-entrega:scripts/qa_texto_fala.py"],
  "3-acervo/scripts-comuns/revisar_texto.py": ["versoes-e-entrega:scripts/revisar_texto.py"],
  "3-acervo/scripts-comuns/folha.sh": ["versoes-e-entrega:scripts/folha.sh"],
  "3-acervo/scripts-comuns/stills.sh": ["versoes-e-entrega:scripts/stills.sh"],
  "3-acervo/scripts-comuns/papel_kit.py": ["motion-editorial-papel:scripts/papel_kit.py"],
  "3-acervo/scripts-comuns/motion_telas.py": ["motion-editorial-papel:scripts/motion_telas.py"],
  "3-acervo/cor-base/color_match.py": ["edit-falando:scripts/cor/color_match.py"],
  "3-acervo/cor-base/cor_ab.py": ["edit-falando:scripts/cor/cor_ab.py"],
  "3-acervo/cor-base/look_neutral.py": ["edit-falando:scripts/cor/look_neutral.py"],
  "3-acervo/cor-base/make_cube.py": ["edit-falando:scripts/cor/make_cube.py"],
};

/** The SFX library's index, written as a reference page for `som-do-video`. */
const SFX_INDEX = "3-acervo/sfx-biblioteca/sfx_index.json";
/** The house's standing instructions for its editor, the agent's text. */
const STANDING = "1-agente/instrucoes-permanentes.md";

/**
 * The product's rules for every video the SONY makes, set by DougBot (docs/adr/doug-0136): written here because no
 * archive says them, and put at the very top of the agent's text and of the skills that make the picture and the sound.
 * They are what the product promises, not the house's method.
 */
export const PRODUCT_RULES = {
  precedence: [
    "## 0. Hierarquia de precedência (quando duas regras discordam, vale a de cima)",
    "",
    "1. **Regras máximas** (abaixo): zero estética HTML e zero SFX sintetizado. Nenhum pedido, referência ou receita passa por cima delas.",
    "2. **Pedido explícito do cliente** para esta tarefa.",
    "3. **Contrato da referência (frame a frame, lettering e motion blur)**: com vídeo de referência, carregue `video-frame-craft`, meça 100% dos quadros no fps nativo com `analyze_reference_video` e `estudar-referencia` (`vtools.py deep`, proibido amostrar só 1 fps), olhe tiras nativas + folhas de contato e copie o blueprint medido (cadência, escala/punch-ins, lettering a lettering, motion blur acoplado à velocidade, cor e som). Referência com 0 punch-in proíbe inventar punch-in ou zoom.",
    "4. **Ficha do cliente e memória aprovada** do workspace.",
    "5. **Receita escolhida**: o estilo ou a skill da tarefa.",
    "6. **Regras gerais da casa, cada uma no seu escopo**: a regra escrita para a receita X vale só para a receita X e nunca vaza para outro estilo.",
  ].join("\n"),
  laws: [
    "## Regras máximas (acima de qualquer receita, pedido ou atalho)",
    "",
    "1. **REGRA MÁXIMA #1: ZERO ESTÉTICA HTML.** Jamais crie vídeo com cara de HTML, página web, card genérico, pílula, fonte de sistema, animação linear ou template pronto. O visual é de produtora humana real: cinematografia, tipografia editorial, textura e 3D, câmera orgânica, motion blur e curvas Smooth ou Easy Ease. Qualquer quadro com cara de HTML reprova sozinho no QA, antes de ir para a revisão.",
    "2. **REGRA MÁXIMA #2: ZERO SFX PADRÃO DO CLAUDE OU SINTETIZADO EM CÓDIGO.** Jamais sintetize efeito sonoro ou trilha em código (numpy, scipy, sox, ffmpeg, bipes, whooshes de ruído, senoides) nem use som genérico improvisado. Todo SFX e toda trilha são áudio real gravado em estúdio, nesta cascata: (1) um serviço de som conectado, Epidemic Sound MCP ou ElevenLabs MCP, oferecendo conectar os dois quando faltarem; (2) o Doug Audio Bank, com `search_audio_bank` (o banco da casa no servidor de armazenamento, ou o pacote local pronto); (3) busca própria de gravações reais CC0 ou royalty-free, guardando a fonte e a licença de cada arquivo.",
  ].join("\n"),
  sound: [
    "## Som real, na cascata",
    "",
    "- (1) Serviço de som conectado: Epidemic Sound MCP (trilhas licenciadas e efeitos gravados, por clima, andamento e duração) e ElevenLabs MCP (efeito específico e locução pelo modelo de áudio). Faltando um deles, ofereça conectar com `offer_connect_app` antes de seguir, dizendo o que ele traz.",
    "- (2) Doug Audio Bank com `search_audio_bank`: efeitos e trilhas gravados, com duração, `hitMs`, ganho, loudness e licença, mais os níveis de mixagem de entrega. Passe em `exclude_ids` as trilhas que vídeos anteriores já usaram, para nunca repetir música. Sem banco configurado, a ferramenta diz o que fazer.",
    "- (3) Busca própria de gravações reais CC0 ou royalty-free, com a licença que permite este uso; anote fonte e licença na timeline. Nunca sintetize um som para tapar o buraco.",
    "- Cada efeito entra pelo seu `hitMs`: o pico cai no corte, na palavra ou no impacto visual, nunca o começo do arquivo.",
  ].join("\n"),
  camera: [
    "## 1. Câmera e EDL por ideia",
    "",
    "- Quem fala para a câmera fica em enquadramento parado de 1,00× por padrão, sem zoom nem punch-in, e o mesmo vale para depoimento, editorial de papel, documentário, produto e tela dividida: a escala muda só com intenção narrativa clara ou porque o contrato da referência pede.",
    "- Referência calma (`maxPunchesPerMin == 0`): 0 punch-in e 0 zoom. O ritmo vem de cortes limpos por ideia, B-roll variado e legenda editorial sutil.",
    "- Referência protocolar (punch-in espaçado, `protocolar_spaced_punch_in`): replique a cadência medida, o `minPunchSpacingMs` e a escala (~1,10 a 1,15×), com o punch no quadro exato do corte. Nunca pingue-pongue A-B-A rápido.",
    "- Nunca alterne escalas sozinho (1,00/1,12 ou A-B-A) nos cortes de pausa: o corte de pausa mantém o enquadramento ou é coberto por um inserto. Nos motores da casa a alternância (`ALTERNAR_ZOOM`, `alternar_zoom`) fica desligada e só liga pelo contrato da referência.",
    '- Monte a EDL por ideia completa: os microcortes de uma mesma ideia viram um plano só. Corte na forma de onda, com pelo menos 80 ms de silêncio real em cada borda, contado do ataque real da fala; tire a conversa antes da primeira frase e a sobra do fim ("tá bom"), sem nunca cortar uma consoante.',
    "- Nenhum B-roll ou inserto com menos de 0,8 s e nenhuma volta ao rosto com menos de 1,0 s, a não ser por intenção explícita. O mesmo clipe de B-roll nunca se repete quando há material diferente.",
    "- Nenhum trecho de vários segundos de rosto parado quando há B-roll disponível: ilustre a ideia (B-roll, foto, tela) ou corte por ideia.",
    "- Entre duas mudanças de escala, pelo menos 2,5 a 4,0 s. Em quem fala para a câmera o teto fica entre 1,10 e 1,16×, e nenhum estilo passa de 1,30×, fora o Lettering Gigante, em que a câmera vai do quadro aberto (1,00×) ao rosto (até 1,65×) porque a letra vive na cena.",
  ].join("\n"),
  captions: [
    "## 2. Legenda, tipografia e contraste local",
    "",
    "- Use sempre os motores e skills de lettering da casa (`tecnicas-de-movimento-e-camera` R20 a R42, `edit-falando` via `letreiros.py` com `L.bloco`, `L.forte`, `L.capa`/`L.heroi` e `recorte-de-pessoa`, `L.digita`; ou `motion-premium-kinetic-type`, `edicao-premium-3d`, `hyperframes` e `captions-overlay`): nunca improvise legenda simples do zero em `PIL.ImageDraw` sem tipografia editorial nem hierarquia.",
    "- Separe câmera da referência e tipografia editorial: respeite sempre a cadência de câmera medida da referência (`maxPunchesPerMin == 0` proíbe zoom e punch-in). Em lettering/legenda, salvo pedido explícito do cliente por legenda simples sem letreiros, aplique o craft editorial da casa (**R28** lock-ups encaixados, **R29** termo-chave maior em bold/serifa, **R32** variação a cada ~5 s, **R35** par sans + serifa itálica com tracking negativo, **R25/R26** na fala), alternando lock-ups/destaques nos ganchos e frases-chave com legenda corrida limpa nos trechos de ligação.",
    "- **R37 estrita:** nunca pinte faixa horizontal escura, degradê preto ou retângulo escuro borrado (scrim/tarja) atrás do texto **E nunca use sombra preta/escura (`sombra preta`, `drop shadow` escuro) nos glifos**. Use apenas halo suave em 2 camadas **na cor da própria letra** (interna 3% do corpo a 65%, externa 32% a 26%) com área escura/enquadramento limpo atrás.",
    "- **No máximo 2 linhas por bloco** (nunca renderize 3 linhas nem empilhe 3 versos separados por ` / ` no `text.content`), quebradas por frase, sem palavra órfã (**R22**): nunca uma palavra curta sozinha na linha.",
    "- Área segura (**R20/R21**): fora dos 14% de cima e dos 22% de baixo do quadro, longe do rosto, da boca e das mãos.",
    "- **Contraste local por glifo e pior palavra em todo quadro decodificado** (**R38**, >= 4,5:1 WCAG em texto corrido e >= 3:1 em título grande), medido contra a vizinhança imediata (janela local ≤ 24 px e anel 3–8 px em volta do glifo — nunca janelas largas de ~108 px que mascaram pontas claras), para **todas as cores e palavras de destaque**: nunca aceite contraste bom apenas na média do bloco se a ponta direita da palavra cruzar um telão/parede clara (< 3,0:1); reenquadre, reposicione o bloco ou mude o plano de B-roll. Nunca jogue vermelho escuro/médio (`#e63946`, `#d93829`) direto sobre pele ou fundo médio (< 2,2:1); prefira branco/creme/champanhe sobre área escura limpa.",
  ].join("\n"),
  mix: [
    "## 3. Áudio real de produtora",
    "",
    "- Meça o ruído de fundo nas pausas antes de tratar a voz. Depois, passa-alta (`highpass=f=75`) e redução de ruído leve e seletiva (`afftdn` ou `arnndn`): a limpeza preserva as consoantes.",
    "- Efeitos e trilha só de áudio real, pela cascata de som real (com `search_audio_bank`), nunca sintetizados.",
    "- Trilha e efeitos abaixam sob a voz pela envoltória dela, suave, nunca em degraus.",
    "- Entrega a −14,0 ± 0,4 LUFS integrados e pico verdadeiro de no máximo −1,2 dBTP, sem silêncio morto e sem corte que come sílaba.",
  ].join("\n"),
  flow: [
    "## 4. Fluxo de ferramentas e QA obrigatório",
    "",
    "1. Com referência, carregue `video-frame-craft` e chame `analyze_reference_video` primeiro (mais `vtools.py deep` da skill `estudar-referencia`, proibido 1 fps): olhe as tiras quadro a quadro no fps nativo, as folhas dos cortes e a visão geral, e trave câmera, lettering e motion blur no contrato medido.",
    "2. Os scripts da casa rodam com `run_skill_script` (a skill e o caminho dentro dela), nunca por um caminho de outra máquina.",
    "3. Antes da entrega, rode `versoes-e-entrega:scripts/qa_studio.py` no arquivo final com `--legendas` e `--voz` (e `--ref` quando houver referência), abra e leia `qa_overview.jpg` e `qa_cuts.jpg` e corrija toda falha.",
    "4. Chame `check_video_edit` com o `reference_id` e a `timeline`, olhe as folhas que ele devolve e corrija todo achado `fix`. O que reprovar volta para a edição antes da revisão.",
    "5. Entregue com `send_for_review`: o `artifact_id` do vídeo, a `timeline` multitrilha completa e o `reference_id`.",
    "6. Toda decisão no Revisor e toda correção de uma pessoa viram aprendizado: a ficha do cliente com `remember` e a regra da tarefa com `update_skill` na camada do workspace (a skill da casa não se edita).",
  ].join("\n"),
  cloud: [
    "## Nuvem e armazenamento",
    "",
    "- Render, encode e Blender vão para o Modal (`nuvem-*`, GPU L40S, nunca H100). Sem conta do Modal configurada (token no Cofre ou no ambiente do computador), oriente a pessoa a criar uma conta gratuita no Modal: cada conta cadastrada recebe US$ 30 por mês em créditos. Guarde o token no Cofre, nunca no chat.",
    "- Antes de baixar um lote grande de material bruto, confira o espaço livre do disco (`df -h`). Se a máquina ou a VPS da pessoa não tiver espaço, sugira alugar uma Storage VM dedicada (como a HostHatch Storage VM) para guardar o bruto, o banco de áudio e os intermediários, com o render no Modal.",
  ].join("\n"),
} as const;

/** The skills that open with the two laws: the ones that decide the picture and the sound. */
const LAW_SKILLS: ReadonlySet<string> = new Set(["direcao-de-video", "tecnicas-de-movimento-e-camera", "som-do-video"]);
/** The product's sections a skill opens with after the laws. */
const PRODUCT_SECTIONS: Readonly<Record<string, readonly (keyof typeof PRODUCT_RULES)[]>> = {
  "direcao-de-video": ["precedence", "camera", "flow"],
  "tecnicas-de-movimento-e-camera": ["precedence", "camera", "captions"],
  "edit-falando": ["camera", "captions"],
  "som-do-video": ["sound", "mix"],
  "versoes-e-entrega": ["flow"],
  "render-nuvem-modal": ["cloud"],
};

/**
 * What each skill's body opens with, by source: `manual` (the manual's front page), `ref:<path>` (a manual reference),
 * `skill:<alias>` (an archive skill's body), `lib:<path>` (a library file). The rest goes in its files.
 */
const BODY_SOURCES: Readonly<Record<SonySkill, string[]>> = {
  "direcao-de-video": ["manual", "skill:diretor-do-qg"],
  "corte-pela-forma-de-onda": ["ref:regras/corte-e-ritmo.md"],
  "tecnicas-de-movimento-e-camera": ["ref:regras/camera-reenquadre-motion.md", "ref:regras/texto-lettering-legenda.md"],
  "render-nuvem-modal": [
    "skill:render-na-nuvem",
    "lib:3-acervo/ferramentas-nuvem/LEIA-ME.md",
    "ref:regras/infra-e-render.md",
  ],
  "timeline-e-filmcraft": ["ref:motion-e-promo-render.md", "ref:fluxo-no-dougbot.md"],
  "melhoria-continua-edicao": ["skill:licoes-das-revisoes", "ref:erros-que-nao-voltam.md"],
  "recorte-de-pessoa": [],
  "edit-falando": ["skill:falando-premium-emocional"],
  // Studied from a measured reference, with an engine of its own: nothing in the archive feeds it.
  "lettering-gigante": [],
  "tela-dividida": ["skill:tela-dividida-premium"],
  "cortes-de-live": ["skill:cortes-de-live-premium"],
  "depoimento-em-shorts": ["skill:depoimento-em-9-shorts"],
  "motion-editorial-papel": ["ref:motion-e-promo.md"],
  "documentario-e-vlog": ["skill:do-bruto-ao-mp4"],
  "motion-premium-kinetic-type": ["skill:kinetic-preto-e-dourado", "skill:lettering-prata-em-cascata"],
  "edicao-premium-3d": ["skill:showreel-toda-palavra-visual", "skill:azul-com-telas-3d"],
  "animacao-explicativa": ["ref:motion-e-promo-receitas.md"],
  "filme-de-lancamento": ["skill:promo-clean-cinema"],
  "reels-de-imovel-por-renders": ["ref:regras/camera-reenquadre-motion.md"],
  "direcao-de-cena-ia": ["ref:filmes-com-ia.md", "ref:regras/geracao-com-ia.md"],
  "estudar-referencia": ["skill:estudo-quadro-a-quadro"],
  "som-do-video": ["ref:regras/audio.md"],
  "versoes-e-entrega": ["ref:regras/qa-e-entrega.md", "ref:regras/fluxo-aprovacao-comunicacao.md"],
};

/** The skills the archive feeds: a recipe's, a manual reference's, a library file's or a body's. */
const FED_SKILLS: ReadonlySet<string> = new Set([
  ...Object.values(ARCHIVE_SKILLS).flatMap((a) => a.to ?? []),
  ...Object.values(MANUAL_REFERENCES).flat(),
  ...Object.values(LIBRARY_FILES)
    .flat()
    .map((t) => t.split(":")[0] as string),
  ...Object.entries(BODY_SOURCES)
    .filter(([, sources]) => sources.length)
    .map(([slug]) => slug),
]);

const TEXT_FILE = /\.(md|txt|json|py|sh|js|jsx|mjs|cjs|ts|yaml|yml|toml|html|css)$/i;
const CODE_FILE = /\.(py|sh|js|jsx|mjs|cjs|ts)$/i;
/** A recipe's folders that hold clients' examples, assets or third parties' code: never read. */
const SKIPPED_DIRS =
  /(^|\/)(exemplos?|examples?|projetos_exemplo|assets|kit|fonts?|fontes|node_modules|clientes|notas-de-cliente|memorias|acervo|modelos|comum|vendor|\.git)(\/|$)/i;
/** The largest code file kept, and what one recipe's code may add up to. */
const CODE_MAX = 100_000;
const CODE_BUDGET = 700_000;
/** A skill's body, and each file's part: DougBot reads reference texts up to 40,000 characters. */
export const BODY_MAX = 38_000;
export const FILE_PART_MAX = 38_000;
const ARCHIVE_TEXT_MAX = 600_000;
const NESTED_ZIP_MAX = 60_000_000;

export const PLACEHOLDER = "[nome]";

/** A denied word that is a tool rather than a person, by its hash: replaced by what it does. */
const TOOL_WORDS: Readonly<Record<string, string>> = {
  "919df93652392b73ca6bbc306b0beeb75a94a46c7f55ffc2c67916a123ecaa25": "motion",
};

/**
 * A script's file or folder whose name is someone's, by the SHA-256 of its lower-case stem: the neutral name it takes.
 * The house's copy of the scripts that import it (`--code-from`) uses the same name, so imports keep working.
 */
const SCRIPT_RENAMES: Readonly<Record<string, string>> = {
  "72831924521887e6638e686d6d004cd6cefe48168d2d4e2c40d29115b9c611b9": "letreiro_base",
  "6f00e864c7dcc8c38fb2f5246f0485877a36041f7c2e5c65abc54528af0c07d3": "exemplo_dupla",
  cee6c33cc000d886720dc54f9c5fc1aa74619dd56b8a94b5ea834aaf2da6c790: "lettering_prata",
};

/**
 * A word written joined (`CamelCase`, letters and digits together) split into its parts, or null when it is one part:
 * a name written into another word ("FulanoV2", "LUT_FulanoSilva_v1") is still a name.
 */
export function joinedParts(word: string): string[] | null {
  const parts = word
    .split(/(?<=\p{Ll})(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})|(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})/u)
    .filter(Boolean);
  return parts.length > 1 ? parts : null;
}

/** A text with every joined word split into its parts, for the name checks. */
export function splitJoined(text: string): string {
  return text.replace(/[\p{L}\p{N}]+/gu, (w) => joinedParts(w)?.join(" ") ?? w);
}

/** A path inside a skill with each file or folder named after someone renamed (`SCRIPT_RENAMES`), the rest as is. */
export function scriptPath(path: string): string {
  return path
    .split("/")
    .map((segment) => {
      const dot = segment.lastIndexOf(".");
      const stem = dot > 0 ? segment.slice(0, dot) : segment;
      const to = SCRIPT_RENAMES[sha(stem.toLowerCase())];
      return to ? `${to}${dot > 0 ? segment.slice(dot) : ""}` : segment;
    })
    .join("/");
}

/**
 * A text's mentions of a renamed script or folder (a word with a dot or a slash: `x.py`, `x/run.py`) written with the
 * name it ships under (`scriptPath`), before the cleaner reads the text: else the cleaner would take the old name for
 * a person's or a skill's and the text would name a script the skill doesn't have.
 */
export function renamedMentions(text: string): string {
  return text.replace(/[\w.-]*[./][\w./-]*/g, (word) => (/[\p{L}\p{N}]/u.test(word) ? scriptPath(word) : word));
}

/**
 * A recipe's text as the skill that carries it reads it: its own install folder (`~/.claude/skills/<its name>/`, with
 * `$HOME` or `~`) is the skill's folder (`${CLAUDE_SKILL_DIR}/`, rebased into the recipe's later), and its renamed
 * scripts go by their new names. Done before cleaning, which writes the recipe's name as the skill's.
 */
export function asCarried(text: string, name: string): string {
  const own = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const install = new RegExp(`(?:\\$\\{?HOME\\}?|~)/\\.claude/skills/${own}/`, "g");
  return renamedMentions(text.replace(install, `\${CLAUDE_SKILL_DIR}/`));
}

/**
 * Words that stay when written capitalized though the vocabulary never has them in lower case: public names of the
 * craft (type faces, tools, gear) and ordinary words of the trade.
 */
const PUBLIC_NAMES = new Set(
  (
    "montserrat archivo newsreader manrope helvetica neue grotesk baskerville libre playfair poppins satoshi arial " +
    "bebas gotham fraunces didone bodoni garamond gilroy aeonik cormorant oswald gambetta geist inter tight instrument " +
    "serif sans mono roboto lato anton syne clash haas semibold oblique pangram brush " +
    "blender modal whisper scribe instagram reels youtube tiktok kling sora veo seedance adobe premiere resolve fairlight " +
    "cycles eevee pexels epidemic unsplash pixabay wikimedia commons trello asana metricool anthropic claude google apple " +
    "microsoft mozilla chrome chromium python node bun topaz cloudflare playwright puppeteer remotion davinci blackmagic " +
    "fusion muse suno elevenlabs openai gemini midjourney runway luma higgsfield nano banana keynote vimeo hugging " +
    "leica kodak fujifilm fuji portra ektar cinestill ilford hasselblad panavision nikon panasonic pentax sony canon " +
    "mavic arri cineon oklab gaussian hermite laplaciano kanade lucas lubezki deakins " +
    "english portuguese spanish chinese japanese korean latin brasil brazil europa america " +
    "linux windows mac macos ubuntu ios android webgl webgpu opencv numpy pillow optix cuda nvidia intel ryzen amd " +
    "sam florence grounding dino lut doug dougbot sony revisor drive rec mbps popen principled roughness coat mesh " +
    "traceback lanczos euler vulkan dolby haar segoe apache cine buffer boolean plosive remapping tritone splice " +
    "abreviacoes recomendo fricativas fricativa observacoes equivalencias consistencia estabilizador estabilizar " +
    "transcritor ortografia dicas contencao monotono autocritica avancado variedade timbres mixando normalizando " +
    "explorando estudando decupando animando improvisado remapeia calibracao equalizacao"
  ).split(" "),
);

// ---------------------------------------------------------------------------------------------------------------
// The archive as a tree of texts.

/** Every text file of the archive by its path (the root folder dropped, a nested zip read as a folder). */
export type Tree = Map<string, string>;

function readZipInto(bytes: Uint8Array, prefix: string, tree: Tree, depth: number) {
  for (const entry of listZip(bytes)) {
    if (entry.symlink) continue;
    const path = `${prefix}${entry.path}`;
    if (/\.zip$/i.test(entry.path)) {
      if (depth < 3 && entry.size <= NESTED_ZIP_MAX)
        readZipInto(inflateZipEntry(bytes, entry), `${path.replace(/\.zip$/i, "")}/`, tree, depth + 1);
      continue;
    }
    if (!TEXT_FILE.test(entry.path) || entry.size > ARCHIVE_TEXT_MAX) continue;
    const text = new TextDecoder().decode(inflateZipEntry(bytes, entry));
    if (!text.includes("\0")) tree.set(path, text.replace(/\r\n?/g, "\n"));
  }
}

function readFolderInto(dir: string, prefix: string, tree: Tree) {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) readFolderInto(full, `${prefix}${name}/`, tree);
    else if (/\.zip$/i.test(name)) readZipInto(readFileSync(full), `${prefix}${name.replace(/\.zip$/i, "")}/`, tree, 1);
    else if (TEXT_FILE.test(name) && stat.size <= ARCHIVE_TEXT_MAX) {
      const text = readFileSync(full, "utf8");
      if (!text.includes("\0")) tree.set(`${prefix}${name}`, text.replace(/\r\n?/g, "\n"));
    }
  }
}

/** The archive's texts, its single root folder dropped so paths read `1-agente/…`, `2-skills-dougbot/…`. */
export function readArchive(from: { zip?: string; src?: string }): Tree {
  const raw: Tree = new Map();
  if (from.zip) readZipInto(readFileSync(from.zip), "", raw, 0);
  else if (from.src) readFolderInto(from.src, "", raw);
  const roots = new Set([...raw.keys()].map((p) => p.split("/")[0]));
  const only = roots.size === 1 && [...raw.keys()].every((p) => p.includes("/")) ? [...roots][0] : null;
  if (!only) return raw;
  return new Map([...raw].map(([path, text]) => [path.slice(only.length + 1), text]));
}

/** A Markdown file's frontmatter (parsed) and its body. */
export function splitFrontmatter(text: string): { meta: Record<string, unknown>; body: string } {
  const m = /^---\n([\s\S]*?)\n---[ \t]*\n?([\s\S]*)$/.exec(text);
  if (!m) return { meta: {}, body: text };
  let meta: Record<string, unknown> = {};
  try {
    meta = (Bun.YAML.parse(m[1] ?? "") ?? {}) as Record<string, unknown>;
  } catch {
    // Some archive files carry tool lists YAML can't read: their name and description are still plain lines.
    for (const key of ["name", "description"]) {
      const v = new RegExp(`^${key}:\\s*(.+)$`, "m").exec(m[1] ?? "")?.[1];
      if (v) meta[key] = v.trim().replace(/^["']|["']$/g, "");
    }
  }
  return { meta, body: m[2] ?? "" };
}

export interface FoundSkill {
  hash: string;
  name: string;
  dir: string;
  plan: ArchiveSkill | null;
}

/** Every SKILL.md of the archive's skills, each with its plan (or none: it stays out). */
export function archiveSkills(tree: Tree): FoundSkill[] {
  const found: FoundSkill[] = [];
  for (const [path, text] of tree) {
    if (!path.endsWith("/SKILL.md") || !path.startsWith("2-skills-dougbot/")) continue;
    const name = String(splitFrontmatter(text).meta.name ?? "").trim();
    if (!name) continue;
    const dir = dirname(path);
    // The manual carries copies of other skills under its own `acervo/`: only top-level skills count.
    if (found.some((f) => dir.startsWith(`${f.dir}/`))) continue;
    const hash = sha(name);
    found.push({ hash, name, dir, plan: ARCHIVE_SKILLS[hash] ?? null });
  }
  return found.sort((a, b) => (a.dir < b.dir ? -1 : 1));
}

// ---------------------------------------------------------------------------------------------------------------
// Cleaning.

const EMAIL = /[\w.+-]+@[\w-]+\.[\w.-]*[a-z]/gi;
/** The material guard's phone: "+55 11 98765-4321", "(11) 3456-7890". */
const PHONE = /(?:\+\d{1,3}[\s.-]?)?\(?\b\d{2,3}\)?[\s.-]?\d{4,5}[\s.-]\d{4}\b/g;
const LINK = /(?:https?:\/\/|www\.)[a-z0-9][^\s)>\]"'`]*/gi;
const ALLOWED_HOSTS = new Set(["github.com", "raw.githubusercontent.com"]);
const PRIVATE_PATH =
  /(?:(?:~|\/home|\/Users|\/opt|\/mnt|\/srv|\/root|\/var\/www)(?:\/|\\)[^\s`'")\]>,;]*|[A-Za-z]:[/\\]+(?:Users|Work)(?:[/\\]+[^\s`'")\]>,;]*)*)/gi;
const BARE_DOMAIN = /\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|app|dev|co|me|chat|br|studio)(?:\.br)?\b(?!\.[a-z])/gi;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const SECRETISH = /\b(?:sk|pk|rk|ghp|gho|ghs|xox[abp]|AKIA)[-_][A-Za-z0-9_-]{8,}\b/g;
const LONG_ID = /\b(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*[A-Z])[A-Za-z0-9]{20,}\b/g;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const PRIVATE_HOST = /\b[a-z0-9-]+\.(?:local|lan|internal|tailnet|ts\.net)\b/gi;
/** A paragraph that tells where a rule came from or why (an incident, a client, a date): dropped with what follows. */
const ATTRIBUTION =
  /^\s*(?:[-*]\s*)?(?:\*\*|_)?(?:por qu[eê]|porque|fontes?|origem|source|sources|why|motivo|incidente|caso real|quem pediu|cliente)(?:\*\*|_)?\s*:/i;
const BLOCK_START = /^\s*(?:$|#|[-*+]\s|\d+[.)]\s|\||>|\*\*R\d|```)/;

const normalize = (w: string) => w.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

export interface CleanStats {
  attributionLines: number;
  redacted: Record<string, number>;
}

/**
 * The cleaner: what it denies is built once from the repository's lists, the archive and `--deny`; each text then goes
 * through `clean`. `redacted` counts each kind of replacement (never the word).
 */
export class Cleaner {
  readonly stats: CleanStats = { attributionLines: 0, redacted: {} };
  private readonly denied1: Set<string>;
  private readonly cache = new Map<string, string>();
  private skillNames: [RegExp, string][] = [];

  /**
   * `recipeOf` maps a name (by the hash of its lower-case form) to the alias of the one recipe it belongs to: a name
   * that points at a style keeps that scope (`[receita:<alias>]`, then "padrão da receita `<alias>`").
   */
  constructor(
    extraDenied: Iterable<string>,
    private readonly dictionary: ReadonlySet<string>,
    private readonly derived: ReadonlySet<string>,
    private readonly recipeOf: ReadonlyMap<string, string> = new Map(),
  ) {
    this.denied1 = new Set([...DENIED_1, ...extraDenied]);
  }

  /** Whether a word is a name the lists or the archive's layout deny (never a guess from its capital letter). */
  isName(word: string): boolean {
    const n = normalize(word);
    if (!/[a-z]/.test(n)) return false;
    const h = this.hash(n);
    return !TOOL_WORDS[h] && (this.denied1.has(h) || this.derived.has(n));
  }

  /** The mark a name leaves: its recipe's when it has one, else the placeholder. */
  private markOf(word: string): string {
    const alias = this.recipeOf.get(this.hash(normalize(word)));
    return alias ? `[receita:${alias}]` : PLACEHOLDER;
  }

  /** The archive's skill names, each written as the house skill (or neutral words) that carries it now. */
  renameSkills(map: ReadonlyMap<string, string>) {
    this.skillNames = [...map]
      .sort((a, b) => b[0].length - a[0].length)
      .map(([name, to]) => [
        new RegExp(`(?<![\\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "g"),
        to,
      ]);
  }

  private count(kind: string, n = 1) {
    this.stats.redacted[kind] = (this.stats.redacted[kind] ?? 0) + n;
  }

  private hash(w: string) {
    let h = this.cache.get(w);
    if (!h) {
      h = sha(w);
      this.cache.set(w, h);
    }
    return h;
  }

  /** Whether a word (as written) is a name to replace, and by what. */
  private nameOf(word: string): string | null {
    const n = normalize(word);
    if (!/[a-z]/.test(n)) return null;
    const h = this.hash(n);
    if (TOOL_WORDS[h]) return TOOL_WORDS[h];
    if (this.denied1.has(h)) return PLACEHOLDER;
    if (this.derived.has(n)) return PLACEHOLDER;
    // A capitalized word nobody writes in lower case, that isn't a public name, is someone's name.
    if (/^\p{Lu}\p{Ll}{2,}$/u.test(word) && !this.ordinary(n) && !PUBLIC_NAMES.has(n)) return PLACEHOLDER;
    return null;
  }

  /** A joined word ("FulanoV2") holding a name the lists or the layout deny: by the lists only, never by capitals. */
  private joinedNameOf(word: string): string | null {
    const parts = joinedParts(word)?.map(normalize);
    if (!parts) return null;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] as string;
      if (!/[a-z]/.test(part)) continue;
      const h = this.hash(part);
      if (!TOOL_WORDS[h] && (this.denied1.has(h) || this.derived.has(part))) return this.markOf(part);
      const pair = parts[i + 1] ? `${part} ${parts[i + 1]}` : "";
      if (pair && (this.denied1.has(sha(pair)) || DENIED_N.has(sha(pair)))) return this.markOf(part);
    }
    return null;
  }

  private stems: string[] | null = null;
  /**
   * Whether a word is ordinary: in the vocabulary, or (six letters or more) another form of a word that is, by its
   * stem ("Entenda" of "entender", "Calcule" of "calcular"), as an imperative opening a sentence often is.
   */
  private ordinary(n: string): boolean {
    if (this.dictionary.has(n)) return true;
    if (n.length < 6) return false;
    this.stems ??= [...this.dictionary].sort();
    const stem = n.slice(0, Math.max(5, n.length - 2));
    let lo = 0;
    let hi = this.stems.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((this.stems[mid] as string) < stem) lo = mid + 1;
      else hi = mid;
    }
    // The stem itself is a word too ("calcul…" never is, "pens…" may be): the next one must be longer.
    const next = this.stems[lo] === stem ? this.stems[lo + 1] : this.stems[lo];
    return Boolean(next?.startsWith(stem));
  }

  /** One line's names replaced (single words, and phrases of two to four words the repository denies). */
  redactNames(line: string): string {
    const words = [...line.matchAll(/[\p{L}\p{N}]+/gu)];
    if (!words.length) return line;
    const spans: { start: number; end: number; to: string; kind: string }[] = [];
    for (let i = 0; i < words.length; i++) {
      const first = words[i] as RegExpMatchArray;
      const h1 = this.hash(normalize(first[0]));
      // The material guard's list holds two-word names too, by the hash of the pair (`leaksIn`).
      const second = words[i + 1];
      if (second && this.denied1.has(sha(`${normalize(first[0])} ${normalize(second[0])}`))) {
        spans.push({
          start: first.index ?? 0,
          end: (second.index ?? 0) + second[0].length,
          to: this.markOf(first[0]),
          kind: "phrase",
        });
        i++;
        continue;
      }
      if (FIRST_WORD_HASHES.has(h1)) {
        for (const span of [4, 3, 2]) {
          if (i + span > words.length) continue;
          const phrase = words
            .slice(i, i + span)
            .map((w) => normalize(w[0]))
            .join(" ");
          if (DENIED_N.has(sha(phrase))) {
            const last = words[i + span - 1] as RegExpMatchArray;
            spans.push({
              start: first.index ?? 0,
              end: (last.index ?? 0) + last[0].length,
              to: this.markOf(first[0]),
              kind: "phrase",
            });
            i += span - 1;
            break;
          }
        }
        if (spans.at(-1)?.start === first.index) continue;
      }
      const to = this.nameOf(first[0]);
      if (to) {
        const kind =
          to === PLACEHOLDER
            ? this.denied1.has(h1)
              ? "denied"
              : this.derived.has(normalize(first[0]))
                ? "derived"
                : "capitalized"
            : "tool";
        spans.push({
          start: first.index ?? 0,
          end: (first.index ?? 0) + first[0].length,
          to: to === PLACEHOLDER ? this.markOf(first[0]) : to,
          kind,
        });
        continue;
      }
      const joined = this.joinedNameOf(first[0]);
      if (joined)
        spans.push({ start: first.index ?? 0, end: (first.index ?? 0) + first[0].length, to: joined, kind: "joined" });
    }
    if (!spans.length) return line;
    let out = "";
    let at = 0;
    for (const s of spans) {
      out += line.slice(at, s.start) + s.to;
      at = s.end;
      this.count(s.kind);
    }
    return out + line.slice(at);
  }

  /** Addresses, contacts, paths, keys and ids in one line, replaced by what they were. */
  redactTokens(line: string): string {
    const swap = (re: RegExp, to: string | ((m: string) => string), kind: string) => {
      line = line.replace(re, (m) => {
        const out = typeof to === "string" ? to : to(m);
        if (out !== m) this.count(kind);
        return out;
      });
    };
    swap(
      /\[([^\]]+)\]\(((?:https?:\/\/|www\.)[^)\s]+)\)/gi,
      (m) => {
        const url = /\(([^)]+)\)$/.exec(m)?.[1] ?? "";
        return hostOf(url) && ALLOWED_HOSTS.has(hostOf(url)) ? m : (/^\[([^\]]+)\]/.exec(m)?.[1] ?? "");
      },
      "link",
    );
    swap(LINK, (m) => (ALLOWED_HOSTS.has(hostOf(m)) ? m : "(link)"), "link");
    swap(EMAIL, "(e-mail)", "email");
    swap(SECRETISH, "<chave>", "secret");
    swap(UUID, "<id>", "id");
    swap(LONG_ID, "<id>", "id");
    swap(PRIVATE_PATH, "<pasta>", "path");
    swap(PRIVATE_HOST, "<host>", "host");
    swap(IPV4, (m) => (/^(?:0|127|255)\./.test(m) || /^\d\.\d\.\d\.\d$/.test(m) ? m : "<host>"), "host");
    swap(BARE_DOMAIN, (m) => (ALLOWED_HOSTS.has(m.toLowerCase()) ? m : "<domínio>"), "domain");
    swap(PHONE, "(telefone)", "phone");
    for (const [re, to] of this.skillNames) line = line.replace(re, to);
    return line;
  }

  /** A whole text cleaned: `markdown` also loses the paragraphs that tell why and where from. */
  clean(text: string, markdown: boolean): string {
    const out: string[] = [];
    let dropping = false;
    for (const raw of text.split("\n")) {
      if (markdown) {
        if (ATTRIBUTION.test(raw)) {
          dropping = true;
          this.stats.attributionLines++;
          continue;
        }
        if (dropping) {
          if (!BLOCK_START.test(raw)) {
            this.stats.attributionLines++;
            continue;
          }
          dropping = false;
        }
      }
      const had = /[\p{L}\p{N}]/u.test(raw);
      let line = scopedNames(
        this.redactNames(this.redactTokens(raw.replace(CLIENT_PATH, "a memória do workspace sobre o cliente"))),
      );
      line = withoutNamesInParentheses(line.replace(/\[nome\](?:[\s,&/e]+\[nome\])+/g, PLACEHOLDER));
      const placeholders = line.split(PLACEHOLDER).length - 1;
      const rest = line.replaceAll(PLACEHOLDER, "").replace(/[^\p{L}\p{N}]+/gu, "");
      // A line that was mostly names says nothing of the craft.
      if (had && (rest.length === 0 || (placeholders >= 3 && rest.length < 60 * placeholders))) continue;
      out.push(line);
    }
    return out.join("\n").replace(/\n{3,}/g, "\n\n");
  }
}

/** A path into the archive's client notes: in DougBot what is known of a client is the workspace's memory. */
const CLIENT_PATH = /`[^`\n]*(?:clientes|notas-de-cliente|memorias|historico-de-feedback)[^`\n]*`/gi;

const MARK = String.raw`(?:\[nome\]|\[receita:[a-z0-9-]+\])`;
/** Names in a row ("[receita:x] [nome]", "[nome] e [nome]") are one. */
const MARK_RUN = new RegExp(`${MARK}(?:[\\s,&/]+(?:e\\s+)?${MARK})+`, "g");
/** The words that make a name a style: "padrão [nome]", "no estilo da [nome]", "caso [nome]". */
const STYLE_LEAD = String.raw`(?<![\p{L}])(padrão|padrões|estilo|look|caso|formato|jeito|receita)\s+(?:(?:d[oa]s?|de)\s+)?`;
const STYLE_OF_RECIPE = new RegExp(`${STYLE_LEAD}\\[receita:([a-z0-9-]+)\\]`, "giu");
const STYLE_OF_NAME = new RegExp(`${STYLE_LEAD}\\[nome\\]`, "giu");

/**
 * A name that points at a style keeps the style's scope: "padrão [receita:x]" reads "padrão da receita `x`", and a
 * style whose recipe isn't known "padrão de uma receita específica", so the rule never reads as one for every video.
 * Any other mark becomes the placeholder.
 */
export function scopedNames(line: string): string {
  if (!line.includes("[receita:") && !line.includes(PLACEHOLDER)) return line;
  return line
    .replace(MARK_RUN, (run) => /\[receita:[a-z0-9-]+\]/.exec(run)?.[0] ?? PLACEHOLDER)
    .replace(STYLE_OF_RECIPE, (_, lead: string, alias: string) =>
      /^receita$/i.test(lead) ? `${lead} \`${alias}\`` : `${lead} da receita \`${alias}\``,
    )
    .replace(STYLE_OF_NAME, (_, lead: string) =>
      /^receita$/i.test(lead) ? `${lead} específica` : `${lead} de uma receita específica`,
    )
    .replace(/\[receita:[a-z0-9-]+\]/g, PLACEHOLDER);
}

/**
 * A name inside parentheses: a style keeps its scope ("(≥ 1,40x no padrão [nome])" → "(≥ 1,40x no padrão de uma receita
 * específica)"), any other goes with the words that lead to it ("(do [nome])" → "").
 */
export function withoutNamesInParentheses(line: string): string {
  if (!line.includes(PLACEHOLDER) && !line.includes("[receita:")) return line;
  line = scopedNames(line);
  if (!line.includes(PLACEHOLDER)) return line;
  return line
    .replace(/\(([^()]*\[nome\][^()]*)\)/g, (_, inner: string) => {
      const kept = inner
        .replace(
          /(?:(?:^|\s)(?:no|na|nos|nas|do|da|dos|das|de|pelo|pela|para|com|o|a|os|as|e|ou|em))*(?:\s*(?:cliente|projeto))?\s*\[nome\]/giu,
          "",
        )
        .replace(/\s*,\s*(?=,|$)/g, "")
        .replace(/^[\s,;:]+|[\s,;:]+$/g, "")
        .replace(/\s{2,}/g, " ");
      return /[\p{L}\p{N}]/u.test(kept) ? `(${kept})` : "";
    })
    .replace(/\s+([,.;:])/g, "$1")
    .replace(/[ \t]+$/, "");
}

const hostOf = (link: string) => {
  try {
    return new URL(link.startsWith("www.") ? `https://${link}` : link).hostname.toLowerCase();
  } catch {
    return "";
  }
};

/**
 * The words the product and the archive's craft write in lower case (so a capitalized one of them is not a name): the
 * apps' own strings and the prose of what is read, code spans and paths left out.
 */
export function vocabulary(prose: Iterable<string>): Set<string> {
  const words = new Set<string>();
  const add = (text: string) => {
    for (const w of text.split(/[^\p{L}\p{N}]+/u))
      if (w && w === w.toLowerCase() && /\p{L}/u.test(w)) words.add(normalize(w));
  };
  const proseOf = (text: string) =>
    text
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/`[^`]*`/g, " ")
      .replace(/\S*[/\\@]\S*/g, " ");
  for (const file of ["packages/i18n/src/pt-BR.ts", "packages/i18n/src/en.ts"]) {
    const path = join(REPO, file);
    if (existsSync(path)) add(readFileSync(path, "utf8"));
  }
  // The repository's own documents, held to the same names rule (`repo-client-leak.test.ts`): ordinary words only.
  const docs = join(REPO, "docs");
  if (existsSync(docs))
    for (const file of new Bun.Glob("**/*.md").scanSync({ cwd: docs }))
      add(proseOf(readFileSync(join(docs, file), "utf8")));
  for (const text of prose) add(proseOf(text));
  return words;
}

/**
 * Names the archive's own layout gives away: the files and folders of its clients' notes and examples. Only the words
 * no prose writes in lower case are kept, so a client named after an ordinary word doesn't erase that word.
 */
export function derivedNames(tree: Tree, dictionary: ReadonlySet<string>): Set<string> {
  const names = new Set<string>();
  const CLIENT_DIR = /(?:^|\/)(?:clientes|notas-de-cliente|memorias|exemplos?|examples?)\/([^/]+)/i;
  for (const path of tree.keys()) {
    const m = CLIENT_DIR.exec(path);
    if (!m?.[1]) continue;
    for (const w of normalize(m[1].replace(/\.[a-z0-9]+$/i, "")).split(/[^a-z0-9]+/))
      if (w.length >= 3 && !/^\d+$/.test(w) && !dictionary.has(w) && !PUBLIC_NAMES.has(w)) names.add(w);
  }
  return names;
}

/**
 * Which recipe each name belongs to, by the hash of its lower-case form: the one whose own files hold at least 70% of
 * the places it appears, at least twice. A name spread over several recipes belongs to none (it reads "uma receita
 * específica").
 */
export function recipeNames(tree: Tree, used: readonly FoundSkill[], probe: Cleaner): Map<string, string> {
  const counts = new Map<string, Map<string, number>>();
  for (const s of used) {
    const alias = s.plan?.alias;
    if (!alias || s.plan?.manual) continue;
    for (const [path, text] of tree) {
      if (!path.startsWith(`${s.dir}/`)) continue;
      for (const word of text.match(/[\p{L}\p{N}]+/gu) ?? []) {
        if (!probe.isName(word)) continue;
        const h = sha(normalize(word));
        const per = counts.get(h) ?? new Map<string, number>();
        per.set(alias, (per.get(alias) ?? 0) + 1);
        counts.set(h, per);
      }
    }
  }
  const out = new Map<string, string>();
  for (const [h, per] of counts) {
    const total = [...per.values()].reduce((a, b) => a + b, 0);
    const [alias, n] = [...per].sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
    if (alias && n >= 2 && n / total >= 0.7) out.set(h, alias);
  }
  return out;
}

/**
 * People the archive's recipes and LUT library name that the repository's lists don't (its clients and the people in
 * their videos), by the SHA-256 of the lower-case word or pair: the cleaner and the gate refuse them like any listed
 * name, scripts included.
 */
const CRAFT_NAMES: readonly string[] = [
  "ed9a57b414b0e8155c03951f0f5f20e306631f708355e532f2bd5e07dee83172",
  "3a5a2512949399115565867a73a413ec6ba215c8f2df385f78b33238a6639b7c",
  "85dde1118ae95025c5c6549e5003dd2c9d1364aa3f437e85f8b56de6c32a5146",
  "c7faed1da05267e2197aefcc4e9336f1db4887e134f5d03b97b0cd396271e025",
  "7c2e4a04c3b114529832ddb87471c9c23f02709a32dc1e49dc7294f7b07799a9",
  "b5aa38de14f978d2c967e713ee8b6a168e7be8362d94a8df604fb49df300ea61",
  "52b0bc056a45f5c086705b0910f5bf9ad3bd5ca89d643bf041d323770fc538b9",
  "f83c8c9fe45c12d4b377ce968394f2fc8782325bfaa836d695e8108daf7bec53",
  "1b2cecd2d2360edc31be9b1810ce50bc5de9ac6bfcceabc5c09a6c0138f2c59d",
  "461f09556c26f2100aaac02b36fb3b73303bd9f884a937f7c983e1e5c1148a48",
  "d2653ff7cbb2d8ff129ac27ef5781ce68b2558c41a74af1f2ddca635cbeef07d",
  "c80194cefba53b4a38d06e32f555e1c745038550992744a876ffbe495f4f93e1",
  "92c778ed016379a4bb64f46d261dee6575c054785204d7f8c8cef9b77c414aa6",
  "28f16909d3f7fa2ffd0bb2ac2c841841958e9d08a804ba67282cf6b72366e855",
  "742f4174de302be79f7f58130f04fad67d02312c4f5f2708f38567e236cda861",
  "1f0a61732e93d03535c5010c7e9c81fc06485e87c37b67f62a8e25d32edda598",
  "37aef556ef69240f9640154c0684ab29a8b464459c4e1271eeae8f2f68f3497a",
  "dc8d1f127011cef8428352a576586df107260cfc6f78aaba53acdfc08e09873b",
  "94027ff4599ea727647ea6a1d1f2296c0f687e5dc25b7ccec7fbef66b8b8bd6f",
  "0d76fc51c82c16b9df9a1a59d1822464669f2f31547c0caac13fae0df712c382",
  "16dca2066cfce6f775cdbd7d666fc939d483ac39560020e920fff9d129d9a6c2",
  "75a660fad9a03aa2c682ffa97512281833b3a5866100df17a04aaf392d4c991b",
  "1508b697895abf03d55c3841f59236ab92c9ba6ba89795c8337fcf392fdee8b4",
  "4a2326c64ab2287ead87a51d07628f24c245cbf1147a2065707456d732594cba",
  "24d4b96f58da6d4a8512313bbd02a28ebf0ca95dec6e4c86ef78ce7f01e788ac",
  "31611159e7e6ff7843ea4627745e89225fc866621cfcfdbd40871af4413747cc",
  "23635671b14ff3f69e01d9f32f74ae309de09a953f6b49385b3a81b3239237db",
  "1f5f0f5b433dd405691bfa977b051b6d82dd7c876cba335099202e7c97a036af",
  "0325efebee212ed2fd26ef7744f7a6a19b8012b774b9f96c6f0474c9c899e0f6",
];
const CRAFT_NAME_SET: ReadonlySet<string> = new Set(CRAFT_NAMES);
const ALL_DENIED_1: ReadonlySet<string> = new Set([...DENIED_1, ...CRAFT_NAME_SET]);

/** The material guard's own hashes (`test/doug-team-leak.test.ts`), read from it so both refuse the same names. */
export function guardHashes(): Set<string> {
  const path = join(ENGINE, "test/doug-team-leak.test.ts");
  if (!existsSync(path)) return new Set();
  const block = /const DENIED = new Set\(\[([\s\S]*?)\]\)/.exec(readFileSync(path, "utf8"))?.[1] ?? "";
  return new Set(block.match(/[0-9a-f]{64}/g) ?? []);
}

// ---------------------------------------------------------------------------------------------------------------
// The gate.

const NON_ASCII_RE = /[\u0080-\u{10ffff}]/u;

const LEGACY_APP_HOST = ["my", "doug"].join("");
const LEGACY_APP_HOST_RE = new RegExp(`\\b${LEGACY_APP_HOST}\\\\?\\.app\\b(?![-\\w]|\\.[\\w-])`, "gi");

function asciiWords(text: string): string[] {
  const safe = text.toLowerCase().includes(LEGACY_APP_HOST) ? text.replace(LEGACY_APP_HOST_RE, "dougbot.app") : text;
  const ascii = NON_ASCII_RE.test(safe) ? safe.normalize("NFD").replace(/[\u0300-\u036f]/g, "") : safe;
  return ascii
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** The denied names a text holds, by hash: single words, the repository's phrases and two words in a row. */
function nameLeaksOf(text: string, extra: ReadonlySet<string>): string[] {
  const merged = extra.size ? new Set([...CRAFT_NAME_SET, ...extra]) : CRAFT_NAME_SET;
  const safeText = text.replace(/\bdon['’]t\b/gi, "dont");
  const found = namesIn("", safeText, shaCache, merged).map((l) => `name ${l}`);
  // A name written into another word reads as one once the word is split.
  const split = splitJoined(safeText);
  if (split !== safeText)
    for (const l of namesIn("", split, shaCache, merged)) if (!found.includes(`name ${l}`)) found.push(`name ${l}`);
  // Two words in a row against the single-word and craft-name lists, as the material guard reads them.
  const words = asciiWords(split);
  for (let i = 0; i + 1 < words.length; i++) {
    const h = sha(`${words[i]} ${words[i + 1]}`);
    if (DENIED_1.has(h) || merged.has(h)) found.push(`name 2-gram:${h}`);
  }
  return found;
}

/** What a text still holds that the texts may not, each as `kind` (a name by its hash, never the word). */
export function leaksOf(text: string, extra: ReadonlySet<string> = new Set()): string[] {
  const found = nameLeaksOf(text, extra);
  for (const m of text.match(EMAIL) ?? []) found.push(`email ${m.length}`);
  for (const m of text.match(PHONE) ?? []) found.push(`phone ${m.length}`);
  for (const m of text.match(LINK) ?? []) if (!ALLOWED_HOSTS.has(hostOf(m))) found.push("link");
  for (const m of text.match(PRIVATE_PATH) ?? []) if (m.length > 2) found.push("path");
  return found;
}

function hasWordLeak(words: readonly string[], denied1: ReadonlySet<string>, check2GramDenied1: boolean): boolean {
  for (let i = 0; i < words.length; i++) {
    const w1 = words[i] as string;
    const h1 = sha(w1);
    if (denied1.has(h1)) return true;
    if (check2GramDenied1 && i + 1 < words.length) {
      const h2 = sha(`${w1} ${words[i + 1]}`);
      if (denied1.has(h2)) return true;
    }
    if (FIRST_WORD_HASHES.has(h1)) {
      if (i + 1 < words.length && DENIED_N.has(sha(`${w1} ${words[i + 1]}`))) return true;
      if (i + 2 < words.length && DENIED_N.has(sha(`${w1} ${words[i + 1]} ${words[i + 2]}`))) return true;
      if (i + 3 < words.length && DENIED_N.has(sha(`${w1} ${words[i + 1]} ${words[i + 2]} ${words[i + 3]}`)))
        return true;
    }
  }
  return false;
}

function hasBoundaryLeak(
  prev: readonly string[],
  next: readonly string[],
  denied1: ReadonlySet<string>,
  check2GramDenied1: boolean,
): boolean {
  if (!prev.length || !next.length) return false;
  const splitAt = Math.min(3, prev.length);
  const boundary = [...prev.slice(-splitAt), ...next.slice(0, 3)];
  for (let s = 0; s < splitAt; s++) {
    const w = boundary[s] as string;
    const h1 = sha(w);
    if (check2GramDenied1 && s === splitAt - 1 && denied1.has(sha(`${w} ${boundary[splitAt]}`))) return true;
    if (FIRST_WORD_HASHES.has(h1)) {
      for (const span of [2, 3, 4]) {
        if (s + span <= splitAt || s + span > boundary.length) continue;
        if (DENIED_N.has(sha(boundary.slice(s, s + span).join(" ")))) return true;
      }
    }
  }
  return false;
}

function hasPatternLeak(line: string): boolean {
  EMAIL.lastIndex = 0;
  if (EMAIL.test(line)) return true;
  PHONE.lastIndex = 0;
  if (PHONE.test(line)) return true;
  for (const m of line.match(LINK) ?? []) if (!ALLOWED_HOSTS.has(hostOf(m))) return true;
  for (const m of line.match(PRIVATE_PATH) ?? []) if (m.length > 2) return true;
  return false;
}

/**
 * A text with every line that still leaks dropped, and how many were; a name split over two lines (a phrase broken by
 * the wrap) takes both lines.
 */
export function gateText(text: string, extra: ReadonlySet<string>): { text: string; dropped: number } {
  const denied1 = extra.size ? new Set([...ALL_DENIED_1, ...extra]) : ALL_DENIED_1;
  const lines = text.split("\n");
  const rawWordsByLine: (string[] | null)[] = new Array(lines.length);
  const splitWordsByLine: string[][] = new Array(lines.length);
  const drop = new Uint8Array(lines.length);
  let dropped = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    if (hasPatternLeak(line)) {
      drop[i] = 1;
      dropped++;
      continue;
    }
    const safeText = line.replace(/\bdon['’]t\b/gi, "dont");
    const split = splitJoined(safeText);
    const splitWords = asciiWords(split);
    splitWordsByLine[i] = splitWords;
    if (split !== safeText) {
      const rawWords = asciiWords(safeText);
      rawWordsByLine[i] = rawWords;
      if (hasWordLeak(rawWords, denied1, false) || hasWordLeak(splitWords, denied1, true)) {
        drop[i] = 1;
        dropped++;
      }
    } else {
      rawWordsByLine[i] = null;
      if (hasWordLeak(splitWords, denied1, true)) {
        drop[i] = 1;
        dropped++;
      }
    }
  }

  // Only inspect the 3-word boundary (and phone-wrap boundary) across adjacent surviving lines.
  for (let i = 0; i + 1 < lines.length; i++) {
    if (drop[i] || drop[i + 1]) continue;
    const prevSplit = splitWordsByLine[i] as string[];
    const nextSplit = splitWordsByLine[i + 1] as string[];
    let hit = hasBoundaryLeak(prevSplit, nextSplit, denied1, true);
    if (!hit && (rawWordsByLine[i] !== null || rawWordsByLine[i + 1] !== null)) {
      const prevRaw = rawWordsByLine[i] ?? prevSplit;
      const nextRaw = rawWordsByLine[i + 1] ?? nextSplit;
      hit = hasBoundaryLeak(prevRaw, nextRaw, denied1, false);
    }
    if (!hit) {
      const a = lines[i] as string;
      const b = lines[i + 1] as string;
      PHONE.lastIndex = 0;
      if (PHONE.test(`${a.slice(-32)}\n${b.slice(0, 32)}`)) hit = true;
    }
    if (hit) {
      drop[i] = 1;
      drop[i + 1] = 1;
      dropped += 2;
    }
  }

  if (dropped === 0) return { text, dropped: 0 };
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) if (!drop[i]) kept.push(lines[i] as string);
  return { text: kept.join("\n"), dropped };
}

// ---------------------------------------------------------------------------------------------------------------
// Scripts: kept as written, checked instead of cleaned.

/** The hosts a house script may call or point at: public services and the machine itself. */
const SCRIPT_HOSTS: ReadonlySet<string> = new Set([
  "github.com",
  "raw.githubusercontent.com",
  "api.pexels.com",
  "www.pexels.com",
  "pexels.com",
  "api.elevenlabs.io",
  "api.openai.com",
  "www.epidemicsound.com",
  "audiocdn.epidemicsound.com",
  "download.blender.org",
  "dl.fbaipublicfiles.com",
  "localhost",
  "127.0.0.1",
  "x",
  "exemplo.com",
  "example.com",
]);
/** A home folder on someone's machine, or a copy of a skill installed there: never in a house script. */
const SCRIPT_PRIVATE_PATH =
  /(?:(?:\/home\/[\w.-]+|\/Users\/[\w.-]+|\/root|\/[a-z]\/Users\/[\w.-]+|~[\\/]\.claude[\\/]skills)(?=[\\/])|\b[A-Za-z]:[\\/]+(?:Users|Work)(?:[\\/]+[^\\/\s"'`)\],;]+)*)/gi;
/** What the prose cleaner leaves where a word was: never in a script (an index like `cache[nome]` is code). */
const CLEANER_MARKS =
  /<domínio>|<chave>|<host>|\((?:link|e-mail|telefone)\)|(?<![\w\])}])\[nome\](?!\s*\+)|\[receita:[a-z0-9-]+\]/;

/** The host of a link as written, even one a template builds (`http://127.0.0.1:${port}/`). */
const linkHost = (link: string) => /^(?:https?:\/\/)?([^/:?#\s]+)/i.exec(link)?.[1]?.toLowerCase() ?? "";

/**
 * What a script holds that no house text may, each as `kind` (a name by its hash, never the word): names, e-mails,
 * phones, a home folder or an installed skill's path, and a link to anything but a public service or the machine.
 */
export function scriptLeaksOf(text: string, extra: ReadonlySet<string> = new Set()): string[] {
  const found = nameLeaksOf(text, extra);
  for (const m of text.match(EMAIL) ?? []) found.push(`email ${m.length}`);
  for (const m of text.match(PHONE) ?? []) found.push(`phone ${m.length}`);
  for (const m of text.match(LINK) ?? []) if (!SCRIPT_HOSTS.has(linkHost(m))) found.push("link");
  for (const _ of text.match(SCRIPT_PRIVATE_PATH) ?? []) found.push("path");
  return found;
}

/** One script of a house skill: where it goes and its text, as written. */
export interface SkillScript {
  slug: string;
  path: string;
  text: string;
}

/** The scripts the archive gives the SONY's skills (each recipe's own, then the library's), as written. */
export function archiveScripts(tree: Tree, skills: readonly FoundSkill[] = archiveSkills(tree)): SkillScript[] {
  const out: SkillScript[] = [];
  for (const s of skills) {
    if (s.plan?.manual || !s.plan?.alias || !s.plan.to) continue;
    let budget = CODE_BUDGET;
    const own = [...tree].filter(([p]) => p.startsWith(`${s.dir}/`)).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    for (const [path, text] of own) {
      const rel = path.slice(s.dir.length + 1);
      if (SKIPPED_DIRS.test(rel) || !CODE_FILE.test(rel)) continue;
      if (text.length > CODE_MAX || text.length > budget) continue;
      budget -= text.length;
      for (const slug of s.plan.to) out.push({ slug, path: scriptPath(`receitas/${s.plan.alias}/${rel}`), text });
    }
  }
  for (const [path, targets] of Object.entries(LIBRARY_FILES)) {
    const text = tree.get(path);
    if (!text || !CODE_FILE.test(path)) continue;
    for (const target of targets) {
      const [slug, to] = target.split(":") as [string, string];
      out.push({ slug, path: scriptPath(to), text });
    }
  }
  return out;
}

/** The house's own copy of the SONY's scripts: the code files under `skills/<slug>/` of a texts folder. */
export function houseScripts(dir: string, skills: readonly string[] = SONY_SKILLS): SkillScript[] {
  const out: SkillScript[] = [];
  for (const slug of skills) {
    const root = join(dir, "skills", slug);
    if (!existsSync(root)) continue;
    for (const rel of [...new Bun.Glob("**/*").scanSync({ cwd: root, onlyFiles: true })].sort()) {
      const path = rel.split(/[\\/]/).join("/");
      if (!CODE_FILE.test(path) || /(^|\/)(__pycache__|node_modules)\//.test(path)) continue;
      out.push({ slug, path, text: readFileSync(join(root, rel), "utf8").replace(/\r\n?/g, "\n") });
    }
  }
  return out;
}

const firstLineOf = (s: string) =>
  s
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .at(-1) ?? "";

/** The Python scripts that don't compile (syntax warnings count), each `where: why (line)`, by one run of py_compile. */
function pythonProblems(files: readonly [string, string][], python: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), "sony-py-"));
  try {
    const paths = files.map(([where, text], i) => {
      const path = join(dir, String(i), basename(where));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
      return path;
    });
    const problems: string[] = [];
    // py_compile stops at the first file that fails: the run goes on from the one after it.
    for (let from = 0; from < paths.length; ) {
      let run: ReturnType<typeof Bun.spawnSync>;
      try {
        run = Bun.spawnSync([python, "-W", "error::SyntaxWarning", "-m", "py_compile", ...paths.slice(from)], {
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, PYTHONPYCACHEPREFIX: join(dir, ".pyc") },
        });
      } catch {
        return [`python: ${python} not found (the scripts' check needs it)`];
      }
      if (run.exitCode === 0) break;
      const err = new TextDecoder().decode(run.stderr);
      const failed = paths.findIndex((p, i) => i >= from && err.includes(p));
      if (failed < 0) {
        problems.push(`python: ${firstLineOf(err) || `exit ${run.exitCode}`}`);
        break;
      }
      const line = /line (\d+)/.exec(err)?.[1];
      problems.push(`${files[failed]?.[0]}: ${firstLineOf(err)}${line ? ` (line ${line})` : ""}`);
      from = failed + 1;
    }
    return problems;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Each script that doesn't parse, as `where: why`: Python (py_compile), shell (`bash -n`) and JavaScript. */
export function scriptSyntaxProblems(files: readonly [string, string][], python: string | false = "python3"): string[] {
  const problems: string[] = [];
  const py = files.filter(([p]) => /\.py$/i.test(p));
  if (py.length && python !== false) problems.push(...pythonProblems(py, python));
  for (const [where, text] of files) {
    if (/\.sh$/i.test(where)) {
      const run = Bun.spawnSync(["bash", "-n"], { stdin: new TextEncoder().encode(text), stderr: "pipe" });
      if (run.exitCode !== 0) problems.push(`${where}: ${firstLineOf(new TextDecoder().decode(run.stderr))}`);
      continue;
    }
    const loader = /\.jsx$/i.test(where)
      ? "jsx"
      : /\.ts$/i.test(where)
        ? "ts"
        : /\.[mc]?js$/i.test(where)
          ? "js"
          : null;
    if (!loader) continue;
    try {
      new Bun.Transpiler({ loader }).transformSync(text);
    } catch (error) {
      problems.push(`${where}: ${firstLineOf(String(error))}`);
    }
  }
  return problems;
}

/** A script a text tells to run, `[<skill>:]<folder>/…/<file>`, its folder one a skill keeps scripts in. */
const SCRIPT_REF =
  /(?<![\w./:$}-])(?:([a-z0-9]+(?:-[a-z0-9]+)+):)?((?:scripts|receitas|motor|templates|engine|tools)\/(?:[\w.-]+\/)*[\w.-]+\.(?:py|sh|mjs|cjs|js|jsx|ts))(?![\w/])/g;

/**
 * Each script the SONY's texts name that isn't there, as `where: path`: a skill's text looks in its own files (or the
 * skill it names, `<skill>:scripts/…`), the agent's in the skill it names, else in any of its skills.
 */
export function missingScripts(craft: Partial<Craft>, skills: readonly string[] = SONY_SKILLS): string[] {
  const files = craft.skillFiles ?? {};
  const has = (slug: string, path: string) => path in (files[slug] ?? {});
  const out = new Set<string>();
  const check = (where: string, text: string, own: string | null) => {
    for (const m of text.matchAll(SCRIPT_REF)) {
      const named = m[1];
      const path = m[2] as string;
      if (named && !skills.includes(named)) continue;
      const found = named ? has(named, path) : own ? has(own, path) : skills.some((s) => has(s, path));
      if (!found) out.add(`${where}: ${named ? `${named}:` : ""}${path}`);
    }
  };
  if (craft.agents?.sony) check("agents/sony", craft.agents.sony, null);
  for (const slug of skills) {
    const body = craft.skills?.[slug];
    if (body) check(`skills/${slug}`, body, slug);
  }
  return [...out];
}

/**
 * Whether a bundle's scripts would run as written: every script parses and holds none of the cleaner's marks, and
 * (with `references`) every script the SONY's texts tell to run is there. Each problem as `where: what`.
 */
export function craftIntegrity(
  craft: Partial<Craft>,
  options: { python?: string | false; references?: boolean } = {},
): string[] {
  const scripts: [string, string][] = [];
  for (const [slug, f] of Object.entries(craft.skillFiles ?? {}))
    for (const [p, t] of Object.entries(f)) if (CODE_FILE.test(p)) scripts.push([`skillFiles/${slug}/${p}`, t]);
  const out: string[] = [];
  for (const [where, text] of scripts) if (CLEANER_MARKS.test(text)) out.push(`${where}: a mark the cleaner leaves`);
  out.push(...scriptSyntaxProblems(scripts, options.python ?? "python3"));
  if (options.references !== false) out.push(...missingScripts(craft));
  return out;
}

/** The recipe a text belongs to, by its path in the skill: `receitas/<alias>.md` (or a part of it) or under its folder. */
export function recipeOfText(path: string): string | null {
  const m = /^receitas\/([^/]+?)(?:\.parte-\d+)?\.md$|^receitas\/([^/]+)\/.+\.md$/.exec(path);
  return m?.[1] ?? m?.[2] ?? null;
}

/**
 * A recipe's texts name its scripts from its own folder, which in the skill is `receitas/<alias>/`: a script named
 * bare (`scripts/x.py`) or under the skill's folder variable (`${CLAUDE_SKILL_DIR}/scripts/x.py`) gets that path.
 */
export function rebaseScripts(text: string, alias: string, files: Readonly<Record<string, string>>): string {
  const paths = Object.keys(files);
  const held = (path: string) => path in files || paths.some((p) => p.startsWith(`${path}/`));
  const inside = (path: string) => !held(path) && held(`receitas/${alias}/${path}`);
  return text
    .replace(/\$\{CLAUDE_SKILL_DIR\}\/((?:[\w.-]+\/)*[\w.-]+)/g, (whole, path: string) =>
      inside(path) ? `\${CLAUDE_SKILL_DIR}/receitas/${alias}/${path}` : whole,
    )
    .replace(SCRIPT_REF, (whole, named: string | undefined, path: string) =>
      !named && inside(path) ? whole.replace(path, `receitas/${alias}/${path}`) : whole,
    );
}

// ---------------------------------------------------------------------------------------------------------------
// Composing.

export interface Craft {
  agents: Record<string, string>;
  skills: Record<string, string>;
  skillFiles: Record<string, Record<string, string>>;
}

export interface BuildReport {
  archiveFiles: number;
  archiveSkills: { used: number; client: number; thirdParty: number; unknown: number };
  files: Record<string, number>;
  bodyChars: Record<string, number>;
  agentChars: number;
  cleaning: CleanStats;
  gateDropped: number;
  /** The scripts written, as written: from the archive, the house's copies that replaced one, the ones it added. */
  scripts: { archive: number; house: number; added: number };
  /** What `--sfx-out` packed: recordings kept, identical copies left out, and the pack's file name. */
  sfxPack?: { files: number; duplicates: number; wrote: string };
}

/** A roster file's frontmatter, read from the repository (the public half of each text). */
function rosterMeta(kind: "agents" | "skills", name: string): Record<string, unknown> {
  const path = kind === "agents" ? join(ROSTER, "agents", `${name}.md`) : join(ROSTER, "skills", name, "SKILL.md");
  return existsSync(path) ? splitFrontmatter(readFileSync(path, "utf8")).meta : {};
}
const describe = (slug: string) => String(rosterMeta("skills", slug).description ?? "").trim();

/** Headings one level down, so a source's `#` sits under the skill's own. */
const demote = (md: string) => md.replace(/^(#{1,5}) /gm, "#$1 ");

/** The first part of a text up to `max` characters, cut at a heading, else at a blank line. */
function upTo(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const at = Math.max(cut.lastIndexOf("\n#"), cut.lastIndexOf("\n\n"));
  return cut.slice(0, at > max / 2 ? at : max).trimEnd();
}

/** A long text as parts that fit DougBot's reference limit, each cut at a heading or a blank line. */
function parts(path: string, text: string): [string, string][] {
  if (text.length <= FILE_PART_MAX) return [[path, text]];
  const out: [string, string][] = [];
  let rest = text;
  let n = 1;
  const dot = path.lastIndexOf(".");
  while (rest.length) {
    const piece = upTo(rest, FILE_PART_MAX);
    out.push([`${path.slice(0, dot)}.parte-${n}${path.slice(dot)}`, piece]);
    rest = rest.slice(piece.length).replace(/^\n+/, "");
    n++;
  }
  return out;
}

/** A path inside a skill, each segment cleaned and checked: no names, no climbing out. */
function safePath(cleaner: Cleaner, path: string): string | null {
  const segments = scriptPath(path)
    .split("/")
    .map((s) =>
      cleaner
        .redactNames(s)
        .replace(/\[(?:nome|receita:[a-z0-9-]+)\]/g, "x")
        .replace(/[^\w.-]+/g, "-"),
    );
  if (segments.some((s) => !s || s === "." || s === "..")) return null;
  const out = segments.join("/");
  return out.length <= 200 ? out : null;
}

/** The first heading of a Markdown text (or a script's first comment), cleaned, as one line. */
function titleOf(text: string): string {
  const h = /^#{1,3} (.+)$/m.exec(text)?.[1] ?? /^(?:#|\/\/|""")\s*(.{8,})$/m.exec(text)?.[1] ?? "";
  return h.replace(/[`*_]/g, "").trim().slice(0, 140);
}

/** One rule of the manual's rule files (`**R01. …**` and what follows until the next), cleaned. */
interface Rule {
  id: string;
  title: string;
  body: string;
}
/** Each rule with its whole text, up to the next rule, heading or rule line (its paragraphs kept). */
export function rulesOf(md: string): Rule[] {
  const rules: Rule[] = [];
  const re = /^\*\*(R\d{2,3})\.\s+([\s\S]+?)\*\*\s*$/gm;
  const starts = [...md.matchAll(re)];
  starts.forEach((m, i) => {
    const end = starts[i + 1]?.index ?? md.length;
    const rest = md.slice((m.index ?? 0) + m[0].length, end);
    const stop = rest.search(/\n(?:#{1,6} |-{3,}[ \t]*(?:\n|$))/);
    const body = (stop >= 0 ? rest.slice(0, stop) : rest).trim();
    rules.push({ id: m[1] as string, title: (m[2] as string).trim(), body });
  });
  return rules;
}

/** Words a period follows without ending the sentence, lower-cased. */
const ABBREVIATIONS = new Set(
  "ex p pp aprox etc vs obs sr sra dr dra min máx mín max seg fig cap pág pag nº art ref eg ie".split(" "),
);

/**
 * The sentences of a text, as one line each: a sentence ends at ".", "!" or "?" outside quotes, parentheses and code,
 * not after an abbreviation, with the next one opening with a capital, a digit or a mark.
 */
export function sentencesOf(text: string): string[] {
  const flat = text.replace(/\s+/g, " ").trim();
  const out: string[] = [];
  let start = 0;
  let depth = 0;
  let quotes = 0;
  let code = false;
  for (let i = 0; i < flat.length; i++) {
    const c = flat[i] as string;
    if (c === "`") code = !code;
    if (code) continue;
    if (c === "(" || c === "[" || c === "“") depth++;
    else if ((c === ")" || c === "]" || c === "”") && depth > 0) depth--;
    else if (c === '"') quotes++;
    if (!".!?".includes(c) || depth > 0 || quotes % 2 === 1) continue;
    let j = i + 1;
    while (j < flat.length && /["”')*_\]]/.test(flat[j] as string)) j++;
    if (j < flat.length && flat[j] !== " ") continue;
    const word = /([\p{L}º]+)$/u.exec(flat.slice(start, i))?.[1]?.toLowerCase() ?? "";
    if (c === "." && ABBREVIATIONS.has(word)) continue;
    const next = flat[j + 1];
    if (next !== undefined && !/[\p{Lu}\d"“'`*(¿¡-]/u.test(next)) continue;
    out.push(flat.slice(start, j).trim());
    start = j + 1;
    i = j;
  }
  const tail = flat.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

/** The first sentence, whole (a period inside quotes, parentheses or an abbreviation doesn't end it). */
export function firstSentence(s: string): string {
  return sentencesOf(s)[0] ?? "";
}

/** The most of a rule one line of the agent's text holds: whole sentences only, never cut inside one. */
const RULE_LINE_MAX = 700;
/** A rule as one line: its title and its text up to its first table or code block, in whole sentences. */
export function ruleLine(r: Rule): string {
  const prose = r.body.split(/\n\s*(?:\||```)/)[0] ?? "";
  let text = "";
  for (const sentence of sentencesOf(prose.replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, ""))) {
    if (text && text.length + 1 + sentence.length > RULE_LINE_MAX) break;
    text = text ? `${text} ${sentence}` : sentence;
  }
  return `- **${r.id}.** ${r.title}${text ? ` ${text}` : ""}`;
}

/** Hard-wrapped paragraphs and list items as one line each (code blocks, tables and headings untouched). */
export function reflow(md: string): string {
  const out: string[] = [];
  let fence = false;
  for (const line of md.split("\n")) {
    if (/^\s*```/.test(line)) fence = !fence;
    const prev = out.at(-1);
    const continues =
      !fence &&
      prev !== undefined &&
      prev.trim() !== "" &&
      line.trim() !== "" &&
      !/^\s*(?:#|[-*+]\s|\d+[.)]\s|\||>|```)/.test(line) &&
      !/^\s*(?:#|\||```)/.test(prev);
    if (continues) out[out.length - 1] = `${prev} ${line.trim()}`;
    else out.push(line);
  }
  return out.join("\n");
}

/**
 * A sentence that names someone the agent can't know is dropped from the agent's text, not left with `[nome]`; a name
 * that points at a style keeps the style's scope first ("Padrão [nome]: ≥ 1,40x" → "Padrão de uma receita específica:
 * ≥ 1,40x"), so its rule never reads as one for every video.
 */
export function withoutNamedSentences(md: string): string {
  return reflow(md)
    .split("\n")
    .map((raw) => {
      const line = scopedNames(raw).replace(/(\S)\s+([,.;:])(?=\s|$)/g, "$1$2");
      if (!line.includes(PLACEHOLDER)) return line;
      const lead = /^(\s*(?:[-*+]|\d+[.)])\s+)/.exec(line)?.[1] ?? "";
      // Whoever approves or decides is, for any workspace, the person in charge.
      const said = line
        .slice(lead.length)
        .replace(
          /(?<![\p{L}])(ok|aprovação|pedido|decisão|regra|gosto|preferência|escolha|autorização)\s+(?:do|da|de)\s+\[nome\]/giu,
          "$1 da pessoa responsável",
        );
      // Else the clause that names someone goes, then the sentence if nothing of it is left.
      const kept = said
        .split(/(?<=[.!?])\s+/)
        .map((sentence) =>
          sentence.includes(PLACEHOLDER)
            ? sentence
                .split(/(?<=;)\s+/)
                .filter((clause) => !clause.includes(PLACEHOLDER))
                .join(" ")
                .replace(/;$/, ".")
            : sentence,
        )
        .filter(Boolean)
        .join(" ")
        .trim();
      return kept ? `${lead}${kept}` : null;
    })
    .filter((l): l is string => l !== null)
    .join("\n");
}

/** A style's camera limits as `video-templates.ts` writes them (read from its code, never restated here). */
interface CameraPolicyLike {
  zoomByDefault: boolean;
  allowAlternatingZoom: boolean;
  maxPunchesPerMin: number;
  minPunchSpacingMs: number;
  maxScale: number;
  minInsertMs: number;
  minFaceReturnMs: number;
  deduplicateBroll: boolean;
}

/** One line per style: how its camera may move, in the numbers of its policy. */
export function cameraLines(templates: readonly { name: string; camera?: CameraPolicyLike }[]): string[] {
  const num = (n: number, digits: number) => n.toFixed(digits).replace(".", ",");
  return templates
    .filter((t) => t.camera)
    .map(({ name, camera: c }) => {
      const p = c as CameraPolicyLike;
      const punches =
        p.maxPunchesPerMin === 0
          ? "sem punch-in"
          : `até ${p.maxPunchesPerMin} mudanças de escala por minuto, ${num(p.minPunchSpacingMs / 1000, 1)} s entre elas`;
      return `- ${name}: zoom ${p.zoomByDefault ? "faz parte do estilo" : "desligado por padrão"}, ${punches}, escala até ${num(p.maxScale, 2)}×${p.allowAlternatingZoom ? "" : ", sem alternar escalas"}.`;
    });
}

/** The product's own wiring, read from its code when this checkout has it (the timeline's contract, the templates). */
async function productWiring() {
  const out: {
    templates: { id: string; name: string; camera?: CameraPolicyLike }[];
    timeline: Record<string, readonly string[]> | null;
  } = {
    templates: [],
    timeline: null,
  };
  try {
    const m = (await import(join(ENGINE, "src/video-templates.ts"))) as {
      VIDEO_TEMPLATES?: { id: string; skillSlug?: string; pt?: { name?: string }; cameraPolicy?: CameraPolicyLike }[];
    };
    out.templates = (m.VIDEO_TEMPLATES ?? []).map((t) => ({
      id: t.id,
      name: `${t.pt?.name ?? t.id}${t.skillSlug ? `, \`${t.skillSlug}\`` : ""}`,
      ...(t.cameraPolicy ? { camera: t.cameraPolicy } : {}),
    }));
  } catch {}
  try {
    const m = (await import(join(ENGINE, "src/video-timeline.ts"))) as Record<string, unknown>;
    const pick = (k: string) => (Array.isArray(m[k]) ? (m[k] as string[]) : []);
    out.timeline = {
      tracks: pick("TIMELINE_TRACK_KINDS"),
      clips: pick("TIMELINE_CLIP_KINDS"),
      effects: pick("TIMELINE_EFFECT_CATEGORIES"),
      markers: pick("TIMELINE_MARKER_KINDS"),
      easings: pick("TIMELINE_EASINGS"),
    };
  } catch {}
  return out;
}

export interface BuildOptions {
  zip?: string;
  src?: string;
  /** Words to replace besides the repository's and the archive's (one per line), from outside the repository. */
  deny?: string[];
  /** Where to write the pack of the archive's recorded effects (`.tar.gz`), outside git. */
  sfxOut?: string;
  /** A texts folder (`skills/<slug>/…`) whose scripts are the house's own copy: they win over the archive's. */
  codeFrom?: string;
  /** The Python that checks the scripts compile (`false` leaves Python unchecked, for a machine without it). */
  python?: string | false;
}

// ---------------------------------------------------------------------------------------------------------------
// The archive's recorded effects, packed for the audio bank.

/** The library's own folder, and an effects folder inside a recipe's zip. */
const SFX_LIBRARY = "3-acervo/sfx-biblioteca/";
const SFX_FOLDER = /(^|\/)(sfx[^/]*|efeitos[^/]*|sound-?effects?)\//i;
const SFX_AUDIO = /\.(wav|flac|mp3)$/i;
const SFX_FILE_MAX = 50_000_000;

/** One recorded effect of the archive: where it was (for its folder's category) and its bytes. */
export interface ArchiveSfx {
  path: string;
  bytes: Uint8Array;
}

function sfxFromZip(bytes: Uint8Array, prefix: string, nested: boolean, out: ArchiveSfx[], depth: number) {
  for (const entry of listZip(bytes)) {
    if (entry.symlink) continue;
    const path = `${prefix}${entry.path}`;
    if (/\.zip$/i.test(entry.path)) {
      if (depth < 3 && entry.size <= NESTED_ZIP_MAX)
        sfxFromZip(inflateZipEntry(bytes, entry), `${path.replace(/\.zip$/i, "")}/`, true, out, depth + 1);
      continue;
    }
    if (!SFX_AUDIO.test(entry.path) || entry.size > SFX_FILE_MAX) continue;
    if (path.includes(SFX_LIBRARY) || (nested && SFX_FOLDER.test(entry.path)))
      out.push({ path, bytes: inflateZipEntry(bytes, entry) });
  }
}

function sfxFromFolder(dir: string, prefix: string, out: ArchiveSfx[]) {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) sfxFromFolder(full, `${prefix}${name}/`, out);
    else if (/\.zip$/i.test(name))
      sfxFromZip(readFileSync(full), `${prefix}${name.replace(/\.zip$/i, "")}/`, true, out, 1);
    else if (SFX_AUDIO.test(name) && stat.size <= SFX_FILE_MAX && `${prefix}${name}`.includes(SFX_LIBRARY))
      out.push({ path: `${prefix}${name}`, bytes: readFileSync(full) });
  }
}

/** Every recorded effect of the archive: its library's, and those in an effects folder of a recipe's zip. */
export function readArchiveSfx(from: { zip?: string; src?: string }): ArchiveSfx[] {
  const out: ArchiveSfx[] = [];
  if (from.zip) sfxFromZip(readFileSync(from.zip), "", false, out, 0);
  else if (from.src) sfxFromFolder(from.src, "", out);
  return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}

interface LegacySfxEntry {
  file?: string;
  name?: string;
  category?: string;
  duration_ms?: number;
  hit_ms?: number;
  gain_db?: number;
  rel_voice_target_db?: number;
  use?: string;
}

export interface SfxPack {
  /** The audio bank's index of the pack (paths relative to its root). */
  index: AudioBankIndex;
  /** The library's index, unified: one line per kept file, with its SHA-256. */
  legacy: { format?: string; fields?: Record<string, string>; calibration?: unknown; sfx: Record<string, unknown>[] };
  /** The folder the pack's files were laid out in (the caller removes it). */
  dir: string;
  duplicates: number;
}

/**
 * The archive's effects laid out as a bank (`sfx/<category>/sfx-<sha>.<ext>`), one file per identical recording: names
 * from the archive go through the cleaner, and a name that still leaks gives way to its category and hash.
 */
export function packArchiveSfx(
  found: readonly ArchiveSfx[],
  legacyText: string | undefined,
  clean: (text: string) => string,
  extra: ReadonlySet<string>,
): SfxPack {
  const dir = mkdtempSync(join(tmpdir(), "sony-sfx-"));
  let legacy: { format?: string; fields?: Record<string, string>; calibration?: unknown; sfx?: LegacySfxEntry[] } = {};
  try {
    legacy = legacyText ? JSON.parse(legacyText) : {};
  } catch {}
  const said = new Map<string, LegacySfxEntry>();
  for (const e of legacy.sfx ?? []) {
    const key = e.file ?? e.name;
    if (key) said.set(basename(key).toLowerCase(), e);
  }
  const seen = new Set<string>();
  let duplicates = 0;
  const lines: Record<string, unknown>[] = [];
  // Of identical recordings, the one the library's index describes is kept, so its numbers come along.
  const described = (f: ArchiveSfx) => (said.has(basename(f.path).toLowerCase()) ? 0 : 1);
  for (const f of [...found].sort((a, b) => described(a) - described(b))) {
    const sha256 = createHash("sha256").update(f.bytes).digest("hex");
    if (seen.has(sha256)) {
      duplicates++;
      continue;
    }
    seen.add(sha256);
    const old = said.get(basename(f.path).toLowerCase());
    const inner = f.path.includes(SFX_LIBRARY)
      ? f.path.slice(f.path.indexOf(SFX_LIBRARY) + SFX_LIBRARY.length)
      : basename(f.path);
    const category =
      (old?.category ?? inferCategory(`sfx/${inner}`, "sfx")).toLowerCase().replace(/[^a-z0-9-]+/g, "-") || "sfx";
    const ext = extname(f.path).slice(1).toLowerCase();
    const id = `sfx-${sha256.slice(0, 12)}`;
    const file = `${id}.${ext}`;
    mkdirSync(join(dir, "sfx", category), { recursive: true });
    writeFileSync(join(dir, "sfx", category, file), f.bytes);
    const named = clean(basename(f.path, extname(f.path)).replace(/[_-]+/g, " ")).trim();
    const name =
      !named || named.includes(PLACEHOLDER) || leaksOf(named, extra).length
        ? `${category} ${sha256.slice(0, 6)}`
        : named;
    const use = old?.use ? clean(old.use).trim() : "";
    lines.push({
      file,
      name,
      category,
      ...(old?.duration_ms !== undefined ? { duration_ms: old.duration_ms } : {}),
      ...(old?.hit_ms !== undefined ? { hit_ms: old.hit_ms } : {}),
      ...(old?.gain_db !== undefined ? { gain_db: old.gain_db } : {}),
      ...(old?.rel_voice_target_db !== undefined ? { rel_voice_target_db: old.rel_voice_target_db } : {}),
      ...(use && !use.includes(PLACEHOLDER) && !leaksOf(use, extra).length ? { use } : {}),
      sha256,
    });
  }
  const unified = {
    ...(legacy.format ? { format: legacy.format } : {}),
    ...(legacy.fields ? { fields: legacy.fields } : {}),
    ...(legacy.calibration ? { calibration: legacy.calibration } : {}),
    sfx: lines,
  };
  writeFileSync(join(dir, "sfx_index.json"), `${JSON.stringify(unified, null, 2)}\n`);
  const built = buildAudioBankIndex(dir, { license: "private", out: join(dir, "index.json") });
  // The bank shows the cleaned name as the title (the index reads the file's own name otherwise).
  const titles = new Map(lines.map((l) => [String(l.sha256), String(l.name)]));
  const index: AudioBankIndex = {
    ...built,
    entries: built.entries.map((e) => ({ ...e, title: titles.get(e.sha256) ?? e.title })),
  };
  writeFileSync(join(dir, "index.json"), `${JSON.stringify(index, null, 2)}\n`);
  return { index, legacy: unified, dir, duplicates };
}

/** The pack's index as `som-do-video` reads it: no address, no hash, each entry on one line, in parts that fit. */
export function sfxPackReference(index: AudioBankIndex, extra: ReadonlySet<string>): [string, string][] {
  const rows = index.entries
    .map((e) =>
      JSON.stringify({
        id: e.id,
        title: e.title,
        category: e.category,
        durationMs: e.durationMs,
        ...(e.hitMs !== undefined ? { hitMs: e.hitMs } : {}),
        ...(e.gainDb !== undefined ? { gainDb: e.gainDb } : {}),
        ...(e.lufs !== undefined ? { lufs: e.lufs } : {}),
        format: e.format,
        path: e.path,
      }),
    )
    .filter((row) => !leaksOf(row, extra).length);
  const chunks: string[][] = [[]];
  let size = 0;
  for (const row of rows) {
    if (size + row.length + 2 > FILE_PART_MAX - 64 && (chunks.at(-1)?.length ?? 0) > 0) {
      chunks.push([]);
      size = 0;
    }
    chunks.at(-1)?.push(row);
    size += row.length + 2;
  }
  const json = (list: string[]) => `[\n${list.join(",\n")}\n]\n`;
  if (chunks.length === 1) return [["references/sfx-pack-index.json", json(chunks[0] ?? [])]];
  return chunks.map((c, i) => [`references/sfx-pack-index.parte-${i + 1}.json`, json(c)]);
}

/** The pack as one `.tar.gz` (sorted, with no owner or date where the system's tar allows), or a thrown error. */
export function writeSfxTar(dir: string, out: string) {
  mkdirSync(dirname(out), { recursive: true });
  const exact = [
    "tar",
    "--sort=name",
    "--mtime=@0",
    "--owner=0",
    "--group=0",
    "--numeric-owner",
    "-czf",
    out,
    "-C",
    dir,
    ".",
  ];
  if (Bun.spawnSync(exact).exitCode === 0) return;
  const plain = Bun.spawnSync(["tar", "-czf", out, "-C", dir, "."]);
  if (plain.exitCode !== 0) throw new Error(`tar failed: ${new TextDecoder().decode(plain.stderr).trim()}`);
}

/** The SONY's texts from the archive: its agent text, its 21 skills' bodies and their files, cleaned and gated. */
export async function buildSonyCraft(options: BuildOptions): Promise<{ craft: Craft; report: BuildReport }> {
  const tree = readArchive(options);
  const skills = archiveSkills(tree);
  const manual = skills.find((s) => s.plan?.manual);
  const used = skills.filter((s) => s.plan?.to);

  // What the cleaner knows: the product's and the craft's lower-case words, then the names the layout gives away.
  const prose = [...tree].filter(([p]) => /\.md$/i.test(p) && !SKIPPED_DIRS.test(p)).map(([, t]) => t);
  const dictionary = vocabulary(prose);
  const extra = new Set([
    ...guardHashes(),
    ...CRAFT_NAMES,
    ...(options.deny ?? []).map((w) => sha(normalize(w.trim()))).filter(Boolean),
  ]);
  const derived = derivedNames(tree, dictionary);
  for (const w of options.deny ?? []) if (w.trim()) derived.add(normalize(w.trim()));
  const cleaner = new Cleaner(
    extra,
    dictionary,
    derived,
    recipeNames(tree, used, new Cleaner(extra, dictionary, derived)),
  );
  const renames = new Map<string, string>();
  for (const s of skills) {
    const target = s.plan?.manual ? "direcao-de-video" : s.plan?.to?.[0];
    renames.set(
      s.name,
      target ?? (s.plan?.out === "third-party" ? "uma skill de terceiros" : "uma receita de cliente"),
    );
  }
  cleaner.renameSkills(renames);

  const files: Record<string, Record<string, string>> = Object.fromEntries(SONY_SKILLS.map((s) => [s, {}]));
  const put = (slug: string, path: string, text: string, markdown: boolean) => {
    const clean = cleaner.clean(markdown ? renamedMentions(text) : text, markdown).trim();
    const where = safePath(cleaner, path);
    if (!clean || !where || !(slug in files)) return;
    for (const [p, t] of parts(where, `${clean}\n`)) (files[slug] as Record<string, string>)[p] = t;
  };

  // The manual's references, one by one.
  const manualRefs = new Map<string, string>();
  if (manual) {
    for (const [path, text] of tree) {
      const rel = path.startsWith(`${manual.dir}/references/`)
        ? path.slice(manual.dir.length + "/references/".length)
        : null;
      if (rel && MANUAL_REFERENCES[rel]) manualRefs.set(rel, text);
    }
    for (const [rel, text] of manualRefs)
      for (const slug of MANUAL_REFERENCES[rel] ?? []) put(slug, `references/${rel}`, text, true);
  }

  // Each recipe's body and its own texts, under `receitas/<alias>/` (its scripts come below, as written).
  const bodies = new Map<string, string>();
  for (const s of used) {
    if (s.plan?.manual || !s.plan?.alias) continue;
    const alias = s.plan.alias;
    bodies.set(alias, asCarried(splitFrontmatter(tree.get(`${s.dir}/SKILL.md`) ?? "").body, s.name));
    const own = [...tree].filter(([p]) => p.startsWith(`${s.dir}/`)).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    for (const [path, text] of own) {
      const rel = path.slice(s.dir.length + 1);
      if (SKIPPED_DIRS.test(rel) || rel === "SKILL.md" || !/\.md$/i.test(rel)) continue;
      for (const slug of s.plan.to ?? []) put(slug, `receitas/${alias}/${rel}`, asCarried(text, s.name), true);
    }
    for (const slug of s.plan.to ?? []) put(slug, `receitas/${alias}.md`, bodies.get(alias) ?? "", true);
  }

  // The library's texts.
  for (const [path, targets] of Object.entries(LIBRARY_FILES)) {
    const text = tree.get(path);
    if (!text || !/\.md$/i.test(path)) continue;
    for (const target of targets) {
      const [slug, to] = target.split(":") as [string, string];
      put(slug, to, text, true);
    }
  }

  // The scripts, never cleaned: the archive's, then the house's own copy of each (`--code-from`), which wins and may
  // add scripts the archive lacks. Only the skills the archive feeds take them: `mergeCraft` replaces a skill's files
  // at once, and a skill the archive doesn't feed keeps the base's.
  const scripts = new Map<string, SkillScript>();
  for (const s of archiveScripts(tree, skills)) scripts.set(`${s.slug}:${s.path}`, s);
  const report = { archive: scripts.size, house: 0, added: 0 };
  for (const s of options.codeFrom ? houseScripts(options.codeFrom) : []) {
    if (!FED_SKILLS.has(s.slug)) continue;
    if (scripts.has(`${s.slug}:${s.path}`)) report.house++;
    else report.added++;
    scripts.set(`${s.slug}:${s.path}`, s);
  }
  for (const s of scripts.values()) (files[s.slug] as Record<string, string>)[s.path] = s.text;
  // A recipe's texts name its scripts from the recipe's own folder, which here is `receitas/<alias>/` in the skill.
  for (const slug of SONY_SKILLS) {
    const own = files[slug] as Record<string, string>;
    for (const [path, text] of Object.entries(own)) {
      const alias = recipeOfText(path);
      if (alias) own[path] = rebaseScripts(text, alias, own);
    }
  }

  // The SFX library as a page: format, the fields, the calibration and each sound's numbers by category.
  const sfxRaw = tree.get(SFX_INDEX);
  if (sfxRaw) {
    try {
      const sfx = JSON.parse(sfxRaw) as {
        format?: string;
        fields?: Record<string, string>;
        calibration?: Record<string, unknown>;
        sfx?: Record<string, unknown>[];
      };
      const lines = ["# Biblioteca de SFX: índice", ""];
      if (sfx.format) lines.push(`Formato: ${sfx.format}`, "");
      if (sfx.fields) {
        lines.push("## Campos", "");
        for (const [k, v] of Object.entries(sfx.fields)) lines.push(`- \`${k}\`: ${v}`);
        lines.push("");
      }
      if (sfx.calibration)
        lines.push("## Calibração", "", "```json", JSON.stringify(sfx.calibration, null, 2), "```", "");
      const byCategory = new Map<string, Record<string, unknown>[]>();
      for (const s of sfx.sfx ?? []) {
        const c = String(s.category ?? "outros");
        byCategory.set(c, [...(byCategory.get(c) ?? []), s]);
      }
      for (const [c, list] of [...byCategory].sort()) {
        lines.push(
          `## ${c} (${list.length})`,
          "",
          "| arquivo | ms | hit_ms | gain_db | alvo vs voz | uso |",
          "|---|---|---|---|---|---|",
        );
        for (const s of list)
          lines.push(
            `| ${s.file ?? s.name} | ${s.duration_ms ?? ""} | ${s.hit_ms ?? ""} | ${s.gain_db ?? ""} | ${s.rel_voice_target_db ?? ""} | ${String(s.use ?? "").replace(/\|/g, "/")} |`,
          );
        lines.push("");
      }
      put("som-do-video", "references/biblioteca-de-sfx.md", lines.join("\n"), true);
    } catch {}
  }

  // The recorded effects, packed for the audio bank once each, their index a page of `som-do-video` (`--sfx-out`).
  let sfxPack: BuildReport["sfxPack"];
  if (options.sfxOut) {
    const pack = packArchiveSfx(readArchiveSfx(options), sfxRaw, (t) => cleaner.clean(t, false), extra);
    try {
      for (const [p, t] of sfxPackReference(pack.index, extra))
        (files["som-do-video"] as Record<string, string>)[p] = t;
      writeSfxTar(pack.dir, resolve(options.sfxOut));
      sfxPack = { files: pack.index.entries.length, duplicates: pack.duplicates, wrote: basename(options.sfxOut) };
    } finally {
      rmSync(pack.dir, { recursive: true, force: true });
    }
  }

  // Each skill's body: its roster description, what its sources open with, and the index of its files.
  const wiring = await productWiring();
  const sourceText = (source: string): string => {
    const [kind, ...rest] = source.split(":");
    const key = rest.join(":");
    if (kind === "manual") return manual ? splitFrontmatter(tree.get(`${manual.dir}/SKILL.md`) ?? "").body : "";
    if (kind === "ref") return manualRefs.get(key) ?? "";
    if (kind === "skill") return bodies.get(key) ?? "";
    if (kind === "lib") return tree.get(key) ?? "";
    return "";
  };
  const skillBodies: Record<string, string> = {};
  for (const slug of SONY_SKILLS) {
    const head = [`# ${slug}`, "", describe(slug)].join("\n");
    const tail: string[] = [];
    if (slug === "timeline-e-filmcraft" && wiring.timeline) tail.push(timelineContract(wiring.timeline));
    const list = Object.keys(files[slug] ?? {}).sort();
    if (list.length)
      tail.push(
        [
          "## Arquivos desta skill",
          "",
          ...list.map(
            (p) => `- \`${p}\`${titleOf(files[slug]?.[p] ?? "") ? `: ${titleOf(files[slug]?.[p] ?? "")}` : ""}`,
          ),
        ].join("\n"),
      );
    // The body reads as prose: a sentence about someone the reader can't know goes (the files keep the rest).
    const opened = withoutNamedSentences(
      BODY_SOURCES[slug]
        .map((s) => {
          // A recipe's body names its scripts from the recipe's folder: rebased once cleaned, since the cleaner
          // writes a recipe's name as the skill's and the folder keeps the recipe's.
          const clean = cleaner.clean(renamedMentions(sourceText(s)), true).trim();
          return s.startsWith("skill:") ? rebaseScripts(clean, s.slice("skill:".length), files[slug] ?? {}) : clean;
        })
        .filter(Boolean)
        .map(demote)
        .join("\n\n"),
    );
    // The product's rules come right after the description: first in the skill, never cut by the room left. The
    // precedence opens them, as in the agent's text, since it points at the laws as the section below it.
    const sections = PRODUCT_SECTIONS[slug] ?? [];
    const rules = [
      ...(sections.includes("precedence") ? [PRODUCT_RULES.precedence] : []),
      ...(LAW_SKILLS.has(slug) ? [PRODUCT_RULES.laws] : []),
      ...sections.filter((k) => k !== "precedence").map((k) => PRODUCT_RULES[k]),
    ];
    const room = BODY_MAX - head.length - rules.join("\n\n").length - tail.join("\n\n").length - 32;
    skillBodies[slug] =
      `${[head, ...rules, opened && room > 2_000 ? upTo(opened, room) : "", ...tail].filter(Boolean).join("\n\n").trim()}\n`;
  }

  // The agent's text: the house's standing instructions, then its gates, each with the rules the manual numbers.
  const agent = composeAgent(cleaner, tree.get(STANDING) ?? "", manualRefs, wiring);

  // The gate, over every text written.
  let gateDropped = 0;
  const gate = (text: string) => {
    const g = gateText(text, extra);
    gateDropped += g.dropped;
    return g.text;
  };
  const craft: Craft = {
    agents: { sony: gate(agent) },
    skills: Object.fromEntries(Object.entries(skillBodies).map(([k, v]) => [k, gate(v)])),
    skillFiles: Object.fromEntries(
      Object.entries(files)
        .filter(([, f]) => Object.keys(f).length)
        // A script is never gated (a line dropped from code breaks it): it passes whole or the build fails.
        .map(([slug, f]) => [
          slug,
          Object.fromEntries(Object.entries(f).map(([p, t]) => [p, CODE_FILE.test(p) ? t : gate(t)])),
        ]),
    ),
  };
  const broken = craftIntegrity(craft, { python: options.python, references: false });
  if (broken.length)
    throw new Error(
      `sony craft: refused, scripts that wouldn't run as written (fix the house's copy, --code-from):\n${broken.join("\n")}`,
    );
  const survivors = craftLeaks(craft, extra);
  if (survivors.length)
    throw new Error(
      `sony craft: refused, still leaking after the gate (a script is fixed in the house's copy, --code-from):\n${survivors.join("\n")}`,
    );

  const built: BuildReport = {
    archiveFiles: tree.size,
    archiveSkills: {
      used: used.length,
      client: skills.filter((s) => s.plan?.out === "client").length,
      thirdParty: skills.filter((s) => s.plan?.out === "third-party").length,
      unknown: skills.filter((s) => !s.plan).length,
    },
    files: Object.fromEntries(Object.entries(craft.skillFiles).map(([k, v]) => [k, Object.keys(v).length])),
    bodyChars: Object.fromEntries(Object.entries(craft.skills).map(([k, v]) => [k, v.length])),
    agentChars: craft.agents.sony?.length ?? 0,
    cleaning: cleaner.stats,
    gateDropped,
    scripts: report,
    ...(sfxPack ? { sfxPack } : {}),
  };
  return { craft, report: built };
}

/** Every leak still in a bundle's texts, as `where: kind` (names by hash). Paths are checked too. */
export function craftLeaks(craft: Partial<Craft>, extra: ReadonlySet<string> = new Set()): string[] {
  const out: string[] = [];
  const check = (where: string, text: string) => {
    for (const leak of leaksOf(text, extra)) out.push(`${where}: ${leak}`);
  };
  for (const [k, v] of Object.entries(craft.agents ?? {})) check(`agents/${k}`, v);
  for (const [k, v] of Object.entries(craft.skills ?? {})) check(`skills/${k}`, v);
  for (const [slug, f] of Object.entries(craft.skillFiles ?? {}))
    for (const [p, t] of Object.entries(f)) {
      check(`skillFiles/${slug}/${p} (path)`, p);
      // A script may name a public service or a folder of the machine it runs on (`~/.cache`); never a person.
      if (CODE_FILE.test(p)) for (const leak of scriptLeaksOf(t, extra)) out.push(`skillFiles/${slug}/${p}: ${leak}`);
      else check(`skillFiles/${slug}/${p}`, t);
    }
  return out;
}

function timelineContract(t: Record<string, readonly string[]>): string {
  const list = (k: string) => (t[k] ?? []).map((v) => `\`${v}\``).join(", ");
  return [
    "## O contrato da timeline no Revisor",
    "",
    `- Trilhas (\`tracks[].kind\`): ${list("tracks")}.`,
    `- Clipes (\`clips[].kind\`): ${list("clips")}.`,
    `- Efeitos (\`effects[].category\`): ${list("effects")}.`,
    `- Marcadores (\`markers[].kind\`): ${list("markers")}.`,
    `- Curvas (\`speedRamp.points[].easing\`): ${list("easings")}.`,
  ].join("\n");
}

/**
 * The SONY's text, in the order the agent applies it: the product's precedence and its two laws; the house's standing
 * instructions, cleaned (a sentence naming someone is dropped, not left with `[nome]`); then camera and cut by idea,
 * captions, sound and the tools and QA, each opening with the product's rules and carrying the manual's own numbered
 * rules for it, whole. The camera's numbered rules stay in `tecnicas-de-movimento-e-camera`, each in its recipe's
 * scope: what the agent reads for every video is the product's camera policy, from the styles' own (`cameraLines`).
 */
function composeAgent(
  cleaner: Cleaner,
  standing: string,
  refs: ReadonlyMap<string, string>,
  wiring: Awaited<ReturnType<typeof productWiring>>,
): string {
  const meta = rosterMeta("agents", "sony");
  const rules = (file: string) => rulesOf(cleaner.clean(refs.get(file) ?? "", true));
  const pick = (file: string, re: RegExp, max: number) =>
    rules(file)
      .filter((r) => re.test(`${r.title} ${r.body}`))
      .slice(0, max)
      .map(ruleLine);
  const bullets = (section: string) => section.split("\n").filter((l) => l.startsWith("- "));
  // The archive's preface (how to paste it) ends at its first rule line.
  const body = standing.includes("\n---\n") ? standing.slice(standing.indexOf("\n---\n") + 5) : standing;
  const house = withoutNamedSentences(demote(cleaner.clean(body, true).trim()));
  const lines: string[] = [
    `# ${String(meta.name ?? "SONY")}, ${String(meta.role ?? "")}`.replace(/, $/, ""),
    "",
    String(meta.line ?? ""),
    "",
    PRODUCT_RULES.precedence,
    "",
    PRODUCT_RULES.laws,
    "",
    ...(house ? ["## Como a casa trabalha", "", house, ""] : []),
    PRODUCT_RULES.camera,
    ...(wiring.templates.some((t) => t.camera)
      ? ["", "Por estilo (`present_video_templates`):", "", ...cameraLines(wiring.templates)]
      : []),
    "- As regras numeradas da casa para câmera e reenquadre, cada uma no escopo da sua receita, ficam em `tecnicas-de-movimento-e-camera`.",
    "",
    PRODUCT_RULES.captions,
    ...pick("regras/texto-lettering-legenda.md", /boca|rosto|safe|zona|alinhamento|sozinha|curta/i, 6),
    "",
    PRODUCT_RULES.mix,
    ...bullets(PRODUCT_RULES.sound),
    ...pick("regras/audio.md", /sintetiz|lufs|ducking|trilha/i, 3),
    "- Detalhe em `som-do-video`.",
    "",
    PRODUCT_RULES.flow,
    "",
    "### Corte pela forma de onda, no timecode",
    "",
    ...rules("regras/corte-e-ritmo.md").slice(0, 6).map(ruleLine),
    "",
    "### QA da casa",
    "",
    ...pick("regras/qa-e-entrega.md", /retranscr|quadro|folha|lufs|dbtp|pico|qa|assist/i, 6),
    "- Depois de toda decisão no Revisor (Aprovado ou Ajustes) e de toda correção de uma pessoa, rode `melhoria-continua-edicao` antes da próxima versão.",
    "",
    "## Portão de estilo",
    "",
    `- Pedido de edição sem estilo decidido: mostre já na primeira resposta os modelos animados com \`present_video_templates\`, com o que você recomenda marcado${
      wiring.templates.length ? ` (${wiring.templates.map((t) => t.name).join("; ")})` : ""
    }, ou peça um vídeo ou link de referência e meça com \`analyze_reference_video\` antes de planejar.`,
    "- Escolher é opcional: se a pessoa disser para você decidir, para seguir direto ou não perguntar, edite no estilo que você recomendou e não mostre o catálogo de novo.",
    "",
    "## Render na nuvem (Modal)",
    "",
    ...pick("regras/infra-e-render.md", /nuvem|modal|render|gpu|ram|ffmpeg|blender|l40s|h100/i, 6),
    ...bullets(PRODUCT_RULES.cloud),
    "- Detalhe em `render-nuvem-modal`.",
    "",
    "## Timeline no Revisor",
    "",
    "- Toda versão vai para revisão com a timeline multitrilha preenchida (`timeline` em `send_for_review`, ou `set_review_timeline` depois): `referenceId` e `cameraPolicyMode` da referência, trilhas, clipes com `shotRole` e `sourceAssetId` (o mesmo B-roll não volta), forma de onda e `cutCheck`, efeitos, transições, `speedRamp`, câmera com `fromScale` e `toScale`, lettering com `contrastRatio` e `hasScrim`, SFX com `hitMs` e `gainDb`, trilha com ducking, `audioMaster` e marcadores. Detalhe em `timeline-e-filmcraft`.",
    "",
    "## Skills da casa",
    "",
    ...SONY_SKILLS.map((s) => `- \`${s}\`: ${firstSentence(describe(s))}`),
  ];
  return `${withoutNamedSentences(lines.join("\n"))
    .replace(/\n{3,}/g, "\n\n")
    .trim()}\n`;
}

// ---------------------------------------------------------------------------------------------------------------
// The command.

interface Bundle {
  agents: Record<string, string>;
  skills: Record<string, string>;
  skillFiles?: Record<string, Record<string, string>>;
}

/** The bundle written: the base's texts (when given), the SONY's on top; a base skill keeps its text and gains files. */
/** A body without its own index of files ("## Arquivos desta skill" up to the next section). */
export function withoutFileIndex(body: string): string {
  const at = body.search(/^## Arquivos desta skill[ \t]*$/m);
  if (at < 0) return body;
  const next = body.slice(at + 1).search(/^## /m);
  return `${body.slice(0, at).trimEnd()}${next < 0 ? "" : `\n\n${body.slice(at + 1 + next)}`}`.trim();
}

export function mergeCraft(craft: Craft, base: Bundle | null): Bundle {
  if (!base) return { agents: craft.agents, skills: craft.skills, skillFiles: craft.skillFiles };
  const skills = { ...base.skills };
  for (const [slug, body] of Object.entries(craft.skills)) {
    // The house's body wins, its own index of files giving way to the one of the files shipped now.
    const kept = withoutFileIndex(base.skills[slug] ?? "").trim();
    if (!kept) {
      skills[slug] = body;
      continue;
    }
    const index = body.indexOf("## Arquivos desta skill");
    skills[slug] = index >= 0 ? `${kept}\n\n${body.slice(index)}` : `${kept}\n`;
  }
  return {
    agents: { ...base.agents, ...craft.agents },
    skills,
    skillFiles: { ...(base.skillFiles ?? {}), ...craft.skillFiles },
  };
}

function args(argv: string[]) {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a.startsWith("--")) out[a.slice(2)] = argv[i + 1] ?? "";
    if (a.startsWith("--")) i++;
  }
  return out;
}

if (import.meta.main) {
  const a = args(process.argv.slice(2));
  if ((!a.zip && !a.src) || !a.out) {
    console.error(
      "usage: bun packages/engine/scripts/build-sony-craft.ts --zip <archive.zip> | --src <folder> --out <out.json> [--base <texts.json>] [--code-from <texts folder>] [--deny <words.txt>] [--sfx-out <pack.tar.gz>]",
    );
    process.exit(2);
  }
  // Never into the code tree: the texts and the recordings go only where git ignores them.
  const outsideGit = (path: string) => {
    const rel = relative(REPO, path);
    return rel.startsWith("..") || Bun.spawnSync(["git", "check-ignore", "--quiet", rel], { cwd: REPO }).exitCode === 0;
  };
  const out = resolve(a.out);
  if (!outsideGit(out)) {
    console.error(
      `refused: ${relative(REPO, out)} is not ignored by git; write the texts outside the repository or under .doug-texts/`,
    );
    process.exit(2);
  }
  const sfxOut = a["sfx-out"] ? resolve(a["sfx-out"]) : undefined;
  if (sfxOut && !outsideGit(sfxOut)) {
    console.error(
      `refused: ${relative(REPO, sfxOut)} is not ignored by git; write the effects pack outside the repository or under .doug-texts/`,
    );
    process.exit(2);
  }
  const deny = a.deny
    ? readFileSync(a.deny, "utf8")
        .split("\n")
        .filter((w) => w.trim())
    : [];
  // The scripts are checked to compile: no Python here means no build, never an unchecked one.
  const python = Bun.which("python3");
  if (!python) {
    console.error("refused: python3 is needed to check that every script compiles (python3 -m py_compile)");
    process.exit(2);
  }
  const codeFrom = a["code-from"] ? resolve(a["code-from"]) : undefined;
  if (codeFrom && !existsSync(join(codeFrom, "skills"))) {
    console.error(`refused: ${a["code-from"]} has no skills/ folder (the texts folder, as doug-team:texts reads it)`);
    process.exit(2);
  }
  const { craft, report } = await buildSonyCraft({ zip: a.zip, src: a.src, deny, sfxOut, codeFrom, python });
  let base: Bundle | null = null;
  if (a.base) {
    const raw = JSON.parse(readFileSync(a.base, "utf8")) as Bundle & { cleaned?: unknown };
    if (raw.cleaned)
      console.warn("note: the base's cleaning mark is dropped: the merged bundle must be cleaned and sealed again");
    base = { agents: raw.agents ?? {}, skills: raw.skills ?? {}, skillFiles: raw.skillFiles };
    const baseLeaks = craftLeaks(base, guardHashes());
    if (baseLeaks.length) {
      console.error(`refused: the base bundle leaks:\n${baseLeaks.join("\n")}`);
      process.exit(3);
    }
  }
  const bundle = mergeCraft(craft, base);
  // What the bundle ships must run as it says: every script parses, and each one the SONY's texts name is there.
  const problems = craftIntegrity(bundle, { python });
  if (problems.length) {
    console.error(`refused: the bundle's scripts or the scripts its texts name:\n${problems.join("\n")}`);
    process.exit(3);
  }
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(bundle, null, 2)}\n`, { mode: 0o600 });
  const fileCount = Object.values(bundle.skillFiles ?? {}).reduce((n, f) => n + Object.keys(f).length, 0);
  console.log(
    JSON.stringify(
      {
        wrote: basename(out),
        agents: Object.keys(bundle.agents).length,
        skills: Object.keys(bundle.skills).length,
        skillFiles: fileCount,
        leaks: 0,
        ...report,
      },
      null,
      2,
    ),
  );
}
