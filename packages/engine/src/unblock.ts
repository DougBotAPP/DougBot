/**
 * Who can lift a colleague's block (docs/adr/doug-0235-loose-ends-read-in-code.md). An answer that comes back `Status:
 * blocked` or `partial` says in its `Unblock:` line what is missing. When that line opens with another agent as who
 * acts ("O Operador publica o arquivo"), or with a word only it can give ("OK da Rosa"), it is that agent's to hear, not
 * the person's to pass on. Strict on purpose: an agent named in passing, as who gains from it ("para o Operador
 * publicar") or whose name is a thing there ("a Copy aprovada") is nobody's cue, and the block goes to the person.
 */

/** An agent of the workspace, by the ways an answer names it. */
export interface Teammate {
  id: string;
  handle: string;
  name: string;
}

const UNFINISHED = /(?:^|\n)[ \t\r>*_-]*status[ \t\r*_]*:[ \t\r*_]*(?:partial|blocked)\b/i;
const STEP =
  /(?:^|\n)[ \t\r>*_-]*unblock[ \t\r*_]*:[ \t\r*_]*([\s\S]*?)(?=\n[ \t\r]*\n|\n[ \t\r>*_-]*(?:status|result|evidence)[ \t\r*_]*:|$)/i;

/** The step an unfinished answer says would unblock it; empty when it finished, or says none. */
export function unblockStep(answer: string): string {
  return UNFINISHED.test(answer) ? (STEP.exec(answer)?.[1]?.trim() ?? "") : "";
}

const NON_ASCII = /[\u0080-\uFFFF]/;

/** Lower case with no accents, one character for one: a position in it is the same in the text (composed, NFC). */
const fold = (text: string) =>
  (NON_ASCII.test(text)
    ? text.replace(/\P{ASCII}/gu, (c) => (/\p{L}/u.test(c) ? c.normalize("NFD").replace(/\p{M}/gu, "") || c : c))
    : text
  ).toLowerCase();

const ARTICLE = "(?:(?:o|a|the|el|la|le)\\s+)?(?:agente?\\s+)?";
/** "Peça ao Operador…", "Ask @ops…": the step is to ask it. */
const ASK_IT =
  "(?:peca|pedir|pede|pergunt\\w+|acion\\w+|cham\\w+|fal(?:e|ar) com|avis\\w+|ask|tell|have|get|pide|pregunta\\w*)\\b[^.;:\\n]{0,24}?";
/** "OK da Rosa", "Aprovação final do Operador": its word, or its part, is what is missing. */
const ITS_WORD =
  "(?:(?:o|a|um|uma|the|an?)\\s+)?(?:ok|aval|confirmacao|aprovacao|resposta|retorno|revisao|decisao|validacao|publicacao|entrega|envio|parecer|definicao|liberacao|approval|answer|reply|review|decision|confirmation|sign-off)\\b[^.;:,\\n]{0,16}?\\b(?:d[eoa]|from|by)\\s+(?:agente?\\s+)?";
/** After its name: it did its part already, or the name is a thing ("a Copy final", "o Design do banner"). */
const NOT_WHO_ACTS =
  /^(?:['’]s\b|\s+(?:ja|nao|already|has|had|did|d[eoa]s?|final|finais|nov[oa]s?|pront[oa]s?)\b|\s+\p{L}{3,}(?:ou|eu|iu|ad[oa]s?|id[oa]s?)(?![\p{L}]))/u;

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The agent whose act or word the step of `answer` waits on, among `agents`; null when it is a person's, or unclear. */
export function whoLifts(answer: string, agents: readonly Teammate[]): Teammate | null {
  const step = unblockStep(answer).normalize("NFC");
  if (!step) return null;
  const folded = fold(step);
  const opens = (name: string) =>
    new RegExp(`^[\\s"'“(*-]*(?:${ARTICLE}|${ASK_IT}|${ITS_WORD})(@?${escaped(name)})(?![\\p{L}\\p{N}_-])`, "u").exec(
      folded,
    );
  let best: { who: Teammate; at: number; size: number } | null = null;
  for (const who of agents) {
    const handle = fold(who.handle);
    const fullName = fold(who.name);
    const names = handle === fullName ? [handle] : [handle, fullName];
    for (const name of names) {
      if (name.length <= 1 || !folded.includes(name)) continue;
      const m = opens(name);
      const called = m?.[1];
      if (!m || !called) continue;
      const at = m.index + m[0].length - called.length;
      const byHandle = called.startsWith("@");
      // A name with no "@" is one only where it is written as a name.
      if (!byHandle && !/^\p{Lu}/u.test(step.slice(at))) continue;
      if (NOT_WHO_ACTS.test(folded.slice(at + called.length)) && !byHandle) continue;
      if (!best || at < best.at || (at === best.at && called.length > best.size))
        best = { who, at, size: called.length };
    }
  }
  return best?.who ?? null;
}

/** The teammates a notice says can lift the block it brings (`refs.unblock`), as "@handle". */
export function liftersIn(meta: Record<string, unknown> | null | undefined): string[] {
  const refs = (meta?.notice as { refs?: { unblock?: unknown } } | undefined)?.refs;
  return typeof refs?.unblock === "string" ? refs.unblock.split(", ").filter(Boolean) : [];
}

/**
 * Those of `lifters` the run told nothing: no `tell_agent` nor `ask_agent` call to them, whatever came of it (a refused
 * one gave its reason), and its reply doesn't open by calling them, which hands it on when it is posted.
 */
export function untoldLifters(
  lifters: readonly string[],
  calls: readonly { name: string; input: unknown }[],
  reply: string,
): string[] {
  if (lifters.length === 0) return [];
  const bare = (handle: unknown) =>
    String(handle ?? "")
      .trim()
      .replace(/^@/, "")
      .toLowerCase();
  const told = new Set<string>();
  for (const call of calls) {
    const wrapped = call.name === "use_tool" ? (call.input as { tool?: unknown; arguments?: unknown } | null) : null;
    const input = (wrapped ? wrapped.arguments : call.input) as { agent?: unknown } | null | undefined;
    const name = wrapped ? wrapped.tool : call.name;
    if (name === "tell_agent" || name === "ask_agent") told.add(bare(input?.agent));
  }
  const called = /^\W*@([a-z0-9_-]+)/i.exec(reply)?.[1];
  if (called) told.add(bare(called));
  return lifters.filter((x) => !told.has(bare(x)));
}

/** The one more turn of a run whose reply leaves to the person a block `mates` can lift, and that told none of them. */
export const unblockNudge = (mates: readonly string[]) => {
  const who = mates.join(", ");
  return `What came back waits on ${who}, not on the person, and you haven't told ${who} yet: your reply leaves it to them to pass on. Tell ${who} now with \`tell_agent\`: what is needed, for what this person asked, and who waits on it. Then end again in one line saying who has it. If only a person can do it after all, say that instead.`;
};
