/**
 * The name of what the agent works on, as a task list names it: "Teste do dropdown de duração · zimstudio.app", not the
 * words the person typed ("testa o dropdown de duração"). Made in the panel at once and for free: the request's verb
 * becomes its noun, the polite words go, and the site of the tab beside the panel closes it (doug-0079, addendum
 * 2026-12-09).
 */

/** Verbs a request starts with, by their lowercase inflections, and the noun the task takes (Portuguese). */
const PT_VERBS = new Map<string, string>([
  ["test", "Teste"],
  ["testa", "Teste"],
  ["teste", "Teste"],
  ["testar", "Teste"],
  ["testando", "Teste"],
  ["verifica", "Verificação"],
  ["verificar", "Verificação"],
  ["verificque", "Verificação"],
  ["confere", "Conferência"],
  ["conferir", "Conferência"],
  ["corrige", "Correção"],
  ["corrigir", "Correção"],
  ["conserta", "Correção"],
  ["consertar", "Correção"],
  ["conserte", "Correção"],
  ["arruma", "Correção"],
  ["arrumar", "Correção"],
  ["arrume", "Correção"],
  ["cria", "Criação"],
  ["criar", "Criação"],
  ["crie", "Criação"],
  ["analisa", "Análise"],
  ["analisar", "Análise"],
  ["analise", "Análise"],
  ["pesquisa", "Pesquisa"],
  ["pesquisar", "Pesquisa"],
  ["pesquise", "Pesquisa"],
  ["procura", "Pesquisa"],
  ["procurar", "Pesquisa"],
  ["procure", "Pesquisa"],
  ["busca", "Pesquisa"],
  ["buscar", "Pesquisa"],
  ["buscque", "Pesquisa"],
  ["preenche", "Preenchimento"],
  ["preencher", "Preenchimento"],
  ["preencha", "Preenchimento"],
  ["compara", "Comparação"],
  ["comparar", "Comparação"],
  ["compare", "Comparação"],
  ["resume", "Resumo"],
  ["resumir", "Resumo"],
  ["resuma", "Resumo"],
  ["lê", "Leitura"],
  ["le", "Leitura"],
  ["ler", "Leitura"],
  ["leia", "Leitura"],
  ["revisa", "Revisão"],
  ["revisar", "Revisão"],
  ["revise", "Revisão"],
  ["revea", "Revisão"],
  ["reveja", "Revisão"],
  ["extrai", "Extração"],
  ["extrair", "Extração"],
  ["extraia", "Extração"],
  ["cadastra", "Cadastro"],
  ["cadastrar", "Cadastro"],
  ["cadastre", "Cadastro"],
  ["atualiza", "Atualização"],
  ["atualizar", "Atualização"],
  ["atualize", "Atualização"],
  ["traduz", "Tradução"],
  ["traduzir", "Tradução"],
  ["traduza", "Tradução"],
  ["escreve", "Texto"],
  ["escrever", "Texto"],
  ["escreva", "Texto"],
  ["audita", "Auditoria"],
  ["auditar", "Auditoria"],
  ["audite", "Auditoria"],
]);

/** Verbs a request starts with, by their lowercase inflections, and the noun the task takes (English). */
const EN_VERBS = new Map<string, string>([
  ["test", "Test"],
  ["check", "Check"],
  ["fix", "Fix"],
  ["find", "Search"],
  ["search", "Search"],
  ["look", "Search"],
  ["fill", "Filling"],
  ["compare", "Comparison"],
  ["summarize", "Summary"],
  ["summarise", "Summary"],
  ["review", "Review"],
  ["read", "Reading"],
]);

/** Words before the request itself: "pode", "por favor", "você consegue", "can you", "please". */
const POLITE =
  /^(?:(?:ei|oi|hey|hi|doug|por favor|please|pf|pfv|agora|now|então|so|ok)[\s,!:]+|(?:você |vc |tu )?(?:pode|poderia|consegue|conseguiria|could|can|would) (?:you )?(?:me )?|(?:eu )?(?:quero|queria|preciso|gostaria) (?:que (?:você |vc )?)?|i (?:want|need) (?:you )?(?:to )?)/i;

/** Portuguese "de" + article: "do", "da", "dos", "das". */
const OF: Record<string, string> = { o: "do", a: "da", os: "dos", as: "das" };

const WHITESPACE = /\s+/g;
const COLLAPSE_NEEDED = / {2,}|[^\S ]/;
const TRAILING_PUNCT = /[.!?…]+$/;
const CUT_WORD = /\s+\S*$/;

const MAX = 60;

function firstNonEmptyLine(request: string): string {
  let start = 0;
  while (start < request.length) {
    const end = request.indexOf("\n", start);
    const trimmed = (end === -1 ? request.slice(start) : request.slice(start, end)).trim();
    if (trimmed) return trimmed;
    if (end === -1) break;
    start = end + 1;
  }
  return "";
}

function lookupPt(lower: string): string | undefined {
  const exact = PT_VERBS.get(lower);
  if (exact) return exact;
  if (lower.startsWith("corrige") || lower.startsWith("corrigir")) return "Correção";
  return undefined;
}

function lookupEn(lower: string): string | undefined {
  const exact = EN_VERBS.get(lower);
  if (exact) return exact;
  if (lower.startsWith("find") || lower.startsWith("search")) return "Search";
  return undefined;
}

/** The request as a task's name, its site after a dot; empty words give back an empty name. */
export function taskTitle(
  request: string,
  opts: { host?: string | null; qa?: boolean; lang?: "pt" | "en" } = {},
): string {
  let words = firstNonEmptyLine(request);
  if (!words) return "";
  if (COLLAPSE_NEEDED.test(words)) words = words.replace(WHITESPACE, " ");
  const last = words.charCodeAt(words.length - 1);
  if (last === 46 || last === 33 || last === 63 || last === 8230) {
    words = words.replace(TRAILING_PUNCT, "");
  }
  for (let i = 0; i < 4; i++) {
    const next = words.replace(POLITE, "");
    if (next === words) break;
    words = next.trim();
  }
  let title = words;
  const sp = words.indexOf(" ");
  if (sp > 0) {
    // The panel's language first: "test" and "compare" are stems in both languages.
    const verb = words.slice(0, sp).toLowerCase();
    const lang = opts.lang ?? "pt";
    let noun: string | undefined;
    let nounLang: "pt" | "en" = lang;
    if (lang === "en") {
      noun = lookupEn(verb);
      if (!noun) {
        noun = lookupPt(verb);
        nounLang = "pt";
      }
    } else {
      noun = lookupPt(verb);
      if (!noun) {
        noun = lookupEn(verb);
        nounLang = "en";
      }
    }
    if (noun) {
      const rest = words.slice(sp + 1);
      if (nounLang === "en") {
        title = `${noun} of ${rest}`;
      } else {
        const artSp = rest.indexOf(" ");
        const contracted = artSp === 1 || artSp === 2 ? OF[rest.slice(0, artSp).toLowerCase()] : undefined;
        title = contracted ? `${noun} ${contracted} ${rest.slice(artSp + 1)}` : `${noun} de ${rest}`;
      }
    } else if (opts.qa && words) {
      title = `${opts.lang === "en" ? "Test" : "Teste"}: ${words}`;
    }
  } else if (opts.qa && words) {
    title = `${opts.lang === "en" ? "Test" : "Teste"}: ${words}`;
  }
  if (title) {
    const c0 = title.charCodeAt(0);
    if (c0 >= 97 && c0 <= 122) {
      title = String.fromCharCode(c0 - 32) + title.slice(1);
    } else if (c0 < 65 || c0 > 90) {
      title = title[0]?.toLocaleUpperCase() + title.slice(1);
    }
  }
  if (title.length > MAX) title = `${title.slice(0, MAX).replace(CUT_WORD, "")}…`;
  const rawHost = opts.host;
  const host = rawHost ? (rawHost.startsWith("www.") ? rawHost.slice(4) : rawHost) : rawHost;
  return title && host && !title.toLowerCase().includes(host.toLowerCase()) ? `${title} · ${host}` : title;
}
