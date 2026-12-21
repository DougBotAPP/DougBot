import { CliError } from "./errors";

/** The command line: `doug <command> <words…> --flags`, every flag under its Portuguese and its English name. */

const VALUES = {
  project: ["projeto", "project", "p"],
  ai: ["ia", "ai"],
  model: ["modelo", "model", "m"],
  agent: ["agente", "agent", "a"],
  file: ["arquivo", "file", "f"],
  title: ["titulo", "title"],
  server: ["servidor", "server"],
  lang: ["lang"],
  runner: ["runner"],
  runtime: ["runtime"],
} as const;

const SWITCHES = {
  yes: ["sim", "yes", "y"],
  noWait: ["sem-esperar", "no-wait"],
  json: ["json"],
  draft: ["rascunho", "draft"],
  token: ["token"],
  closed: ["encerrados", "closed"],
  help: ["ajuda", "help", "h"],
  version: ["versao", "version", "v"],
} as const;

/** `--wait` alone waits as long as it takes on a terminal; `--wait=600` waits that many seconds. */
const WAIT = ["esperar", "wait"];

/** A command's other names. */
const COMMANDS: Record<string, string> = {
  entrar: "login",
  sair: "logout",
  pedir: "dev",
  situacao: "status",
  mudancas: "diff",
  comecar: "start",
  aplicar: "apply",
  lista: "list",
  ls: "list",
  agentes: "agents",
  projetos: "projects",
  atualizar: "update",
  remover: "uninstall",
  ajuda: "help",
};

export interface Args {
  command: string;
  words: string[];
  values: Partial<Record<keyof typeof VALUES, string>>;
  on: Partial<Record<keyof typeof SWITCHES, true>>;
  wait: number | true | undefined;
}

const find = <T extends Record<string, readonly string[]>>(table: T, name: string) =>
  (Object.keys(table) as (keyof T)[]).find((key) => table[key]?.includes(name));

export function parseArgs(argv: string[]): Args {
  const args: Args = { command: "", words: [], values: {}, on: {}, wait: undefined };
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--") {
      words.push(...argv.slice(i + 1));
      break;
    }
    const match = /^(--?)([a-z][a-z-]*)(?:=(.*))?$/s.exec(arg);
    if (!match) {
      words.push(arg);
      continue;
    }
    const [, , name = "", given] = match;
    if (WAIT.includes(name)) {
      const seconds = Number(given);
      if (given !== undefined && !(Number.isInteger(seconds) && seconds >= 0))
        throw new CliError("cli.bad_flag", arg, undefined, 2);
      args.wait = given === undefined ? true : seconds;
      continue;
    }
    const value = find(VALUES, name);
    if (value) {
      const next = given ?? argv[++i];
      if (next === undefined || next === "") throw new CliError("cli.flag_value", `--${name}`, undefined, 2);
      args.values[value] = next;
      continue;
    }
    const flag = find(SWITCHES, name);
    if (!flag || given !== undefined) throw new CliError("cli.bad_flag", arg, undefined, 2);
    args.on[flag] = true;
  }
  const first = words.shift() ?? "";
  args.command = COMMANDS[first.toLowerCase()] ?? first;
  args.words = words;
  return args;
}
