import { cutText, pgSafeText } from "@dougbot/tokens/text";

/** Shared parsing for approval cards, notifications and stored titles. Policy stays in the gateway. */
export const CODE_APPROVAL_TOOLS = new Set(["run_code", "run_skill_script", "run_as_admin"]);

export type HeldCommandKind = "merge" | "deploy" | "rollback" | "delete" | "publish" | "push" | "github";

const WS_RE = /\s+/g;
const BOLD_RE = /\*\*([^*\n]+)\*\*/g;
const UNDER_RE = /__([^_\n]+)__/g;
const CODE_RE = /`([^`\n]+)`/g;
const CLIP_TRAIL_RE = /[,:;.\-–—]+$/;
const TRAILING_PUNCT_RE = /[.!?]+$/;
const HELD_MERGE_RE = /^This is a merge\b/i;
const HELD_DEPLOY_RE = /^This is a deploy\b/i;
const HELD_ROLLBACK_RE = /^This is a rollout or a rollback\b/i;
const HELD_DELETE_RE = /^(?:This removes infrastructure|This deletes the remote branch|This push deletes )/i;
const HELD_PUBLISH_RE = /^This publishes a package, an image or a release\b/i;
const HELD_GITHUB_RE = /^This calls the GitHub API directly\b/i;
const HELD_PUSH_RE =
  /^(?:This is a mirror push|This push updates|This push goes to|This is a force push|This runs git push|git can't tell which branch|git can't tell this repository's default branch)\b/i;
const SERVER_DLP_RE = /^The workspace(?:'s DLP policy)? (?:requires|asks) a person\b/i;
const SAVED_KEY_RE = /^(?:Use saved key|Usar a chave) .+$/;
const USE_SKILL_RE = /^(?:Use the .+ skill|Usar a habilidade .+)$/;
const FIRST_SENTENCE_RE = /^(.+?[.!?])(?:\s+|$)/;
const URL_RE = /\s*https?:\/\/\S+/g;

export const normalizeSpace = (text: string) => pgSafeText(text).replace(WS_RE, " ").trim();

export function stripEmphasis(text: string): string {
  let out = text;
  if (out.includes("**")) out = out.replace(BOLD_RE, "$1");
  if (out.includes("__")) out = out.replace(UNDER_RE, "$1");
  if (out.includes("`")) out = out.replace(CODE_RE, "$1");
  return out;
}

const clipWords = (text: string, max: number) => {
  if (!(max >= 1)) return null;
  if (text.length <= max) return text;
  const cut = cutText(text, max - 1);
  const space = cut.lastIndexOf(" ");
  const base = (space > Math.floor(max / 2) ? cut.slice(0, space) : cut).trimEnd();
  return `${base.replace(CLIP_TRAIL_RE, "").trimEnd()}…`;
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

function matchesBareCodeTitle(clean: string): boolean {
  for (let i = 0; i < BARE_CODE_TITLES.length; i++) {
    if (BARE_CODE_TITLES[i]?.test(clean)) return true;
  }
  return false;
}

/** Whether `title` is empty or a bare technical "Run bash code" / "Rodar código python" runner phrase. */
export function isCodeApprovalTitle(title: string | null | undefined): boolean {
  if (!title) return true;
  const clean = normalizeSpace(stripEmphasis(title)).replace(TRAILING_PUNCT_RE, "").trim();
  if (!clean) return true;
  return matchesBareCodeTitle(clean);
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
  for (let i = 0; i < RUNNER_PREFIXES.length; i++) {
    const m = RUNNER_PREFIXES[i]?.exec(clean);
    if (m) {
      clean = clean.slice(m[0].length).trim();
      break;
    }
  }
  clean = clean.replace(TRAILING_PUNCT_RE, "").trim();
  if (!clean || matchesBareCodeTitle(clean)) return "";
  return upperFirst(clean);
}

/**
 * Classifies deterministic computer-held command reasons (`heldCommandReason` in `tools/gateway.ts` +
 * `command-policy.ts`) into semantic action kinds.
 */
export function heldCommandKind(why: string | null | undefined): HeldCommandKind | null {
  if (!why) return null;
  const clean = normalizeSpace(why);
  if (!clean) return null;
  if (HELD_MERGE_RE.test(clean)) return "merge";
  if (HELD_DEPLOY_RE.test(clean)) return "deploy";
  if (HELD_ROLLBACK_RE.test(clean)) return "rollback";
  if (HELD_DELETE_RE.test(clean)) return "delete";
  if (HELD_PUBLISH_RE.test(clean)) return "publish";
  if (HELD_GITHUB_RE.test(clean)) return "github";
  if (HELD_PUSH_RE.test(clean)) return "push";
  return null;
}

/** Whether `why` is server-generated policy/hold boilerplate rather than an agent's explanation. */
export function isServerApprovalBoilerplate(why: string | null | undefined): boolean {
  if (!why) return true;
  const clean = normalizeSpace(why);
  if (!clean) return true;
  if (SERVER_DLP_RE.test(clean)) return true;
  return heldCommandKind(clean) !== null;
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

const KNOWN_FALLBACK_TITLES: ReadonlySet<string> = new Set([
  ...Object.values(HELD_TITLES.en),
  ...Object.values(HELD_TITLES.pt),
  "Perform an action on the computer",
  "Executar uma ação no computador",
  "Perform an administrator action on the computer",
  "Executar uma ação de administrador no computador",
]);

export const isDefaultFallbackTitle = (title: string | null | undefined): boolean => {
  if (!title) return true;
  const clean = normalizeSpace(title);
  if (!clean) return true;
  if (KNOWN_FALLBACK_TITLES.has(clean)) return true;
  if (SAVED_KEY_RE.test(clean)) return true;
  if (USE_SKILL_RE.test(clean)) return true;
  const stripped = normalizeSpace(stripEmphasis(clean)).replace(TRAILING_PUNCT_RE, "").trim();
  return !stripped || matchesBareCodeTitle(stripped);
};

export const firstSentence = (words: string) => FIRST_SENTENCE_RE.exec(words)?.[1] ?? words;

const concreteTitle = (text: string, max: number) =>
  text.length >= 4 && !isCodeApprovalTitle(text) ? clipWords(text, max) : null;

/** For a supplied action or an existing title. Only the explanation has links stripped. */
export function actionFromTitle(value: unknown, max: number) {
  return typeof value === "string" && value ? concreteTitle(stripCodeRunnerPrefix(value), max) : null;
}

export function actionFromSentence(first: string, max: number) {
  const clean = stripCodeRunnerPrefix(first).replace(URL_RE, "").replace(WS_RE, " ").trim();
  return concreteTitle(clean, max);
}
