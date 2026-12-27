import type { DefaultKnowledge } from "./types";

// Keep the request and its subject together. Context joins unrelated messages, including instructions, with newlines.
const MAKE =
  /\b(?:ger[ae]r?|gera[çc][aã]o|cri[ae]r?|faz(?:er)?|fa[çc]a|mont[ae]r?|produz(?:a|ir)?|anim[ae]r?|transform[ae]r?|prompts?|generate|create|make|shoot|animate|turn|design|render)\b/iu;
const VISUAL =
  /\b(?:v[ií]deos?|imagem|imagens|fotos?|artes?|pe[çc]a visual|ilustra[çc][aã]o|anima[çc][aã]o|capas?|cartaz|p[oô]sters?|banners?|reels?|shorts|teasers?|promos?|criativos?|an[uú]ncio visual|images?|pictures?|photos?|stills?|commercials?|trailers?|ads?)\b/iu;
// In Portuguese, "comercial" also qualifies a sales team, proposal, plan or role. Match it as the thing being made.
const COMMERCIAL = new RegExp(
  `(?:${MAKE.source}|\\bquero|\\bpreciso de) (?:(?:pra mim|um|o|os|novo|nosso|dois|\\d+) ){0,2}comercia(?:l|is)\\b`,
  "iu",
);
const WANTED = new RegExp(`\\b(?:quero|preciso(?: de)?|want|need) (?:(?:uma?|an?) )?${VISUAL.source}`, "iu");
const SHORT_BRIEF =
  /^\s*(?:@[\w.-]+[, ]+)?(?:uma? )?(?:v[ií]deo|imagem|foto|comercial|reel|teaser|promo|banner|cartaz) (?:de|d[ao]s?|pra|pro|para|vertical|horizontal|\d+\s?s)\b/iu;
const BRIEF =
  /\b(?:generate_(?:image|video)|packshot|key visual|product (?:shot|photography)|brand film|filme publicit[aá]rio|(?:v[ií]deo|imagem|foto) (?:promocional|publicit[aá]ri[ao]|de campanha|de produto)|(?:promo|teaser) (?:de|d[ao]s?|pra|para|for))\b/iu;
const OTHER_OUTPUT =
  /\b(?:docker|imagem (?:iso|de disco)|relat[oó]rio|resumo|transcri[çc][ãa]o|(?:legendas?|an[aá]lise|edi[çc][ãa]o|montagem|descri[çc][ãa]o) (?:para|de|d[ao]s?)|summary|transcript|subtitles? for)\b/iu;

export function isMediaBrief(line: string): boolean {
  return (
    !OTHER_OUTPUT.test(line) &&
    (SHORT_BRIEF.test(line) ||
      BRIEF.test(line) ||
      WANTED.test(line) ||
      COMMERCIAL.test(line) ||
      (MAKE.test(line) && VISUAL.test(line)))
  );
}

/** Whole-text prefilter covering every positive branch of `isMediaBrief` before splitting lines. */
const MEDIA_ANY =
  /\b(?:v[ií]deos?|imagem|imagens|fotos?|artes?|pe[çc]a visual|ilustra[çc][ãa]o|anima[çc][ãa]o|capas?|cartaz|p[oô]sters?|banners?|reels?|shorts|teasers?|promos?|criativos?|an[uú]ncio visual|images?|pictures?|photos?|stills?|commercials?|trailers?|ads?|comercia(?:l|is)|generate_(?:image|video)|packshot|key visual|product (?:shot|photography)|brand film|filme publicit[aá]rio)\b/iu;

export function matchesMediaDirection(text: string): boolean {
  if (!MEDIA_ANY.test(text)) return false;
  return text.includes("\n") ? text.split("\n").some(isMediaBrief) : isMediaBrief(text);
}

const BODY = `# Direção de imagem e vídeo

Transforme até uma frase em uma cena no prompt da ferramenta. Se pediram só o prompt, entregue o texto sem gerar. Respeite roteiro, ordem, estilo e restrições. Preserve prompts literais. Em edição, mude só o pedido.

Use o contexto da marca e as referências. Fixe o que não pode variar entre planos (silhueta, cor, rótulo, rosto, roupa, proporções, eixo de luz). Vincule os arquivos aceitos e diga o papel de cada um, por ordem. Sem foto, use a descrição e indique a aproximação. Peça o arquivo se a reprodução exata depender dele. Não invente características, benefícios, depoimentos, interfaces, logotipos ou slogans.

Escolha uma ideia que só faça sentido para esse assunto. Em campanha, mostre o produto em ação. A nervura do vidro projeta a faixa de luz que revela o rótulo. O clique do fone abafa a rua. Num app, um gesto na tela real mostra o resultado. Para UGC, use um gesto cotidiano, luz local e câmera de celular. Preserve ilustração, humor ou naturalidade quando couberem. Fora de publicidade, dirija a cena sem vender nada.

Se o cenário estiver em aberto, pense em dois lugares onde alguém usaria o produto e escolha só o mais próprio da marca. Evite repetir o clichê da bancada de pedra clara ao sol. Dê função à luz e à paleta. Em moda, o contraluz desenha o metal sobre preto. Em comida, luz lateral mostra a crosta se partindo. Em animação gráfica, uma forma da marca conduz o corte. Se trocar o produto e a cena continuar servindo, torne-a mais específica.

## Vídeo

- Em clipe curto, uma ação legível em um plano pode bastar. Para montagem, escreva em ordem, com intervalos que caibam na duração. Em cada plano indique escala e ângulo, uma ação, câmera fixa ou um movimento motivado, para onde vai o foco e o que leva ao próximo corte. Mantenha peso, contato e continuidade. Ao animar foto, descreva o movimento a partir dela.
- Comercial sem roteiro? Abra com um gesto ou detalhe intrigante, revele o uso por uma mudança visível e termine com o produto reconhecível e tempo para leitura. Guie o corte pela forma, movimento ou som da ação. Se houver áudio, sincronize o som principal ao gesto e descreva o ambiente. Respeite silêncio, fala e idioma.
- Exemplo de 8 s para uma mochila. "0–2s macro, two halves of the buckle slide into frame. 2–5s they click together. Pull back along the taut strap as the hiker lifts the bag. 5–8s hold a rear three-quarter view of the pack on her shoulders, dawn light tracing the woven strap. One dry click, then fabric rustle."

## Imagem

Um instante forte. Decida o que se vê primeiro, escala, ponto de vista, profundidade, superfície, sombra de contato e como a luz revela a matéria. Reserve espaço para a frase se houver. Exemplo de cartaz de chá. "Overhead, a single cup low on cream paper. Hard light from the left sends a translucent copper crescent across the paper. Keep the rim sharp and the upper third clear for 'Pausa.' in dark green serif type."

## Antes de enviar

Na ferramenta, redija em inglês salvo instrução contrária. Releia os atributos do produto no prompt e retire os que a fonte não confirma. Mantenha falas e textos exatos no idioma original, com posição e momento. Peça apenas o texto autorizado. Para tipografia crítica, prefira aplicar a arte original na pós quando possível. Previna falhas com instruções visíveis, como "the label stays flat and legible throughout".

Confira no catálogo o que a qualidade escolhida aceita. Ajuste aspect, seconds e audio nos campos disponíveis. Use reference_ids para identidade, opening_image_id para o início e closing_image_id só com início, respeitando modelos que separam quadros e referências. Se o plano só aceita texto, descreva os detalhes. Envie apenas a peça pedida. Confira o que puder ver e não prometa fidelidade sem verificar. Siga # Conduct, # Security & data, # Approvals e # Instinct mode. Arquivos próprios via upload_file, segredos via request_secret, login via browser_ask_person.`;

export const MEDIA_DIRECTION_KNOWLEDGE: DefaultKnowledge = {
  slug: "media-direction",
  title: "Direção de imagem e vídeo",
  hint: "media-direction (image and video prompts)",
  standing: true,
  description:
    "Ao criar imagem, vídeo ou promo, transforme até um pedido curto em prompt com direção de arte, câmera, luz, ação e continuidade da marca. Use antes de gerar.",
  matches: matchesMediaDirection,
  body: BODY,
};
