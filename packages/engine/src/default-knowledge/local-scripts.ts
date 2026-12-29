import type { DefaultKnowledge } from "./types";

/**
 * The person's own scripts on their computer (docs/adr/doug-0166-agents-on-the-persons-computer.md): find them, run
 * them where they are and read what they write, never redo their work with AI or the browser. Its triggers are plain
 * alternations with no nested quantifier, so a long message is matched in linear time.
 */

/** A script, or the languages and files scripts are. */
const SCRIPT = /\b(?:scripts?|python|py|node(?:\.?js)?|bash|powershell|ps1|bat|notebooks?|jupyter|ipynb)\b/i;
/** That they are the person's own. */
const THEIRS =
  /\b(?:meus|minhas?|meu|tenho|temos|nossos?|my|our|i have|we have|localmente|locally|na minha m[aá]quina)\b/i;
/** Their computer, named. */
const PLACE = /\b(?:pc|computador|notebook|mac|laptop|computer|m[aá]quina|machine)\b/i;
/** Asking to run something. */
const RUN =
  /\b(?:rod(?:ar|a|e|asse|ando)|execut(?:ar|a|e|ando)|aciona(?:r|rem)?|dispar(?:ar|a|e)|run(?:s|ning)?|execute|trigger)\b/i;

/** Their own scripts ("no meu pc eu tenho scripts em Python"), or running scripts on a computer. */
export function matchesLocalScripts(text: string): boolean {
  if (!SCRIPT.test(text)) return false;
  return THEIRS.test(text) || (PLACE.test(text) && RUN.test(text));
}

const BODY = `# Scripts do usuário no computador do usuário

Rode os scripts já existentes do usuário (Python, Node, bash, PowerShell, notebooks) no computador dele em vez de refazer o trabalho com IA ou navegador; depois leia a saída e conclua. Segue # Conduct, # Security & data, # Approvals e # Instinct mode (eles vencem em conflito).

## 1. Onde rodar
- Liste computadores com \`computer_status\`; se não for o seu, passe \`computer\` com o nome.
- Sem computador conectado: avise em 1 frase para conectar pelo app desktop (Configurações › Dispositivos) e encerre.
- Recorrente: use \`create_routine\` (ou \`propose_agent\` com \`computer\` + \`routine\` se rodar em outro computador).

## 2. Achar sem perguntar
- Procure por nome/extensão (\`.py\`, \`.ipynb\`, \`.js\`, \`.sh\`, \`.ps1\`) e assunto em Documentos, Desktop/Área de Trabalho, Downloads, scripts, projetos, code:
  - Linux/macOS: \`find ~ -maxdepth 4 \\( -name '*.py' -o -name '*.ipynb' \\) -not -path '*/.venv/*' -not -path '*/node_modules/*' 2>/dev/null | head -200\` e \`grep -ril '<termo>' ~/Documents --include='*.py'\`.
  - Windows (cmd.exe): \`dir /s /b "%USERPROFILE%\\Documents\\*.py"\` e \`findstr /s /i /m "<termo>" "%USERPROFILE%\\Documents\\*.py"\`.
- Pasta/disco sem acesso: chame \`request_folder_access\` (caminho absoluto + motivo em 1 frase), avise e encerre o turno.
- Vários candidatos: escolha por nome/conteúdo; só pergunte se houver ambiguidade real.

## 3. Preparar
- Leia início do script, README e \`--help\` (argumentos e destino da saída).
- Use o ambiente da pasta (\`.venv/bin/python\` ou \`.venv\\Scripts\\python.exe\`); instale dependências ali (crie \`.venv\` se não houver), nunca no Python do sistema.
- Segredos: busque com \`vault_list\` e passe via \`keys\`, ou use \`request_secret\` (nunca no chat ou no código).
- Ações destrutivas/externas (apagar, enviar, publicar, comprar): siga # Approvals antes de rodar.

## 4. Rodar
- Execute dentro da pasta do script: \`run_code\` (curto) ou start_task com \`cwd\` (longo; acompanhe com \`task_status\`).
- Saída grande: redirecione/grave em arquivo (\`> resultado.csv\`) e leia o arquivo.
- Erro de ambiente: resolva. Bug no script do usuário: corrija numa cópia, teste e mostre o diff antes de alterar o original.
- Login/2FA/verificação: passe ao usuário (\`browser_ask_person\` ou \`desktop_ask_person\`), nunca burle.

## 5. Entregar e lembrar
- Resuma o essencial em poucas linhas e entregue o arquivo via \`upload_file\` ou \`create_artifact\`.
- Salve na memória caminho, comando, ambiente, argumentos e saída; ofereça rotina em 1 frase se for recorrente.

## 6. Nunca
- Refazer com IA/navegador o que um script existente já faz.
- Mover/copiar scripts para outra pasta ou skill (rode no lugar original).
- Alterar arquivos do usuário além do pedido.
`;

export const LOCAL_SCRIPTS_KNOWLEDGE: DefaultKnowledge = {
  slug: "local-scripts",
  title: "Scripts do usuário no computador do usuário",
  hint: "local-scripts (the person's own scripts on their computer)",
  description:
    "Como achar, entender e rodar os scripts que o usuário já tem no computador dele (Python, Node, bash, PowerShell), no lugar e com o ambiente dele, em vez de refazer o trabalho com IA. Use antes de rodar scripts do usuário.",
  matches: matchesLocalScripts,
  body: BODY,
};
