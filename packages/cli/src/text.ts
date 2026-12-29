export type Lang = "pt" | "en";

/** "pt", "pt-BR" or "pt_BR" is Portuguese, "en" or "en-US" English; null for anything else. */
function parseLang(value: string): Lang | null {
  const match = /^(pt|en)(?:[-_][a-z]{2})?$/i.exec(value.trim());
  return match ? (match[1]?.toLowerCase() as Lang) : null;
}

/** POSIX locale lookup (LC_ALL, LC_MESSAGES, LANG), matching `@dougbot/setup` without importing its wizard strings. */
function localeLang(env: Record<string, string | undefined>): Lang {
  const locale = env.LC_ALL || env.LC_MESSAGES || env.LANG || "";
  return /^$|^(C|POSIX)(\..*)?$/.test(locale) || /^pt/i.test(locale) ? "pt" : "en";
}

/**
 * The command's words, Brazilian Portuguese and English, chosen as the installer chooses them: `--lang`, DOUGBOT_LANG,
 * then the computer's locale. A test holds that every refusal of the DEV area has words here (`errors`).
 */

const en = {
  yes: "Yes",
  no: "No",
  yesKey: "y",
  canceled: "Canceled",
  stopped: "Stopped",
  answerNeeded: "An answer is needed.",

  usage: `Usage: doug <command>

  doug dev "fix the login"      ask an agent for a change in this folder's project
  doug status [id]              where the request stands
  doug diff [id]                what changed
  doug pr [id]                  open the pull request on GitHub
  doug apply [id]               bring the work into your folder
  doug start [id]               start a request whose plan is ready
  doug list                     your open requests
  doug agents                   who can program, and on which computer
  doug projects                 the projects an agent reaches here

  doug login | logout           connect this computer to your DougBot
  doug skill                    teach Claude Code and Codex to use doug
  doug update | uninstall

With no id, a command is about this folder's latest request.

Options
  --project <folder|owner/name>   another project (default: this folder)
  --agent <handle>                who does it
  --ai <name>                     claude, codex, cursor, opencode, grok, gemini, devin, api
  --model <id>                    a model of that AI
  --yes, -y                       start without asking about the plan
  --no-wait                       ask and leave
  --wait[=seconds]                wait for the agent to stop
  --file <path>                   doug diff: one file alone
  --draft                         doug pr: open it as a draft
  --server <address>              doug login: your DougBot's address
  --token                         doug login: read a personal token from the input
  --json                          answer in JSON`,

  intro: "code from the terminal",
  signing: "Allow it in your browser",
  opened: "The page opened in your browser. If it didn't, open:",
  openIt: "Open this address in your browser:",
  paste: "On another computer? Paste here the address the browser ended on.",
  badPaste: "That isn't the address of this sign-in. Paste the whole address, from http://127.0.0.1.",
  pageDone: "All set",
  pageDoneText: "Go back to the terminal.",
  pageRefused: "Not connected",
  pageRefusedText: "Nothing changed. Go back to the terminal to try again.",
  signedIn: "Connected to {workspace} as {person}",
  signedOut: "This computer is out of {server}.",
  notSignedIn: "This computer wasn't connected.",
  tokenPrompt: "Paste the personal token",
  next: 'Now, in a project\'s folder: doug dev "what you want to change"',

  pickAgent: "Who does it?",
  here: "this computer",
  offline: "offline",
  ready: "ready",
  reasons: {
    no_computer: "has no computer",
    computer_offline: "its computer is offline",
    exec_off: "commands are off on its computer",
    runner_outdated: "its computer needs DougBot's update",
    not_in_audience: "doesn't answer you",
  } as Record<string, string>,
  noAgents: "No agent here programs yet. Give one a computer in DougBot.",
  allowTitle: "Let {agent} work in this folder?",
  allowText: ["{folder}", "{agent} works in a copy of the project. Your files change only when you bring the work in."],
  allowAsk: "Allow",
  allowed: "{agent} can work in {folder}",
  allowing: "Telling the computer",
  loose: "{count} changed files with no commit stay out of the copy.",
  looseOne: "1 changed file with no commit stays out of the copy.",
  fromGitHub: "{agent} works on {computer}, so the project comes from GitHub ({repo}). What you didn't push stays out.",

  asked: "Request sent to {agent}",
  planning: "{agent} is reading the project",
  preparing: "{agent} is preparing the copy",
  working: "{agent} is working",
  plan: "The plan",
  startAsk: "Start?",
  startTitle: "{agent} wrote the plan",
  started: "Started",
  follow: "Follow and answer from your phone too:",
  later: "To start it later: doug start {id}",
  states: {
    planning: "reading the project",
    plan_ready: "plan ready, waiting for your yes",
    preparing: "preparing the copy",
    working: "working",
    needs_you: "waiting for you in DougBot",
    paused: "paused",
    failed: "failed",
    idle: "stopped",
    delivered: "delivered",
    done: "done",
    canceled: "canceled",
  } as Record<string, string>,
  question: "The question",
  files: "{count} files changed",
  filesOne: "1 file changed",
  noFiles: "No file changed yet",
  moreFiles: "and {count} more",
  inYourFolder: "Already in your folder, on {branch}",
  afterwards: "See it: doug diff. Bring it to your folder: doug apply. Open the pull request: doug pr.",
  afterwardsRemote: "See it: doug diff. Open the pull request: doug pr.",
  waitingYou: "Answer in DougBot:",
  stillWorking: "Still working. Ask again with: doug status {id} --wait",
  noDiff: "Nothing changed yet.",
  cut: "The change is too long to show whole. One file: doug diff --file <path>, or in DougBot:",
  pullOpen: "Pull request #{number} open",
  pullUpdated: "Pull request #{number} updated",
  checks: { passed: "checks passed", failed: "checks failed", running: "checks running" } as Record<string, string>,
  landed: "The work is in your folder, on {branch}",
  already: "The work was already in your folder, on {branch}",
  conflict: "{branch} changed in the same places. Your folder stayed as it was.",
  conflictFix: "Ask the agent to solve it in DougBot: {url}",
  local_changes: "Your folder has uncommitted changes in the same files. It stayed as it was.",
  localFix: "Commit or undo them and run doug apply again.",
  in_progress: "Your folder is in the middle of a merge or a rebase. Finish it and run doug apply again.",
  no_branch: "Your folder has no branch checked out. Switch to one and run doug apply again.",
  none: "No open requests.",
  noProjects: "No project allowed for {agent} on {computer} yet.",
  installed: "The doug command is at {path}",
  onPath: "Open a new terminal to use it.",
  foreign: "There is another program called doug at {path}. Nothing was changed.",
  updated: "doug is up to date",
  skillAt: "Skill installed at {path}",
  skillAsk: "Teach Claude Code and Codex on this computer to use doug?",
  skillTitle: "AIs on this computer",
  uninstalled: "The doug command was removed.",

  errors: {
    "cli.bad_flag": "Unknown option: {message}. See doug help.",
    "cli.flag_value": "{message} needs a value.",
    "cli.bad_server": "{message} isn't an address.",
    "cli.unknown_command": "There is no doug {message}. See doug help.",
    "cli.no_goal": 'Say what you want to change: doug dev "fix the login"',
    "cli.not_project": "{message} isn't a git project.",
    "cli.not_project_fix": "Enter the project's folder, or start one with: git init",
    "cli.no_commits": "This project has no commit yet. Make the first one and try again.",
    "cli.signed_out": "This computer isn't connected to your DougBot. Run: doug login",
    "cli.unreachable": "{message} didn't answer. Check the connection and try again.",
    "cli.unanswered": "{message} didn't answer in time. It may have been done: check with doug status.",
    "cli.not_dougbot": "{message} doesn't answer as a DougBot. Check the address.",
    "cli.server_error": "DougBot answered with an error: {message}",
    "cli.no_tool":
      "This connection can't do that. The server may need DougBot's update, or this sign-in only reads: run doug login and allow it to act.",
    "cli.login_refused": "You didn't allow it. Nothing changed.",
    "cli.login_failed": "The sign-in didn't work ({message}). Run doug login again.",
    "cli.bad_token": "DougBot refused this token.",
    "cli.no_agent": "No agent called {message}. See doug agents.",
    "cli.no_ready_agent": "No agent can start now.",
    "cli.folder_not_allowed": "{message} isn't allowed for this agent on this computer.",
    "cli.folder_not_allowed_fix": "Allow it with: {command}",
    "cli.folder_refused": "This computer didn't allow the folder. {message}",
    "cli.not_here": "{message} works on another computer, and this project isn't on GitHub.",
    "cli.not_here_fix": "Install DougBot on this computer, or push the project to GitHub.",
    "cli.none_here": "No request about this project. See doug list.",
    "cli.many_ids": "{message} fits more than one request. Give more of the id.",
    "cli.unknown_id": "No request {message}. See doug list.",
    "cli.not_applied": "The work wasn't brought in.",
    "dev.ai_needed": "Say which AI the model is of, with --ai.",
    "dev.ai_unknown": "No AI is called {ai}. The names: claude, codex, cursor, opencode, grok, gemini, devin, api.",
    "dev.ai_unavailable": "This agent can't program with {ai}. It can with: {have}.",
    "dev.model_needed": "Give the model too, with --model.",
    "dev.not_allowed": "Only who works with this agent sees its code.",
    "dev.not_your_computer": "Only who connected that computer, or an administrator, works in its folders.",
    "dev.not_local": "This project isn't in a folder of yours. Open the pull request instead: doug pr",
    "dev.busy": "The agent is writing now. Try again when it stops.",
    "dev.stale": "This changed in the meantime. Look again and repeat.",
    "dev.timeout": "The computer took too long to answer.",
    "dev.folder": "The computer couldn't do it: {why}",
    "dev.downloading": "The project is still downloading. Try again in a moment.",
    "dev.other_branch": "The agent's copy is on another branch.",
    "dev.nothing": "There is nothing to commit.",
    "dev.no_repo": "This project isn't on GitHub. Bring the work into your folder instead: doug apply",
    "dev.no_branch": "This work has no branch yet.",
    "dev.no_commits": "Nothing changed yet, so there is no pull request to open.",
    "dev.no_pull": "GitHub didn't say which pull request it is. See it in DougBot.",
    "dev.no_computer": "This agent has no computer.",
    "dev.not_started": "This request hasn't started. Start it with: doug start",
    "dev.preparing": "The project's copy is still being made. Try again in a moment.",
    "dev.failed": "The project's copy couldn't be made. See why in DougBot.",
    "dev.removed": "The project's copy isn't there anymore.",
    "dev.no_git": "The agent worked in a folder that isn't a git project.",
    "dev.bridge": "Could not complete the action in Orca or T3 Code. Check the connection in DougBot.",
    "dev.commands_off": "Commands are turned off on this computer. Enable Commands in Preferences.",
    "dev.session_not_found": "The session is no longer in this mission's folder.",
    "dev.offline": "The agent's computer is offline.",
    "dev.outdated": "The agent's computer needs DougBot's update.",
    "dev.unreadable": "The project's folder can't be read now.",
    "dev.github_not_connected": "Connect GitHub in DougBot first.",
    "dev.github_repo_not_allowed": "This agent can't reach this repository. Change it in DougBot.",
    "dev.github_no_access": "This agent has no access for that on GitHub.",
    "dev.github_not_installed": "DougBot's app isn't installed on this repository.",
    "dev.github_unreachable": "GitHub didn't answer. Try again.",
    "dev.github_missing": "GitHub doesn't find this repository or branch.",
    "dev.github_refused": "GitHub refused: {why}",
    "mission.not_found": "This request isn't there, or isn't yours to see.",
    "mission.not_owner": "Only who made this request can do that.",
    "mission.not_allowed": "Only who made this request, or decides in it, can do that.",
    "mission.agent_unavailable": "This agent doesn't answer you.",
    "mission.no_computer": "This agent has no computer to program on.",
    "mission.needs_computer": "This agent has no computer to program on.",
    "mission.computer_offline": "The agent's computer is offline.",
    "mission.exec_disabled": "Commands are off on the agent's computer.",
    "mission.runner_outdated": "The agent's computer needs DougBot's update.",
    "mission.folder_outdated": "{computer} needs DougBot's update to work in a folder of yours.",
    "mission.folder_not_allowed": "{folder} isn't a git project in a folder allowed for this agent on {computer}.",
    "mission.bad_folder": "This folder can't be used.",
    "mission.executor_unavailable": "This agent has no AI of that kind on its computer.",
    "mission.closed": "This request has ended.",
    "mission.wrong_status": "This request already started or ended. See doug status.",
    "mission.paused": "This request is paused. Continue it in DougBot.",
    "mission.exists": "There is already a request open in that conversation.",
    "mission.rate_limited": "Too many requests in a row. Wait a little.",
  } as Record<string, string>,
};
export type Text = typeof en;

const pt: Text = {
  yes: "Sim",
  no: "Não",
  yesKey: "s",
  canceled: "Cancelado",
  stopped: "Parado",
  answerNeeded: "Falta uma resposta.",

  usage: `Uso: doug <comando>

  doug dev "arruma o login"     pede a um agente uma mudança no projeto desta pasta
  doug status [id]              em que pé está o pedido
  doug diff [id]                o que mudou
  doug pr [id]                  abre o pull request no GitHub
  doug apply [id]               traz o trabalho para a sua pasta
  doug start [id]               começa um pedido com o plano pronto
  doug list                     seus pedidos abertos
  doug agents                   quem programa, e em qual computador
  doug projects                 os projetos que um agente alcança aqui

  doug login | logout           conecta este computador ao seu DougBot
  doug skill                    ensina o Claude Code e o Codex a usar o doug
  doug update | uninstall

Sem id, o comando vale para o pedido mais recente desta pasta.

Opções
  --projeto <pasta|dono/nome>     outro projeto (padrão: esta pasta)
  --agente <nome>                 quem faz
  --ia <nome>                     claude, codex, cursor, opencode, grok, gemini, devin, api
  --modelo <id>                   um modelo dessa IA
  --sim, -y                       começa sem perguntar sobre o plano
  --sem-esperar                   pede e sai
  --esperar[=segundos]            espera o agente parar
  --arquivo <caminho>             doug diff: só um arquivo
  --rascunho                      doug pr: abre como rascunho
  --servidor <endereço>           doug login: o endereço do seu DougBot
  --token                         doug login: lê um token pessoal da entrada
  --json                          responde em JSON`,

  intro: "código pelo terminal",
  signing: "Autorize no navegador",
  opened: "A página abriu no navegador. Se não abriu, use este endereço:",
  openIt: "Abra este endereço no navegador:",
  paste: "Está em outro computador? Cole aqui o endereço em que o navegador parou.",
  badPaste: "Esse não é o endereço desta entrada. Cole o endereço inteiro, desde http://127.0.0.1.",
  pageDone: "Tudo certo",
  pageDoneText: "Volte para o terminal.",
  pageRefused: "Não conectou",
  pageRefusedText: "Nada mudou. Volte para o terminal para tentar de novo.",
  signedIn: "Conectado a {workspace} como {person}",
  signedOut: "Este computador saiu de {server}.",
  notSignedIn: "Este computador não estava conectado.",
  tokenPrompt: "Cole o token pessoal",
  next: 'Agora, na pasta de um projeto: doug dev "o que você quer mudar"',

  pickAgent: "Quem faz?",
  here: "este computador",
  offline: "offline",
  ready: "pronto",
  reasons: {
    no_computer: "não tem computador",
    computer_offline: "o computador dele está offline",
    exec_off: "os comandos estão desligados no computador dele",
    runner_outdated: "o computador dele precisa da atualização do DougBot",
    not_in_audience: "não responde a você",
  },
  noAgents: "Nenhum agente aqui programa ainda. Dê um computador a um deles no DougBot.",
  allowTitle: "Deixar {agent} trabalhar nesta pasta?",
  allowText: [
    "{folder}",
    "{agent} trabalha numa cópia do projeto. Seus arquivos só mudam quando você trouxer o trabalho.",
  ],
  allowAsk: "Liberar",
  allowed: "{agent} já pode trabalhar em {folder}",
  allowing: "Avisando o computador",
  loose: "{count} arquivos alterados sem commit ficam fora da cópia.",
  looseOne: "1 arquivo alterado sem commit fica fora da cópia.",
  fromGitHub:
    "{agent} trabalha em {computer}, então o projeto vem do GitHub ({repo}). O que você não enviou fica de fora.",

  asked: "Pedido enviado para {agent}",
  planning: "{agent} está lendo o projeto",
  preparing: "{agent} está preparando a cópia",
  working: "{agent} está trabalhando",
  plan: "O plano",
  startAsk: "Começar?",
  startTitle: "{agent} escreveu o plano",
  started: "Começou",
  follow: "Acompanhe e responda pelo celular também:",
  later: "Para começar depois: doug start {id}",
  states: {
    planning: "lendo o projeto",
    plan_ready: "plano pronto, esperando o seu sim",
    preparing: "preparando a cópia",
    working: "trabalhando",
    needs_you: "esperando você no DougBot",
    paused: "pausado",
    failed: "falhou",
    idle: "parado",
    delivered: "entregue",
    done: "concluído",
    canceled: "cancelado",
  },
  question: "A pergunta",
  files: "{count} arquivos mudaram",
  filesOne: "1 arquivo mudou",
  noFiles: "Nenhum arquivo mudou ainda",
  moreFiles: "e mais {count}",
  inYourFolder: "Já está na sua pasta, em {branch}",
  afterwards: "Ver: doug diff. Trazer para a sua pasta: doug apply. Abrir o pull request: doug pr.",
  afterwardsRemote: "Ver: doug diff. Abrir o pull request: doug pr.",
  waitingYou: "Responda no DougBot:",
  stillWorking: "Ainda trabalhando. Pergunte de novo com: doug status {id} --esperar",
  noDiff: "Nada mudou ainda.",
  cut: "A mudança é grande demais para caber inteira. Um arquivo só: doug diff --arquivo <caminho>, ou no DougBot:",
  pullOpen: "Pull request #{number} aberto",
  pullUpdated: "Pull request #{number} atualizado",
  checks: { passed: "checagens passaram", failed: "checagens falharam", running: "checagens rodando" },
  landed: "O trabalho está na sua pasta, em {branch}",
  already: "O trabalho já estava na sua pasta, em {branch}",
  conflict: "{branch} mudou nos mesmos lugares. Sua pasta ficou como estava.",
  conflictFix: "Peça ao agente para resolver no DougBot: {url}",
  local_changes: "Sua pasta tem mudanças sem commit nos mesmos arquivos. Ela ficou como estava.",
  localFix: "Faça o commit ou desfaça, e rode doug apply de novo.",
  in_progress: "Sua pasta está no meio de um merge ou rebase. Termine e rode doug apply de novo.",
  no_branch: "Sua pasta não está em nenhuma branch. Entre em uma e rode doug apply de novo.",
  none: "Nenhum pedido aberto.",
  noProjects: "Nenhum projeto liberado para {agent} em {computer} ainda.",
  installed: "O comando doug está em {path}",
  onPath: "Abra um terminal novo para usar.",
  foreign: "Já existe outro programa chamado doug em {path}. Nada foi mudado.",
  updated: "O doug está atualizado",
  skillAt: "Skill instalada em {path}",
  skillAsk: "Ensinar o Claude Code e o Codex deste computador a usar o doug?",
  skillTitle: "IAs deste computador",
  uninstalled: "O comando doug foi removido.",

  errors: {
    "cli.bad_flag": "Opção desconhecida: {message}. Veja doug ajuda.",
    "cli.flag_value": "{message} precisa de um valor.",
    "cli.bad_server": "{message} não é um endereço.",
    "cli.unknown_command": "Não existe doug {message}. Veja doug ajuda.",
    "cli.no_goal": 'Diga o que você quer mudar: doug dev "arruma o login"',
    "cli.not_project": "{message} não é um projeto git.",
    "cli.not_project_fix": "Entre na pasta do projeto, ou comece um com: git init",
    "cli.no_commits": "Este projeto ainda não tem commit. Faça o primeiro e tente de novo.",
    "cli.signed_out": "Este computador não está conectado ao seu DougBot. Rode: doug login",
    "cli.unreachable": "{message} não respondeu. Confira a conexão e tente de novo.",
    "cli.unanswered": "{message} não respondeu a tempo. Pode ter sido feito: confira com doug status.",
    "cli.not_dougbot": "{message} não responde como um DougBot. Confira o endereço.",
    "cli.server_error": "O DougBot respondeu com um erro: {message}",
    "cli.no_tool":
      "Esta conexão não faz isso. O servidor pode precisar da atualização do DougBot, ou esta entrada só lê: rode doug login e autorize a agir.",
    "cli.login_refused": "Você não autorizou. Nada mudou.",
    "cli.login_failed": "A entrada não funcionou ({message}). Rode doug login de novo.",
    "cli.bad_token": "O DougBot recusou este token.",
    "cli.no_agent": "Nenhum agente se chama {message}. Veja doug agents.",
    "cli.no_ready_agent": "Nenhum agente pode começar agora.",
    "cli.folder_not_allowed": "{message} não está liberada para este agente neste computador.",
    "cli.folder_not_allowed_fix": "Libere com: {command}",
    "cli.folder_refused": "Este computador não liberou a pasta. {message}",
    "cli.not_here": "{message} trabalha em outro computador, e este projeto não está no GitHub.",
    "cli.not_here_fix": "Instale o DougBot neste computador, ou envie o projeto ao GitHub.",
    "cli.none_here": "Nenhum pedido sobre este projeto. Veja doug list.",
    "cli.many_ids": "{message} serve para mais de um pedido. Escreva mais do id.",
    "cli.unknown_id": "Nenhum pedido {message}. Veja doug list.",
    "cli.not_applied": "O trabalho não entrou.",
    "dev.ai_needed": "Diga de qual IA é o modelo, com --ia.",
    "dev.ai_unknown": "Nenhuma IA se chama {ai}. Os nomes: claude, codex, cursor, opencode, grok, gemini, devin, api.",
    "dev.ai_unavailable": "Este agente não programa com {ai}. Ele programa com: {have}.",
    "dev.model_needed": "Diga também o modelo, com --modelo.",
    "dev.not_allowed": "Só quem trabalha com este agente vê o código dele.",
    "dev.not_your_computer": "Só quem conectou aquele computador, ou um administrador, trabalha nas pastas dele.",
    "dev.not_local": "Este projeto não está numa pasta sua. Abra o pull request: doug pr",
    "dev.busy": "O agente está escrevendo agora. Tente de novo quando ele parar.",
    "dev.stale": "Isto mudou nesse meio-tempo. Olhe de novo e repita.",
    "dev.timeout": "O computador demorou demais para responder.",
    "dev.folder": "O computador não conseguiu: {why}",
    "dev.downloading": "O projeto ainda está baixando. Tente de novo em instantes.",
    "dev.other_branch": "A cópia do agente está em outra branch.",
    "dev.nothing": "Não há nada para commitar.",
    "dev.no_repo": "Este projeto não está no GitHub. Traga o trabalho para a sua pasta: doug apply",
    "dev.no_branch": "Este trabalho ainda não tem branch.",
    "dev.no_commits": "Nada mudou ainda, então não há pull request para abrir.",
    "dev.no_pull": "O GitHub não disse qual é o pull request. Veja no DougBot.",
    "dev.no_computer": "Este agente não tem computador.",
    "dev.not_started": "Este pedido não começou. Comece com: doug start",
    "dev.preparing": "A cópia do projeto ainda está sendo feita. Tente de novo em instantes.",
    "dev.failed": "A cópia do projeto não pôde ser feita. Veja o motivo no DougBot.",
    "dev.removed": "A cópia do projeto não existe mais.",
    "dev.no_git": "O agente trabalhou numa pasta que não é um projeto git.",
    "dev.bridge": "Não foi possível concluir a ação no Orca ou no T3 Code. Confira a conexão no DougBot.",
    "dev.commands_off": "Os comandos estão desligados neste computador. Ative Comandos nas preferências.",
    "dev.session_not_found": "A sessão não está mais na pasta desta missão.",
    "dev.offline": "O computador do agente está offline.",
    "dev.outdated": "O computador do agente precisa da atualização do DougBot.",
    "dev.unreadable": "A pasta do projeto não pode ser lida agora.",
    "dev.github_not_connected": "Conecte o GitHub no DougBot primeiro.",
    "dev.github_repo_not_allowed": "Este agente não alcança este repositório. Mude isso no DougBot.",
    "dev.github_no_access": "Este agente não tem acesso para isso no GitHub.",
    "dev.github_not_installed": "O app do DougBot não está instalado neste repositório.",
    "dev.github_unreachable": "O GitHub não respondeu. Tente de novo.",
    "dev.github_missing": "O GitHub não encontra este repositório ou esta branch.",
    "dev.github_refused": "O GitHub recusou: {why}",
    "mission.not_found": "Este pedido não existe, ou você não pode vê-lo.",
    "mission.not_owner": "Só quem fez este pedido pode fazer isso.",
    "mission.not_allowed": "Só quem fez este pedido, ou decide nele, pode fazer isso.",
    "mission.agent_unavailable": "Este agente não responde a você.",
    "mission.no_computer": "Este agente não tem computador para programar.",
    "mission.needs_computer": "Este agente não tem computador para programar.",
    "mission.computer_offline": "O computador do agente está offline.",
    "mission.exec_disabled": "Os comandos estão desligados no computador do agente.",
    "mission.runner_outdated": "O computador do agente precisa da atualização do DougBot.",
    "mission.folder_outdated": "{computer} precisa da atualização do DougBot para trabalhar numa pasta sua.",
    "mission.folder_not_allowed": "{folder} não é um projeto git numa pasta liberada para este agente em {computer}.",
    "mission.bad_folder": "Esta pasta não pode ser usada.",
    "mission.executor_unavailable": "Este agente não tem essa IA no computador dele.",
    "mission.closed": "Este pedido já terminou.",
    "mission.wrong_status": "Este pedido já começou ou já terminou. Veja doug status.",
    "mission.paused": "Este pedido está pausado. Continue no DougBot.",
    "mission.exists": "Já existe um pedido aberto naquela conversa.",
    "mission.rate_limited": "Pedidos demais seguidos. Espere um pouco.",
  },
};

export const TEXTS: Record<Lang, Text> = { pt, en };

export function langOf(asked: string | undefined, env: Record<string, string | undefined> = process.env): Lang {
  return parseLang(asked ?? "") ?? parseLang(env.DOUGBOT_LANG ?? "") ?? localeLang(env);
}

/** `{name}` in a sentence, filled. */
export const fill = (sentence: string, values: Record<string, unknown> = {}): string =>
  sentence.replace(/\{(\w+)\}/g, (whole, key: string) => (values[key] === undefined ? whole : String(values[key])));
