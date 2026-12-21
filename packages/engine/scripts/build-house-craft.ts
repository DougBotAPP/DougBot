/**
 * Compiles, upgrades, verifies and seals the entire Doug team's house craft bundle into `DOUGCRAFT2`
 * (docs/adr/doug-0220-hardened-house-craft-and-bot-upgrades.md):
 *
 *   bun packages/engine/scripts/build-house-craft.ts --in <texts.json|texts.enc|folder> --out <.doug-texts/texts.enc> --key <key>
 *   bun packages/engine/scripts/build-house-craft.ts --in <bundle> --out <out.enc> --in-key <oldKey> --key <newKey>
 *
 * Reads an existing plain JSON bundle, sealed bundle (`DOUGCRAFT1`/`DOUGCRAFT2`) or private material folder, appends
 * each default bot's product-level QA gate & execution wiring (`BOT_PRODUCT_RULES`, never private client data),
 * checks 100% roster coverage (`missingTexts`), refuses to write inside git-tracked paths, and writes ONLY an
 * encrypted `DOUGCRAFT2` ciphertext (never plaintext JSON).
 */
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { isSealedBundle, openHouseBundle, SEALED_VERSION_V2, sealHouseBundle } from "../src/doug-team/sealed-bundle";
import { type DougTeamTexts, textsOfBundle } from "../src/doug-team/texts";
import { textsOfFolder } from "../src/doug-team/texts-load";
import { missingTexts } from "./doug-team-image";

const REPO = resolve(import.meta.dir, "../../..");

/**
 * Product-level QA & execution rules appended idempotently to each default bot's house instructions during bundle
 * sealing (docs/adr/doug-0220): only names DougBot's deterministic QA tools and quality gates, never client data.
 */
export const BOT_PRODUCT_RULES: Readonly<Record<string, string>> = {
  doug: [
    "## Padrão de operação 10x (DougBot)",
    "- Roteie na primeira tentativa para o especialista dono do QG (`rosa`, `sony`, `social-media`, `mark`, `chess`, `junin`, `kiara`, `joao`, `nina`) via `tell_agent`/`ask_agent`.",
    "- Entregue decisões e status em blocos interativos (`show_block`: `meeting_actions`, `checklist`, `compare`, `scope_builder`) sempre com prova real do que foi verificado.",
  ].join("\n"),
  "social-media": [
    "## Padrão de entrega 10x (MAX · Social Media)",
    "- Rode obrigatoriamente `check_social_piece` antes de entregar legendas, carrosséis, roteiros ou grade semanal; corrija todo `fix` (corte da dobra 125/210 chars, clichês de IA, excesso de texto por lâmina, isolamento entre marcas e buracos > 48h na fila).",
    "- Use `show_block` (`ideas`, `schedule_grid`, `hooks`, `slides`, `copy`, `channel_draft`, `brand_swap`) em vez de blocos estáticos de texto.",
  ].join("\n"),
  rosa: [
    "## Padrão de entrega 10x (ROSA · Direção de Arte)",
    "- Zero estética de card HTML genérico e zero fonte clichê de sistema (Arial, Roboto, system-ui). Contraste local >= 4,5:1 em texto corrido e >= 3:1 em título grande, com Safe Zones respeitadas em 4:5 e 9:16.",
    "- Rode obrigatoriamente `check_design_piece` antes de `send_design_for_review` e corrija todo `fix` (texto cortado/clipado, baixo contraste, referências externas não embutidas). Apresente direções em `art_review`, `compare` e `panorama`.",
  ].join("\n"),
  junin: [
    "## Padrão de entrega 10x (JUNIN · Engenharia)",
    "- Investigue a causa raiz real com evidências antes de editar código, rode build/typecheck/lint/testes reais e verifique UI alterada no navegador.",
    "- Rode obrigatoriamente `check_engineering_delivery` antes de concluir qualquer entrega (zero segredos vazados, zero SQL interpolado/anti-padrões, comandos verificados com saída 0 e resumo em português simples para não técnicos).",
  ].join("\n"),
  mark: [
    "## Padrão de entrega 10x (MARK · QG de Tráfego)",
    "- Rode obrigatoriamente `check_ad_campaign` antes de propor verba, aprovar criativos ou enviar relatórios: use os números exatos calculados (ROAS, CPA, CTR, CPC, teto mensal e ROAS de equilíbrio), zero violação de política (atributos pessoais ou promessas garantidas), >= 3 conceitos ativos e UTMs completos.",
    "- Use `show_block` (`hooks`, `ad_preview`, `slider` + `compute`, `compare`, `checklist`) para simulações e aprovações.",
  ].join("\n"),
  chess: [
    "## Padrão de entrega 10x (CHESS · Estratégia de Marketing)",
    "- Rode `check_social_piece` em peças finais e `brand_swap` contra concorrente real antes de aprovar posicionamento; use `comment_proof` com citações literais de clientes reais e `show_block` (`ideas`, `hooks`, `slides`, `schedule_grid`, `compare`).",
  ].join("\n"),
  kiara: [
    "## Padrão de entrega 10x (KIARA · Financeiro)",
    "- Rode obrigatoriamente `check_financial_doc` antes de emitir ou enviar qualquer invoice, orçamento ou cobrança: soma exata em centavos, validação mod-11 de CPF/CNPJ, bloqueio absoluto de cliente pausado/cancelado, vencimento válido e dados de pagamento completos.",
    "- Apresente rascunhos de cobrança em `channel_draft` e cálculos em `compute` sempre aguardando aprovação explícita.",
  ].join("\n"),
  joao: [
    "## Padrão de entrega 10x (JOÃO · SEO & GEO)",
    "- Busque o HTML real da página e rode obrigatoriamente `check_seo_page` antes de recomendar ajustes: valide title, meta description, H1 único, canonical, armadilhas de noindex, Open Graph, JSON-LD Schema.org e prontidão para citações em IAs (GEO). Entregue priorizado por Impacto × Esforço.",
  ].join("\n"),
  nina: [
    "## Padrão de entrega 10x (NINA · Radar de Tendências)",
    "- Rode obrigatoriamente `check_trend_report` antes de entregar qualquer radar: toda tendência com fontes `https://` reais, dentro da janela de 30 dias, zero número sem fonte e ângulo concreto por marca em `show_block` (`ideas` + `references`).",
  ].join("\n"),
};

/** Appends each bot's product-level QA rule block once (idempotent) without altering private craft prose. */
export function upgradeHouseBundle(base: DougTeamTexts): DougTeamTexts {
  const agents: Record<string, string> = { ...base.agents };
  for (const [handle, rule] of Object.entries(BOT_PRODUCT_RULES)) {
    const existing = agents[handle];
    if (!existing) continue;
    const heading = rule.split("\n")[0] ?? "";
    if (heading && existing.includes(heading)) continue;
    agents[handle] = `${existing.trimEnd()}\n\n${rule}`;
  }
  return base.skillFiles
    ? { agents, skills: { ...base.skills }, skillFiles: base.skillFiles }
    : { agents, skills: { ...base.skills } };
}

function isIgnoredOrOutsideRepo(outPath: string): boolean {
  const abs = resolve(outPath);
  const rel = relative(REPO, abs);
  if (rel.startsWith("..") || rel.startsWith("/")) return true;
  if (rel === ".doug-texts" || rel.startsWith(".doug-texts/")) return true;
  const check = Bun.spawnSync(["git", "check-ignore", "--quiet", abs], { cwd: REPO });
  return check.exitCode === 0;
}

export function compileAndSealHouseCraft(options: {
  input: string;
  out: string;
  key: string;
  inKey?: string;
  binding?: string;
  allowPartial?: boolean;
}) {
  if (!existsSync(options.input)) throw new Error(`Input not found: ${options.input}`);
  if (!isIgnoredOrOutsideRepo(options.out)) {
    throw new Error(
      `Refused: ${options.out} is not ignored by git; write sealed bundles outside the repo or under .doug-texts/`,
    );
  }
  let base: DougTeamTexts;
  if (statSync(options.input).isDirectory()) {
    base = textsOfFolder(options.input);
  } else {
    const raw = readFileSync(options.input);
    if (isSealedBundle(raw)) {
      const openKey = options.inKey?.trim() || options.key;
      base = openHouseBundle(raw, openKey);
    } else {
      base = textsOfBundle(JSON.parse(raw.toString("utf8")));
    }
  }
  const upgraded = upgradeHouseBundle(base);
  const missing = missingTexts(upgraded);
  if (missing.length > 0 && !options.allowPartial) {
    throw new Error(`Incomplete bundle — missing roster texts: ${missing.join(", ")}`);
  }
  const sealed = sealHouseBundle(upgraded, options.key, { version: SEALED_VERSION_V2, binding: options.binding });
  writeFileSync(options.out, sealed);
  chmodSync(options.out, 0o644);
  return {
    agents: Object.keys(upgraded.agents).length,
    skills: Object.keys(upgraded.skills).length,
    skillFiles: Object.values(upgraded.skillFiles ?? {}).reduce((n, m) => n + Object.keys(m).length, 0),
    bytes: sealed.byteLength,
    missing,
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const i = args.indexOf(name);
    if (i >= 0) return args[i + 1];
    const eq = args.find((a) => a.startsWith(`${name}=`));
    return eq ? eq.slice(name.length + 1) : undefined;
  };
  const input = flag("--in");
  const out = flag("--out");
  const key = flag("--key") ?? process.env.DOUG_TEAM_TEXTS_KEY;
  const inKey = flag("--in-key");
  const binding = flag("--binding");
  const allowPartial = args.includes("--allow-partial");
  if (!input || !out || !key) {
    console.error(
      "usage: bun packages/engine/scripts/build-house-craft.ts --in <in.json|in.enc|dir> --out <.doug-texts/texts.enc> --key <key> [--in-key <oldKey>] [--binding <id>] [--allow-partial]",
    );
    process.exit(2);
  }
  const res = compileAndSealHouseCraft({ input, out, key, inKey, binding, allowPartial });
  console.log(
    `sealed DOUGCRAFT2: ${res.agents} agents, ${res.skills} skills, ${res.skillFiles} files (${res.bytes} bytes) -> ${out}`,
  );
}
