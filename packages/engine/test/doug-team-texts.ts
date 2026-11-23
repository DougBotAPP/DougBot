import { AGENT_FILES, SKILL_FILES } from "../src/doug-team/files.gen";
import { setDougTeamTexts } from "../src/doug-team/texts";

/*
 * The tests' Doug team texts (docs/adr/doug-0065-protected-house-material.md §5): the real ones are not in this
 * repository, so every test process starts with stand-ins made here, one per template and house skill, each its own
 * words (a template's names itself in capitals, as the real ones do). Loaded by the root `bunfig.toml`'s preload.
 */

const WORDS =
  "marca peça capa ritmo grade tom texto prazo cliente prova revisão entrega cor fonte foto corte trilha roteiro funil campanha verba lance público criativo teste relatório meta canal conta venda caixa margem fluxo rotina pauta estilo contraste respiro tipografia legenda gancho promessa oferta escala".split(
    " ",
  );

/** A text of `n` words picked by a generator seeded with `seed`: the same every run, different for every seed. */
function words(seed: string, n: number) {
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0;
    h = Math.imul(h ^ (h >>> 13), 3266489909) >>> 0;
    out.push(WORDS[h % WORDS.length] as string);
  }
  return out.join(" ");
}

const nameOf = (text: string) => /^name:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? "";

export const TEST_DOUG_TEAM_TEXTS = {
  agents: Object.fromEntries(
    Object.entries(AGENT_FILES).map(([handle, text]) => [
      handle,
      `# ${nameOf(text).toUpperCase()}\n\n${words(handle, 220)}.\n\n## Como trabalha\n${words(`${handle}:2`, 180)}.`,
    ]),
  ),
  skills: Object.fromEntries(
    Object.keys(SKILL_FILES).map((slug) => [
      slug,
      `# ${slug}\n\n${words(slug, 200)}.\n\n## Passos\n${words(`${slug}:2`, 160)}.`,
    ]),
  ),
};

setDougTeamTexts(TEST_DOUG_TEAM_TEXTS);
