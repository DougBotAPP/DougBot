/**
 * The name of what the agent works on, as a task list names it: "Teste do dropdown de duração · zimstudio.app", not the
 * words the person typed ("testa o dropdown de duração"). Made in the panel at once and for free: the request's verb
 * becomes its noun, the polite words go, and the site of the tab beside the panel closes it (doug-0079, addendum
 * 2026-12-09).
 */

/** Verbs a request starts with, by their stem, and the noun the task takes (Portuguese and English). */
const NOUNS: [RegExp, string, "pt" | "en"][] = [
  [/^test(a|e|ar|ando)?$/i, "Teste", "pt"],
  [/^verific(a|ar|que)$/i, "Verificação", "pt"],
  [/^confer(e|ir)$/i, "Conferência", "pt"],
  [/^corrig(e|ir)|^consert(a|ar|e)$|^arrum(a|ar|e)$/i, "Correção", "pt"],
  [/^cri(a|ar|e)$/i, "Criação", "pt"],
  [/^analis(a|ar|e)$/i, "Análise", "pt"],
  [/^pesquis(a|ar|e)$|^procur(a|ar|e)$|^busc(a|ar|que)$/i, "Pesquisa", "pt"],
  [/^preench(e|er|a)$/i, "Preenchimento", "pt"],
  [/^compar(a|ar|e)$/i, "Comparação", "pt"],
  [/^resum(e|ir|a)$/i, "Resumo", "pt"],
  [/^l(ê|e|er|eia)$/i, "Leitura", "pt"],
  [/^revis(a|ar|e)$|^revej?a$/i, "Revisão", "pt"],
  [/^extra(i|ir|ia)$/i, "Extração", "pt"],
  [/^cadastr(a|ar|e)$/i, "Cadastro", "pt"],
  [/^atualiz(a|ar|e)$/i, "Atualização", "pt"],
  [/^tradu(z|zir|za)$/i, "Tradução", "pt"],
  [/^escrev(e|er|a)$/i, "Texto", "pt"],
  [/^audit(a|ar|e)$/i, "Auditoria", "pt"],
  [/^test$/i, "Test", "en"],
  [/^check$/i, "Check", "en"],
  [/^fix$/i, "Fix", "en"],
  [/^find|^search|^look$/i, "Search", "en"],
  [/^fill$/i, "Filling", "en"],
  [/^compare$/i, "Comparison", "en"],
  [/^summari[sz]e$/i, "Summary", "en"],
  [/^review$/i, "Review", "en"],
  [/^read$/i, "Reading", "en"],
];

/** Words before the request itself: "pode", "por favor", "você consegue", "can you", "please". */
const POLITE =
  /^(?:(?:ei|oi|hey|hi|doug|por favor|please|pf|pfv|agora|now|então|so|ok)[\s,!:]+|(?:você |vc |tu )?(?:pode|poderia|consegue|conseguiria|could|can|would) (?:you )?(?:me )?|(?:eu )?(?:quero|queria|preciso|gostaria) (?:que (?:você |vc )?)?|i (?:want|need) (?:you )?(?:to )?)/i;

/** Portuguese "de" + article: "do", "da", "dos", "das". */
const OF: Record<string, string> = { o: "do", a: "da", os: "dos", as: "das" };

const MAX = 60;

/** The request as a task's name, its site after a dot; empty words give back an empty name. */
export function taskTitle(
  request: string,
  opts: { host?: string | null; qa?: boolean; lang?: "pt" | "en" } = {},
): string {
  let words = request.split("\n").find((line) => line.trim()) ?? "";
  words = words
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[.!?…]+$/, "");
  for (let i = 0; i < 4; i++) {
    const next = words.replace(POLITE, "");
    if (next === words) break;
    words = next.trim();
  }
  let title = words;
  const m = /^(\S+)\s+(.*)$/.exec(words);
  // The panel's language first: "test" is a Portuguese stem too.
  const verb = m?.[1] ?? "";
  const lang = opts.lang ?? "pt";
  const found = m
    ? (NOUNS.find(([re, , l]) => l === lang && re.test(verb)) ?? NOUNS.find(([re]) => re.test(verb)))
    : undefined;
  if (m && found) {
    const [, noun, nounLang] = found;
    const rest = m[2] ?? "";
    const art = /^(o|a|os|as)\s+(.*)$/i.exec(rest);
    title =
      nounLang === "en"
        ? `${noun} of ${rest}`
        : art
          ? `${noun} ${OF[(art[1] ?? "").toLowerCase()]} ${art[2]}`
          : `${noun} de ${rest}`;
  } else if (opts.qa && words) {
    title = `${opts.lang === "en" ? "Test" : "Teste"}: ${words}`;
  }
  title = title ? title[0]?.toLocaleUpperCase() + title.slice(1) : "";
  if (title.length > MAX) title = `${title.slice(0, MAX).replace(/\s+\S*$/, "")}…`;
  const host = opts.host?.replace(/^www\./, "");
  return title && host && !title.toLowerCase().includes(host.toLowerCase()) ? `${title} · ${host}` : title;
}
