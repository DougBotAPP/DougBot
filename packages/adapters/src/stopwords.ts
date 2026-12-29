/**
 * Words too common to say what a text is about, in Portuguese and English (3+ letters: the search ignores shorter
 * ones). The search index uses Postgres's `simple` configuration, which keeps every word, so a retrieval query drops
 * these itself: otherwise "que", "para" or "with" match nearly every document.
 */
// ponytail: pt and en only, the languages most messages are written in; add a list per language when one is needed.
const PT = `
abaixo acima agora ainda alguma algumas algum alguns ali além antes aos apenas após aquela aquelas aquele aqueles
aqui aquilo assim até cada coisa com como contra contudo cuja cujas cujo cujos dar das dela delas dele deles demais
depois desde dessa dessas desse desses desta destas deste destes deve devem dia dias diz dizer dois dos duas durante
ela elas ele eles então entre era eram essa essas esse esses esta estamos estas estava estavam este esteja estes
estou está estão eu fazer faz fez foi for foram fosse fui havia hoje isso isto já lhe lhes logo mais mas me mesma
mesmas mesmo mesmos meu meus minha minhas muita muitas muito muitos nada nas nem nenhum nessa nesse nesta neste
ninguém nos nossa nossas nosso nossos num numa não nós oi olá onde ora outra outras outro outros para pela pelas
pelo pelos pode podem poder por porque porém pois pra qual quais qualquer quando quanto quantos que quem sabe
se seja sejam sem sempre ser seu seus sim sobre sua suas são também tanto tão tem temos tenho ter teu teus tinha
toda todas todo todos tu tua tuas tudo têm uma umas uns vai vamos vem você vocês vos à às é
`;

const EN = `
about above after again against all also although among and another any anyone anything are around because been
before being below between both but can cannot could did does doing done down during each either else even ever
every few for from further get gets got had has have having hello her here hers herself him himself his how however
into its itself just let like made make many may maybe might more most much must myself need nor not now off once
one only other our ours ourselves out over own please same shall she should since some something still such than
thank thanks that the their theirs them themselves then there these they thing this those though through too under
until upon very was way well were what whatever when where whether which while who whom whose why will with within
without would yes yet you your yours yourself yourselves
`;

export const STOPWORDS: ReadonlySet<string> = new Set(`${PT} ${EN}`.split(/\s+/).filter(Boolean));

const WORD_RE = /[\p{L}\p{N}]{3,}/gu;
// Code points that can join a word or affect contextual lowercasing (Greek final sigma).
const SPLIT_BLOCKER_RE = /[\p{L}\p{N}\p{Cased}\p{Case_Ignorable}]/u;

/** The distinct words of 3+ letters or digits in `text`, lowercased, without stopwords, at most `max`. */
export function contentWords(text: string, max = 30): string[] {
  if (!(max > 0) || text.length < 3) return [];
  const limit = Number.isFinite(max) ? Math.floor(max) : Number.POSITIVE_INFINITY;
  if (limit <= 0) return [];

  const seen = new Set<string>();
  const out: string[] = [];
  const len = text.length;
  let pos = 0;
  let chunkSize = Number.isFinite(limit) ? Math.max(512, limit * 24) : len;

  while (pos < len) {
    let end = pos + chunkSize < len ? pos + chunkSize : len;
    if (end < len) {
      // Never start scanning on the low surrogate of a surrogate pair (e.g. astral letters).
      const lead = text.charCodeAt(end);
      if (lead >= 0xdc00 && lead <= 0xdfff && end > pos) {
        const prev = text.charCodeAt(end - 1);
        if (prev >= 0xd800 && prev <= 0xdbff) end--;
      }
      // Advance to a non-word, non-cased, non-case-ignorable boundary so chunk lowercasing matches full-string lowercasing.
      while (end < len) {
        const cp = text.codePointAt(end);
        if (cp === undefined) break;
        if (cp < 128) {
          end++;
          if (
            !(
              (cp >= 97 && cp <= 122) ||
              (cp >= 65 && cp <= 90) ||
              (cp >= 48 && cp <= 57) ||
              cp === 39 ||
              cp === 46 ||
              cp === 58 ||
              cp === 94 ||
              cp === 96
            )
          ) {
            break;
          }
        } else {
          const step = cp > 0xffff ? 2 : 1;
          const ch = text.slice(end, end + step);
          end += step;
          if (!SPLIT_BLOCKER_RE.test(ch)) break;
        }
      }
    }
    const slice = pos === 0 && end === len ? text : text.slice(pos, end);
    const matches = slice.toLowerCase().match(WORD_RE);
    if (matches) {
      for (let i = 0; i < matches.length; i++) {
        const word = matches[i];
        if (word !== undefined && !seen.has(word)) {
          seen.add(word);
          if (!STOPWORDS.has(word)) {
            out.push(word);
            if (out.length >= limit) return out;
          }
        }
      }
    }
    pos = end;
    chunkSize = Math.min(chunkSize * 2, len - pos);
  }

  return out;
}
