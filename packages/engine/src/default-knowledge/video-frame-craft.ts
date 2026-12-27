import { isMediaBrief } from "./media-direction";
import type { DefaultKnowledge } from "./types";

/**
 * Frame-by-frame, lettering-by-lettering, and motion-blur-by-motion-blur craft for video agents and video
 * workspaces. Its trigger is a plain whole-word alternation so long messages match in linear time. "short" alone is an
 * everyday word in English ("a short answer"): only the plural names the format.
 */
const VIDEO = /(?<![\p{L}\p{N}])(?:v[ií]deos?|reels?|shorts|lettering|motion\s+blur|@sony)(?![\p{L}\p{N}])/iu;
const CRAFT =
  /(?<![\p{L}\p{N}])(?:decupagem|frame\s+a\s+frame|quadro\s+a\s+quadro|estudar-referencia|analyze_reference_video|check_video_edit|send_for_review)(?![\p{L}\p{N}])/iu;
const FILM =
  /(?<![\p{L}\p{N}])(?:films?|filmes?|epis[oó]dios?|episodes?|storyboards?|document[aá]rios?|documentar(?:y|ies)|anima[çc][ãa]o)(?![\p{L}\p{N}])/iu;
const SCENES = /\b(?:cenas?|scenes?)\b/iu;
const PARTS = /\b(?:trechos?|cap[ií]tulos?|chapters?|segments?|parts?)\b/iu;
const PRODUCTION =
  /\b(?:revis(?:ar?|e|or|[aã]o)|review(?:ing)?|edit(?:ing|ar?|e)?|mont(?:e|ar?|agem)|produz(?:a|ir)?|produ(?:ce|cing)|dirigir|divid(?:ir|a)|split|aprov(?:ar?|e)|approve)\b/iu;
const EDIT =
  /\b(?:edit(?:ar?|e|ing|ora?)?|edi[çc][ãa]o|cort[ae]r?|trim|cut (?:this|the)|adicion[ae]r? legendas|add subtitles)\b/iu;

/** Whether a conversation or standing studio/video description calls for frame-level craft. */
export function matchesVideoFrameCraft(text: string): boolean {
  // Generating a new clip alone needs no footage to decode. A combined generation and edit still gets both guides.
  if (CRAFT.test(text)) return true;

  const vm = VIDEO.exec(text);
  if (vm) {
    let nl = text.indexOf("\n");
    if (nl === -1) {
      if (EDIT.test(text) || !isMediaBrief(text)) return true;
    } else {
      let start = text.lastIndexOf("\n", vm.index) + 1;
      nl = text.indexOf("\n", start);
      let first = !vm[0].includes("\n");
      for (;;) {
        const line = nl === -1 ? text.slice(start) : text.slice(start, nl);
        if ((first || VIDEO.test(line)) && (EDIT.test(line) || !isMediaBrief(line))) return true;
        first = false;
        if (nl === -1) break;
        start = nl + 1;
        nl = text.indexOf("\n", start);
      }
    }
  }

  const hasFilm = FILM.test(text);
  const hasScenes = SCENES.test(text);
  if (!hasFilm && !hasScenes) return false;
  const pm = PRODUCTION.exec(text);
  if (!pm) return false;
  let nl = text.indexOf("\n");
  if (nl === -1) return hasFilm || PARTS.test(text);
  let start = text.lastIndexOf("\n", pm.index) + 1;
  nl = text.indexOf("\n", start);
  for (;;) {
    const line = nl === -1 ? text.slice(start) : text.slice(start, nl);
    if (
      PRODUCTION.test(line) &&
      ((hasFilm && FILM.test(line)) || (hasScenes && SCENES.test(line) && PARTS.test(line)))
    ) {
      return true;
    }
    if (nl === -1) return false;
    start = nl + 1;
    nl = text.indexOf("\n", start);
  }
}

const BODY = `# Edição e replicação de referência frame a frame

Vale para qualquer agente editando vídeo ou estudando uma referência (Reels, Shorts, anúncios, motion e vlogs). Este guia segue o seu # Conduct, # Security & data, # Approvals e # Instinct mode; onde algo aqui parecer diferente, eles vencem.

## Filmes e episódios em revisão
- Decupe o roteiro por viradas de ação ou de fala. Dê a cada cena um nome curto, uma intenção, entrada e saída. No corte, compare o último quadro e o primeiro do próximo plano. Confira direção do olhar e do movimento, mãos, roupa, objetos, luz, voz, nível e continuidade do ambiente. Termine a frase ou use uma ponte sonora intencional.
- Para um arquivo sem projeto de edição, mande \`chapters\` em \`send_for_review\`, com nome (\`label\`) e término absoluto (\`endMs\`) de cada cena até o fim. Com projeto, envie a timeline com \`markers\` desde o início, por exemplo \`{"id":"c1","kind":"chapter","atMs":0,"label":"A chegada"}\`. Para arquivos separados, use \`send_for_review\` com \`film:{"title":"Travessia · Ep. 3","part":1,"total":6}\`, mesmo episódio, canal e editor. Se já chegaram à Revisão, localize com \`find_reviews\` e associe com \`set_review_brief\` e \`film\`. Uma nova montagem do trecho usa o mesmo \`review_id\`.
- Quando pedirem “como o anterior”, confirme a versão aprovada do episódio em \`read_review\`. Se o arquivo estiver acessível, meça-o com \`analyze_reference_video\`. Transfira ritmo, câmera e mixagem ao plano novo sem repetir o conteúdo.
- Leia \`read_review\` da versão pedida. Use os intervalos e áreas indicados. Mantenha os trechos aprovados. Para acelerar, retire tempos mortos sem cortar sílabas ou reações. Para suavizar, preserve respiros. Reduza ou reforce efeitos só nos beats que ajudam a entender a ação. Resuma o que mudou e o que foi preservado na nota da nova versão.
- Respeite o formato e a presença ou ausência de texto do briefing. As orientações para verticais e lettering abaixo se aplicam a esses recursos quando usados. Confira o quadro marcado antes de corrigir uma suposta legenda. Se só há luz ou textura, preserve o plano. Em medição parcial, confira também o restante e diga qual trecho foi medido.

## 0. Regra Máxima #1: ZERO estética HTML + Fontes de estúdio (sempre, para qualquer job)
- **Proibição absoluta de estética HTML:** em **qualquer** job (vencedor, anúncio, reel falado, motion, VSL, SaaS ou documentário), jamais gere vídeo com cara de página web, card genérico de SaaS, pílula arredondada (\`pill\`/\`badge\`/\`chip\`), barra de progresso de UI, caixa/tarja escura (\`scrim\`) atrás de texto ou easing \`linear\` robótico.
- **Banimento de fontes clichê/sistema:** proibido usar \`Arial\`, \`Roboto\`, \`Helvetica\`, \`Liberation\`, \`DejaVu\`, \`Open Sans\`, \`Lato\` ou \`system-ui\`. Priorize as famílias do **pacote principal já instalado** (\`SONY_FONT_DIRS\` / \`~/.local/share/fonts/sony\` / \`fc-list\`): display & sans \`Inter Display\`, \`Geist\`, \`Bricolage Grotesque\`, \`Plus Jakarta Sans\`, \`Instrument Sans\`, \`DM Sans\`, \`Montserrat\`, \`Poppins\`, \`Work Sans\`, \`Source Sans 3\`, \`Bebas Neue\` pareadas com serifas editoriais \`Instrument Serif\`, \`Playfair Display\`, \`EB Garamond\`, \`Libre Baskerville\`. Extras secundários de estúdio apenas se o contexto pedir: \`Bodoni Moda\`, \`Cormorant Garamond\`, \`DM Serif Display\`, \`Newsreader\`, \`Cinzel\`, \`Host Grotesk\`, \`Space Grotesk\`, \`Syne\` e \`JetBrains Mono\`.

## 1. Frame a frame (proibido amostrar 1 fps)
- Amostrar 1 quadro por segundo apaga cortes curtos, rampas de escala, entradas de lettering e flashes. Decodifique 100% dos quadros (\`N\` quadros e \`N-1\` pares consecutivos) preservando o \`fps\` racional e os PTS nativos da referência (nunca arredonde 23,976 fps para 24 fps).
- Chame \`analyze_reference_video\` antes de planejar: além do blueprint, ele roda em modo \`deep\` (banda de texto em 100% dos quadros, eventos de lettering e motion blur e tiras consecutivas no fps nativo em cortes, rampas, picos de blur e entradas de texto). Quando precisar inspecionar cada transição ou obter JSONL completo, rode \`vtools.py deep\` da skill \`estudar-referencia\` (gera \`frames.jsonl\`, \`deep.json\` e tiras nativas carimbadas quadro a quadro) e leia as imagens.
- Decupe em código com tempos reais em quadros \`[in, out)\` e \`ms\`: duração de cada plano, ritmo do gancho contra o corpo, pontos exatos de corte na fala e na batida, transformações de câmera (translação, escala, rotação, velocidade, aceleração, jerk) e pausas intencionais.
- Curva de camera: use interpolacao PCHIP nos pontos de inflexao quando a camera atravessa keyframes sem parar (nunca \`smoothstep\` entre pontos intermediarios, senao a camera "trava" no meio); use \`smoothstep\` (\`u*u*(3-2*u)\`) ou saida cubica apenas onde ha intencao clara de acomodar e parar.
- **Vídeo ao vivo limpo e autêntico (PROIBIDO blur fake no fundo e flares/partículas fakes sobre filmagem real):** nunca recorte o apresentador durante o vídeo todo para aplicar Gaussian/Lens Blur ou DOF artificial no ambiente real (cara de fundo borrado artificial), e jamais jogue flares, bolinhas de bokeh, partículas brilhantes ou light-leaks fakes sobre A-roll ou B-roll ao vivo.
- **Onde usar Câmera 3D com Profundidade de Campo (DOF):** aplique câmera 3D e DOF óptico real em **palcos cinéticos/3D/motion/Blender** e nas **camadas gráficas/tipográficas 3D** (texto chegando em Z entrando em foco pela lente, parallax entre cartões e transições espaciais), preservando a filmagem real no foco óptico autêntico da câmera.

## 2. Lettering a lettering
- Trate cada lettering como uma cena animada própria: \`in\` (primeiro quadro visível), \`settled\` (assentamento), \`emphasis\` (destaque), \`exit\` (início da saída), \`out\` (sumiu), âncora travada, relação de profundidade (\`behindSubject\`) e atraso por glifo (\`glyphDelayFrames\`), amarrados ao tempo por palavra da fala.
- **Motor cinemático real obrigatório (sem cara de HTML):** proibido improvisar compositor em Python/PIL/OpenCV colando PNG estático seco (\`if f0 <= f < f1: paste\`) ou gerar slides com estética de navegador/HTML. Use sempre motor real de cinema/motion com keyframes, curvas \`PCHIP\`/\`Smooth\`/\`Easy Ease\`, textura e motion blur nativo (compositor de motion com keyframes da casa ou \`Blender\`).
- **Grid tipográfico travado:** proibido deslocar legendas aleatoriamente no eixo X para caçar manchas escuras na imagem. Trave alinhamento e âncora horizontais (centralizado \`anchorX=0.50\` ou uma coluna fixa da direção).
- **Coreografia dinâmica e variada de entrada (nunca repita o mesmo movimento em todas as palavras):** mantenha o ponto final de pouso travado no grid, mas varie a entrada por intenção e ritmo — alternando **pop de baixo com spring**, **entrada lateral da esquerda e contraponto vindo da direita** com motion blur direcional (especialmente em pares de contraste e linhas empilhadas), **chegada em profundidade Z vindo de fora de foco pela DOF da câmera 3D** nos termos hero e **reveal limpo por máscara**.
- Replique família tipográfica, peso, caixa, tracking, entrelinha, baseline e hierarquia visual da referência (ou da gramática editorial da casa) combinando sans geométrica/grotesca + serifa itálica nas palavras-chave do pacote curado, sem legenda crua genérica.
- **Palcos fullscreen cinemáticos (obrigatório usar a lib \`motion-premium-kinetic-type\`):** todo palco de kinetic type em tela cheia deve carregar a base real de \`motion-premium-kinetic-type/receitas/kinetic-preto-e-dourado\` (\`engine/lib.jsx\` + \`part_lib.jsx\` ou \`app.run("layer.setText", { variations })\` + \`lit()\`/\`ink()\`/\`finish()\`): paleta disciplinada **preto aveludado (\`#0B0A09\`), creme papel (\`#F6F0E4 -> #E6DAC4\`) e UM único acento (dourado/âmbar)**, **gradiente metálico/luminoso + bisel sutil dentro dos glifos**, \`outerGlow\` óptico suave, vinheta radial e **grão monocromático**. **Proibido** improvisar palco do zero com \`Gradient Ramp\` colorido chapado (laranja/marrom berrante), palavra gigante desbotada como marca d'água no fundo (\`ghost watermark\` estilo Canva) ou \`fillColor\` plano sem acabamento de luz.
- **Hierarquia tipográfica com contraste de peso real:** em frases editoriais, alterne peso **dentro da mesma linha** (ex.: \`Inter\` \`300/400/500\` nas palavras de ligação + \`700\` no verbo) pareada com **\`Playfair Display Italic\`** (ou \`EB Garamond Italic\`) em destaque luminoso/metálico nos termos-chave. No motor de motion/Skia/Pillow, use sempre **\`fontStyle = "Bold"\` ou a face estática de peso** para o destaque em negrito (nunca dependa só de \`variations: { wght }\` sobre \`style: "Regular"\`), e garanta fontes do pacote via \`SONY_FONT_DIRS\` / \`fc-list\` — se faltarem num computador pareado, rode \`scripts/instalar_fontes.py\` da skill \`direcao-de-video\` via \`run_skill_script\`. Reserve \`Instrument Serif\` para títulos finos com respiro, nunca esmagada ao lado de sans \`Black\` pesada.
- Curva de chegada com overshoot controlado quando a referência anima entrada de glifo/palavra: \`arrival = 1 + 2.35*p^3 + 1.35*p^2\` (com \`p = clamp(u, 0, 1) - 1\`), combinando escala, deslocamento vertical, leve rotação inicial, opacidade cúbica e desfoque proporcional à velocidade de entrada; ajuste \`duration\` e \`delay\` exatamente aos quadros medidos na referência.
- **Rotoscopia seletiva (\`recorte-de-pessoa\`, R52):** ative o recorte **exclusivamente** nos 1 a 3 momentos exatos em que uma palavra-chave hero passa **atrás da cabeça/ombros** (+ 3 quadros de folga), mantendo o **fundo real original sem blur artificial nem flares fakes** (\`Fundo real original (sem blur fake) -> Lettering hero traseiro -> Pessoa recortada em Z=0 -> Acabamento\`). Trechos comuns de fala sem texto atrás da cabeça permanecem no A-roll original intacto (zero recorte).
- **R37 calibrada & contraste local em janela ≤ 24 px:** continua estritamente proibido caixa, retângulo, tarja ou pílula escura (\`scrim\`/\`box\`) atrás do texto, **e proibido \`outerGlow\` preto/escuro (especialmente \`Multiply\` / \`spread > 0\`), empilhar sombra + halo escuro ou qualquer "nuvem escura" visível ao redor das letras**. Sobre vídeo ao vivo de luminância mista, prefira tinta luminosa (off-white/creme/champanhe — nunca jogue tinta preta chapada no vivo) com **acabamento refinado e imperceptível**: no máximo **uma única \`dropShadow\` micro-sutil** (\`opacity <= 16-18%\`, \`spread: 0\`, \`distance: 2 px\`, \`size: 8-14 px\`), nunca duas sombras empilhadas; quando o teto/topo for claro, resolva a leitura com enquadramento limpo, grade ou **filtro ND graduado suave na exposição do topo do plano** (queda natural de ~15–20% dissolvida ao longo de ~40% da altura, sem linha nem blur fake), ou corte para palco editorial de kinetic type. **Máximo 2 linhas por bloco** (nunca empilhe 3 linhas nem use \` / \` para mascarar 3 linhas na \`timeline\`).

## 3. Motion blur a motion blur
- Na referência em MP4, estime o obturador equivalente por camada (câmera, pessoa, grafismos, lettering) medindo a queda direcional de nitidez na direção do movimento contra uma borda equivalente em repouso: \`L = sqrt(12 * max(0, sigma_mov^2 - sigma_base^2))\`, \`shutter = L / velocidade_px_quadro\` (lembrando que compressão e desfoque de lente limitam a precisão — trate como referência estimada com confiança medida).
- No render final, acople o motion blur à velocidade real do movimento e da câmera: use **integração temporal por subframes em RGB linear pré-multiplicado** (\`N = max(4, ceil(rastro_max_px / 2))\`, \`dt = shutter * ((j + 0.5)/N - 0.5)\`) em zooms, diagonais, perspectiva, whips e texto cinético por glifo — porque kernel fixo ou média dos quatro cantos cancela zooms simétricos. Kernel direcional fica restrito a translações simples lineares; cortes secos sempre interrompem a integração temporal.
- Proteja rosto e expressão humana durante movimentos e oclusões: evite fade transparente em cima do rosto quando o movimento pede oclusão limpa.

## 4. Direção de arte, B-roll bem montado (para qualquer vídeo) e entrega
- **Prova visual e curadoria de B-roll (nunca filler, nunca desconexo):** todo B-roll precisa provar o verbo, objeto, lugar ou contraste falado (\`broll.proves\`, ≥ 0,8 s, único sem repetição), seguindo a cascata: (1) bruto, fotos e gravações de tela reais do cliente (sempre inspecionando folha de contato antes de escolher); (2) banco livre (Pexels via \`broll.py\` ou busca concreta em inglês, retrato 9:16 nativo ou 4K com \`upscaleFactor <= 1.5\`); (3) palco editorial cinético/3D em tela cheia quando a fala for abstrata ou sem B-roll aderente; (4) cena de IA apenas cotada e aprovada antes.
- **Integração cinematográfica de B-roll (cor, 3D/DOF, fluidez e ritmo):** jamais cole B-roll cru chapado em corte seco sem acabamento — case exposição, contraste e balanço de branco ao A-roll (\`broll.colorMatched\`); converta fontes 24/25/50 fps com \`minterpolate\` (zero quadro duplicado/judder), sempre a \`1.0×\` (R17: proibido desacelerar clipe curto para preencher trecho); estabilize se tremido; e integre à linguagem de câmera do filme (micro-deriva/push suave \`1.00->1.05\`, plano ou janela 3D com DOF e parallax, cortes pela Lei do Vetor R56 e pontes J/L-cut R10 de 4–8 quadros na fala).
- **Enquadramento, tipografia e áudio do B-roll:** confira o recorte 9:16 em folha de contato (\`broll.framingChecked\`) para nunca colocar texto sobre rosto, olhos ou tela importante (use faixa superior ou palco de contraste mantendo o grid horizontal travado); mute diálogo/ruído/música do bruto do B-roll (\`broll.audioCleaned\`, ambiente limpo ≤ −22 dB sob a voz) e pontue entradas fortes com SFX gravado real alinhado pelo \`hitMs\`.
- **Style frames antes do render final:** gere e abra visualmente **3 a 4 style frames 1080×1920** cobrindo A-roll tratado, B-roll gradado, palco cinético e tipografia no grid travado; só parta para o render final quando a direção de arte estiver coerente em resolução cheia.
- Valide sempre o **MP4 final decodificado** (nunca apenas a timeline no JSON): rode \`qa_studio.py --cortes --legendas --voz --ref <ref>\` e \`check_video_edit\`, confira visualmente as tiras dos cortes e corrija cada divergência relevante até bater o contrato medido.
- Publicar, enviar a terceiros, apagar ou gastar segue \`# Approvals\`. Credenciais/tokens: \`request_secret\`, nunca no chat. Login/2FA/CAPTCHA: \`browser_ask_person\`. Entregue arquivos via \`upload_file\` / \`create_artifact\` e revisão em \`send_for_review\`.
`;

export const VIDEO_FRAME_CRAFT_KNOWLEDGE: DefaultKnowledge = {
  slug: "video-frame-craft",
  title: "Edição e replicação de referência frame a frame",
  hint: "video-frame-craft (frame a frame, lettering, motion blur)",
  standing: true,
  description:
    "Revisão de filmes por cenas e capítulos, continuidade, análise de referência frame a frame, lettering a lettering e motion blur a motion blur no fps nativo, com curvas de câmera, contraste por glifo e QA no MP4 decodificado.",
  matches: matchesVideoFrameCraft,
  body: BODY,
};
