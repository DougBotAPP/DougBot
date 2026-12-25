import { cutText, pgSafeText } from "@dougbot/tokens/text";

/** Shared parsing for approval cards, notifications and stored titles. Policy stays in the gateway. */
export const CODE_APPROVAL_TOOLS = new Set(["run_code", "run_skill_script", "run_as_admin"]);

export type HeldCommandKind = "merge" | "deploy" | "rollback" | "delete" | "publish" | "push" | "github";

export const normalizeSpace = (text: string) => pgSafeText(text).replace(/\s+/g, " ").trim();

export const stripEmphasis = (text: string) =>
  text
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1");

const clipWords = (text: string, max: number) => {
  if (!(max >= 1)) return null;
  if (text.length <= max) return text;
  const cut = cutText(text, max - 1);
  const space = cut.lastIndexOf(" ");
  const base = (space > Math.floor(max / 2) ? cut.slice(0, space) : cut).trimEnd();
  return `${base.replace(/[,:;.\-–—]+$/, "").trimEnd()}…`;
};

/** An agent's own title, never a translated line: those change case by language (`capitalize`, client/lib/format). */
const upperFirst = (text: string) => (text ? text.charAt(0).toLocaleUpperCase() + text.slice(1) : "");

const BARE_CODE_TITLES: readonly RegExp[] = [
  // English: "Run bash code", "Run python code with KEY", "Execute a shell script", "Run script x of the skill y"
  /^(?:run|execute)\s+(?:a\s+|an\s+|the\s+)?(?:(?:bash|python|node(?:\.js)?|shell|sh|js|javascript|ts|typescript)\s+)?(?:code|script|scripts|command|commands)(?:\s+(?:of|from)\s+(?:the\s+)?skill\s+\S+|\s+with\s+.+|\s+in\s+(?:bash|python|node(?:\.js)?|shell))?\s*$/i,
  /^(?:run|execute)\s+(?:the\s+)?script\s+.+\s+of\s+(?:the\s+)?skill\s+.+$/i,
  /^(?:run|execute)\s+as\s+administrator(?:\s+on\s+(?:the\s+)?computer)?\s*$/i,
  // Portuguese: "Rodar código bash", "Executar código python com KEY", "Rodar o script x da habilidade y"
  /^(?:rodar|executar)\s+(?:um\s+|uma\s+|o\s+|a\s+)?(?:c[oó]digo|script|scripts|comando|comandos)(?:\s+(?:de\s+|em\s+)?(?:bash|python|node(?:\.js)?|shell|sh|js|javascript|ts|typescript))?(?:\s+da\s+habilidade\s+\S+|\s+com\s+.+|\s+no\s+computador)?\s*$/i,
  /^(?:rodar|executar)\s+(?:o\s+)?script\s+.+\s+da\s+habilidade\s+.+$/i,
  /^(?:rodar|executar)\s+como\s+administrador\s*$/i,
  // Spanish fallback for legacy/translated strings
  /^ejecutar\s+(?:c[oó]digo|el\s+script)(?:\s+(?:de\s+)?(?:bash|python|node(?:\.js)?|shell)|\s+.+\s+de\s+la\s+habilidad\s+.+)?\s*$/i,
];

/** Whether `title` is empty or a bare technical "Run bash code" / "Rodar código python" runner phrase. */
export function isCodeApprovalTitle(title: string | null | undefined): boolean {
  const clean = normalizeSpace(stripEmphasis(title ?? ""))
    .replace(/[.!?]+$/, "")
    .trim();
  if (!clean) return true;
  return BARE_CODE_TITLES.some((re) => re.test(clean));
}

const RUNNER_PREFIXES: readonly RegExp[] = [
  // Portuguese: "Rodar código bash para ...", "Executar o script foo.py da habilidade bar para ..."
  /^(?:para\s+|pra\s+)?(?:rodar|executar)\s+(?:um\s+|uma\s+|o\s+|a\s+)?(?:c[oó]digo|script|comando)(?:\s+(?:de\s+|em\s+)?(?:bash|python|node(?:\.js)?|shell|sh|js|javascript|ts|typescript))?(?:\s+\S+\s+da\s+habilidade\s+\S+|\s+da\s+habilidade\s+\S+)?(?:\s+como\s+administrador)?\s*(?:para|pra|que\s+vai|que|[:—–-])\s+/i,
  /^(?:para\s+|pra\s+)?(?:rodar|executar)\s+como\s+administrador\s*(?:para|pra|que\s+vai|que|[:—–-])\s+/i,
  // English: "Run bash code to ...", "Run script x of the skill y to ...", "Execute python script: ..."
  /^(?:to\s+)?(?:run|execute)\s+(?:a\s+|an\s+|the\s+)?(?:(?:bash|python|node(?:\.js)?|shell|sh|js|javascript|ts|typescript)\s+)?(?:code|script|command)(?:\s+\S+\s+of\s+(?:the\s+)?skill\s+\S+|\s+(?:of|from)\s+(?:the\s+)?skill\s+\S+)?(?:\s+as\s+administrator)?\s*(?:to|in\s+order\s+to|that\s+will|[:—–-])\s+/i,
  /^(?:to\s+)?(?:run|execute)\s+as\s+administrator\s*(?:to|in\s+order\s+to|[:—–-])\s+/i,
];

/**
 * Strips leading runner boilerplate ("Rodar código bash para ...", "Run python script to ...") so only the
 * concrete action remains, and rejects bare code phrases.
 */
export function stripCodeRunnerPrefix(text: string): string {
  let clean = normalizeSpace(stripEmphasis(text));
  for (const re of RUNNER_PREFIXES) {
    if (re.test(clean)) {
      clean = clean.replace(re, "").trim();
      break;
    }
  }
  clean = clean.replace(/[.!?]+$/, "").trim();
  if (!clean || isCodeApprovalTitle(clean)) return "";
  return upperFirst(clean);
}

/**
 * Classifies deterministic computer-held command reasons (`heldCommandReason` in `tools/gateway.ts` +
 * `command-policy.ts`) into semantic action kinds.
 */
export function heldCommandKind(why: string | null | undefined): HeldCommandKind | null {
  const clean = normalizeSpace(why ?? "");
  if (!clean) return null;
  if (/^This is a merge\b/i.test(clean)) return "merge";
  if (/^This is a deploy\b/i.test(clean)) return "deploy";
  if (/^This is a rollout or a rollback\b/i.test(clean)) return "rollback";
  if (/^(?:This removes infrastructure|This deletes the remote branch|This push deletes )/i.test(clean))
    return "delete";
  if (/^This publishes a package, an image or a release\b/i.test(clean)) return "publish";
  if (/^This calls the GitHub API directly\b/i.test(clean)) return "github";
  if (
    /^(?:This is a mirror push|This push updates|This push goes to|This is a force push|This runs git push|git can't tell which branch|git can't tell this repository's default branch)\b/i.test(
      clean,
    )
  ) {
    return "push";
  }
  return null;
}

/** Whether `why` is server-generated policy/hold boilerplate rather than an agent's explanation. */
export function isServerApprovalBoilerplate(why: string | null | undefined): boolean {
  const clean = normalizeSpace(why ?? "");
  if (!clean) return true;
  if (/^The workspace(?:'s DLP policy)? (?:requires|asks) a person\b/i.test(clean)) return true;
  if (heldCommandKind(clean) !== null) return true;
  return false;
}

export const HELD_TITLES: Record<"en" | "pt", Record<HeldCommandKind, string>> = {
  en: {
    merge: "Make a merge",
    deploy: "Make a deploy",
    rollback: "Roll back a deploy",
    delete: "Remove infrastructure",
    publish: "Publish a release",
    push: "Push changes to the repository",
    github: "Update GitHub directly",
  },
  pt: {
    merge: "Fazer um merge",
    deploy: "Fazer um deploy",
    rollback: "Voltar uma versão",
    delete: "Remover infraestrutura",
    publish: "Publicar uma versão",
    push: "Enviar alterações ao repositório",
    github: "Atualizar o GitHub diretamente",
  },
};

const KNOWN_FALLBACK_TITLES = [
  ...Object.values(HELD_TITLES.en),
  ...Object.values(HELD_TITLES.pt),
  "Perform an action on the computer",
  "Executar uma ação no computador",
  "Perform an administrator action on the computer",
  "Executar uma ação de administrador no computador",
];

export const isDefaultFallbackTitle = (title: string | null | undefined): boolean => {
  if (isCodeApprovalTitle(title)) return true;
  const clean = normalizeSpace(title ?? "");
  if (KNOWN_FALLBACK_TITLES.includes(clean)) return true;
  if (/^(?:Use saved key|Usar a chave) .+$/.test(clean)) return true;
  if (/^(?:Use the .+ skill|Usar a habilidade .+)$/.test(clean)) return true;
  return false;
};

export const firstSentence = (words: string) => /^(.+?[.!?])(?:\s+|$)/.exec(words)?.[1] ?? words;

const concreteTitle = (text: string, max: number) =>
  text.length >= 4 && !isCodeApprovalTitle(text) ? clipWords(text, max) : null;

/** For a supplied action or an existing title. Only the explanation has links stripped. */
export function actionFromTitle(value: unknown, max: number) {
  return typeof value === "string" && value ? concreteTitle(stripCodeRunnerPrefix(value), max) : null;
}

export function actionFromSentence(first: string, max: number) {
  const clean = stripCodeRunnerPrefix(first)
    .replace(/\s*https?:\/\/\S+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return concreteTitle(clean, max);
}
