/**
 * The words a tool search reads, the same for a CLI session's `tool_search` (cli-session/tool-catalog.ts) and for
 * `find_tools` (directory.ts): a server writes its tools' names its own way and mostly in English, and people ask in
 * their language.
 */

/** Words that say nothing of which tool is meant: a description's "the" or "to" is in every tool's. */
const FILLER = new Set(
  "a an and are as at by do for from in into is it me my of on or our that the their this to tool tools us use using via we with you your o os as um uma uns umas de da do das dos e em no na nos nas para pra por com que se seu sua meu minha ao aos ferramenta ferramentas".split(
    " ",
  ),
);

/** A singular-ish stem, so "messages" finds "message", "queries" finds "query", "contatos" finds "contato" and "mensagens" finds "mensagem". */
const stem = (w: string) => {
  if (w.length <= 3) return w;
  if (w.endsWith("agens")) return `${w.slice(0, -2)}m`;
  if (w.endsWith("oes")) return `${w.slice(0, -3)}ao`;
  if (w.endsWith("ais")) return `${w.slice(0, -2)}l`;
  if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 4 && /(?:ch|sh|x|z)es$/.test(w)) return w.slice(0, -2);
  return w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w;
};

const plain = (text: string) =>
  text
    .replace(/\be-mail/gi, "email")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^\p{L}\p{N}]+/u);
function kept(text: string, splitCase: boolean) {
  // X as an app label, a qualified prefix or an explicit destination. Exclude formulas and dimensions.
  const x =
    /^\s*\+?x\s*$/i.test(text) ||
    (splitCase && /^x_\w+$/i.test(text)) ||
    /\b(?:in|on|from|no|do|pelo)\s+\+?X[?!.]?\s*$/.test(text);
  const out: string[] = x ? ["x"] : [];
  function add(raw: string) {
    const w = raw.toLowerCase();
    if (w.length > 1 && !FILLER.has(w)) out.push(stem(w));
  }
  for (const word of plain(text)) {
    add(word);
    if (splitCase && /[\p{Ll}\p{N}]\p{Lu}/u.test(word)) {
      for (const part of word.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2").split(" ")) add(part);
    }
  }
  return out;
}

/** The words of an app's name, as people write it: "GitHub" is one. */
export const labelWords = (text: string) => kept(text, false);

/** The words of a tool's name or of a sentence; a server's `getScheduledPosts` is its three, and itself. */
export const toolWords = (text: string) => kept(text, true);

/** Common PT-BR <-> EN synonyms so Portuguese searches reliably match English catalog tool names and descriptions. */
const QUERY_SYNONYMS: Record<string, readonly string[]> = {
  imagem: ["image", "images", "picture", "pictures", "photo", "photos"],
  foto: ["image", "images", "picture", "pictures", "photo", "photos"],
  navegador: ["browser"],
  aplicativo: ["app"],
  botao: ["button"],
  clicar: ["click"],
  clique: ["click"],
  captura: ["screenshot", "screenshots"],
  print: ["screenshot", "screenshots"],
  tela: ["screenshot", "screenshots", "screen"],
  arquivo: ["file", "files", "artifact", "document", "documents", "upload"],
  documento: ["document", "doc", "file", "artifact"],
  planilha: ["sheet", "spreadsheet", "table", "artifact"],
  linha: ["row", "line"],
  coluna: ["column"],
  aba: ["sheet", "tab"],
  pesquisar: ["search", "find", "web"],
  buscar: ["search", "find", "get", "web"],
  site: ["website", "web", "fetch", "page"],
  pagina: ["web", "fetch", "page", "pages"],
  enviar: ["send", "upload"],
  subir: ["upload"],
  anexar: ["attach", "attachment", "upload"],
  habilidade: ["skill", "skills"],
  memoria: ["memory"],
  estrategia: ["strategy", "strategies"],
  verba: ["strategy", "budget"],
  orcamento: ["strategy", "budget"],
  agenda: ["calendar", "meeting"],
  reuniao: ["meeting", "calendar", "event"],
  senha: ["vault", "secret", "key", "password", "login"],
  cofre: ["vault", "secret", "key", "password", "login"],
  chave: ["vault", "secret", "key", "password", "login"],
  token: ["vault", "secret", "key", "password", "login"],
  credencial: ["vault", "secret", "key", "password", "login"],
  login: ["vault", "secret", "key", "password", "login"],
  acesso: ["vault", "secret", "key", "password", "login", "permission", "access"],
  password: ["vault", "secret", "key", "password", "login"],
  // What people ask of their connected apps, whose tools are named in English.
  mensagem: ["message", "chat"],
  mencao: ["mention"],
  postagem: ["post"],
  conversa: ["conversation", "message", "chat", "thread"],
  canal: ["channel"],
  grupo: ["group", "conversation", "chat"],
  comentario: ["comment"],
  comentar: ["comment"],
  responder: ["reply", "send"],
  publicar: ["publish", "post", "create"],
  postar: ["publish", "post", "create"],
  publicacao: ["post", "media"],
  agendar: ["schedule", "create"],
  evento: ["event"],
  compromisso: ["event", "calendar"],
  tarefa: ["task", "issue", "card"],
  cartao: ["card"],
  quadro: ["board"],
  projeto: ["project"],
  contato: ["contact", "people"],
  cliente: ["customer", "contact", "client"],
  empresa: ["company", "account"],
  negocio: ["deal"],
  pessoa: ["user", "people", "member", "attendee"],
  usuario: ["user", "member"],
  equipe: ["team"],
  pasta: ["folder", "drive"],
  pedido: ["order", "request"],
  chamado: ["ticket"],
  equipamento: ["equipment", "asset"],
  pagamento: ["payment", "charge"],
  fatura: ["invoice"],
  cobranca: ["charge", "invoice", "payment"],
  anuncio: ["ad"],
  campanha: ["campaign", "broadcast"],
  relatorio: ["report", "analytics", "insight"],
  metrica: ["metric", "analytics", "insight"],
  seguidor: ["follower"],
  listar: ["list", "get"],
  ler: ["read", "get", "list", "fetch"],
  ver: ["get", "list", "read"],
  abrir: ["get", "open", "read"],
  achar: ["search", "find"],
  encontrar: ["search", "find"],
  procurar: ["search", "find"],
  criar: ["create", "add"],
  adicionar: ["add", "create", "append"],
  editar: ["edit", "update"],
  atualizar: ["update", "edit"],
  alterar: ["update", "edit"],
  mudar: ["update", "edit"],
  apagar: ["delete", "remove"],
  excluir: ["delete", "remove"],
  remover: ["remove", "delete"],
  mandar: ["send"],
  mover: ["move"],
  baixar: ["download", "get"],
  compartilhar: ["share", "permission"],
  anexo: ["attachment", "file"],
  copiar: ["copy", "duplicate"],
  duplicar: ["duplicate", "copy"],
  cancelar: ["cancel"],
  aprovar: ["approve"],
  verificar: ["verify", "check"],
  conferir: ["check", "get"],
  convidar: ["invite", "add", "attendee"],
  traduzir: ["translate", "translation"],
  traducao: ["translation", "translate"],
  clonar: ["clone"],
  trocar: ["update", "replace", "change"],
  gerar: ["generate", "create"],
  horario: ["time", "slot", "schedule"],
  livre: ["free", "available"],
  disponivel: ["available", "free"],
  lixeira: ["trash"],
  codigo: ["code"],
  dominio: ["domain"],
  endereco: ["address"],
  mapa: ["map"],
  rota: ["route"],
  musica: ["music", "track", "recording", "song"],
  som: ["sound", "audio"],
  efeito: ["effect"],
  sonoro: ["sound"],
  locucao: ["voiceover", "speech", "voice"],
  voz: ["voice", "speech"],
  voze: ["voice"],
  fundo: ["background"],
  legenda: ["caption", "subtitle"],
  miniatura: ["thumbnail"],
  personagem: ["character", "avatar"],
  tabela: ["table"],
  banco: ["database", "sql"],
  consulta: ["query"],
  consultar: ["query", "get"],
  saldo: ["balance", "credit", "usage"],
  conta: ["account"],
  credito: ["credit", "balance"],
  assinatura: ["subscription", "signature"],
  lembrete: ["reminder"],
  rascunho: ["draft"],
  modelo: ["template", "model"],
  etiqueta: ["label", "tag"],
  alcance: ["reach", "insight"],
  resultado: ["result", "insight", "analytics"],
  melhor: ["best"],
  hora: ["time"],
  recebido: ["received", "inbox"],
  apresentacao: ["presentation", "slide"],
  loja: ["shop", "store"],
  produto: ["product"],
  venda: ["sale", "order"],
  estoque: ["inventory", "stock"],
  repositorio: ["repository", "repo"],
  erro: ["error", "issue"],
  formulario: ["form"],
  resposta: ["reply", "response", "answer"],
  mail: ["email"],
  secao: ["section"],
  planejado: ["scheduled", "planned"],
  parecido: ["similar"],
  semelhante: ["similar"],
  aumentar: ["increase", "upscale"],
  estender: ["extend"],
  pausar: ["pause", "stop"],
  parar: ["stop", "pause"],
  restaurar: ["restore"],
  convite: ["invite", "invitation"],
  assinar: ["sign", "subscribe"],
  custo: ["cost", "price"],
  preco: ["price", "cost"],
  regra: ["rule"],
  lista: ["list"],
  historico: ["history", "log"],
  concluir: ["complete", "update", "finish"],
  participante: ["attendee", "participant", "member"],
  versao: ["version"],
  marca: ["brand"],
  configuracao: ["setting", "config"],
  todo: ["all"],
  texto: ["text"],
  entrada: ["inbox", "input"],
  trilha: ["track", "music", "recording"],
  narracao: ["voiceover", "speech", "voice"],
  carrossel: ["carousel"],
  supressao: ["suppression"],
  revisor: ["reviewer"],
  perfil: ["profile", "user"],
  palavra: ["word"],
  chamada: ["call"],
  ligacao: ["call"],
  // English words for what a server may call otherwise.
  web: ["website", "site"],
  website: ["web", "site"],
  meeting: ["event", "calendar"],
  music: ["track", "recording", "song"],
  song: ["track", "recording", "music"],
  dm: ["message", "conversation"],
  doc: ["documentation", "document"],
  remove: ["delete"],
  delete: ["remove", "trash"],
  share: ["permission"],
  find: ["search", "list"],
  search: ["find", "query"],
  correio: ["email", "mail"],
  marketing: ["campaign", "broadcast"],
};

/** Each pair counts once, even when both directions or several inflections appear in the dictionary. */
const synonyms = new Map<string, Set<string>>();
for (const [word, ways] of Object.entries(QUERY_SYNONYMS)) {
  for (const other of ways.map(stem)) {
    if (word === other) continue;
    for (const [from, to] of [
      [word, other],
      [other, word],
    ] as const) {
      const related = synonyms.get(from) ?? new Set<string>();
      related.add(to);
      synonyms.set(from, related);
    }
  }
}

/** How much of a word's worth one said in other words keeps. */
const OTHER_WORDS = 0.8;
// "ler" may find get/list, but "read" expresses the exact operation. Literal matches still win.
const CLOSEST = new Map([
  ["ler", "read"],
  ["listar", "list"],
  ["buscar", "search"],
  ["mensagem", "message"],
]);

/** Literal words and their direct translations only. A shared spelling prefix
 * helps rank search results but cannot justify a shortcut past discovery. */
export function translatedTerms(words: readonly string[]) {
  const terms = new Set(words);
  for (const word of words) {
    const closest = CLOSEST.get(word);
    if (closest) terms.add(closest);
    else for (const other of synonyms.get(word) ?? []) terms.add(other);
  }
  return terms;
}

const COGNATE = 0.6;
/** Letters two words start with alike to be one word in two languages or forms ("migração", "migration"). */
const COGNATE_LETTERS = 5;
const PREFIX_INDEX_MIN = 32;

const prefixCache = new WeakMap<ReadonlySet<string>, { size: number; groups: Map<string, string[]> }>();

function buildPrefixGroups(vocabulary: ReadonlySet<string>): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const word of vocabulary) {
    if (word.length < COGNATE_LETTERS) continue;
    const prefix = word.slice(0, COGNATE_LETTERS);
    const group = groups.get(prefix);
    if (group) group.push(word);
    else groups.set(prefix, [word]);
  }
  return groups;
}

function cachedPrefixGroups(vocabulary: ReadonlySet<string>): Map<string, string[]> {
  const hit = prefixCache.get(vocabulary);
  if (hit && hit.size === vocabulary.size) return hit.groups;
  const groups = buildPrefixGroups(vocabulary);
  prefixCache.set(vocabulary, { size: vocabulary.size, groups });
  return groups;
}

/** One catalog, many queries: only words with the same prefix can be cognates. */
export function catalogWords(vocabulary: ReadonlySet<string>) {
  const groups = vocabulary.size >= PREFIX_INDEX_MIN ? cachedPrefixGroups(vocabulary) : buildPrefixGroups(vocabulary);
  return (word: string) => variants(word, vocabulary, groups.get(word.slice(0, COGNATE_LETTERS)) ?? []);
}

/** A word of a query and the ones it may be in a tool's other language, each with the share of its worth. */
export function waysToSay(word: string, vocabulary: ReadonlySet<string>) {
  if (vocabulary.size >= PREFIX_INDEX_MIN && word.length >= COGNATE_LETTERS) {
    const groups = cachedPrefixGroups(vocabulary);
    return variants(word, vocabulary, groups.get(word.slice(0, COGNATE_LETTERS)) ?? []);
  }
  return variants(word, vocabulary, vocabulary);
}

function variants(word: string, vocabulary: ReadonlySet<string>, candidates: Iterable<string>) {
  const ways = [{ w: word, share: 1 }];
  const others = synonyms.get(word);
  if (others) {
    const closest = CLOSEST.get(word);
    for (const w of others) {
      if (vocabulary.has(w)) ways.push({ w, share: closest && w !== closest ? OTHER_WORDS / 2 : OTHER_WORDS });
    }
  }
  if (word.length >= COGNATE_LETTERS) {
    const start = word.slice(0, COGNATE_LETTERS);
    for (const w of candidates)
      if (w !== word && w.startsWith(start) && !others?.has(w)) ways.push({ w, share: COGNATE });
  }
  return ways;
}
