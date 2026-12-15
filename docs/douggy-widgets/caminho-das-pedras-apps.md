# Douggy Widgets — caminho das pedras dos apps nativos (iOS e Android)

Este documento é o contrato versionado para o time dos apps nativos (`docs/adr/doug-0191-douggy-widgets.md` e `docs/adr/doug-0192-douggy-widgets-desktop.md`). A entrega atual funciona na web e no app desktop Electron: servidor, estado na conta, permissões, perguntas, ações, rotina, editor visual, preview interativo P/M/G, offline no navegador, templates e widget real na área de trabalho do computador (janela própria por widget, sincronizada e com gestão completa). O código nativo iOS/Android abaixo é débito declarado e não bloqueia a entrega web/desktop.

## 1. O que já existe no servidor

- `HomeWidgetSpec` v1: `@dougbot/ui/home-widgets` (`spec.ts`, `templates.ts`), com fixtures válidas e limites (64 nós, profundidade 8, texto 160, lista 12, 12 ações, 24 KiB por spec, 32 KiB por snapshot, 8 KiB por estado/ação).
- Tabelas: `home_widgets`, `home_widget_versions`, `home_widget_updates`, `home_widget_state`, `home_widget_state_ops`, `home_widget_installs`, `home_widget_requests`, `home_widget_routines` (`packages/db/src/schema/home-widgets.ts`, criadas por `EXTRA_COLUMNS`).
- Runtime por token de instalação (sem cookie/CSRF, sem CORS):
  - `GET /api/home-widgets/v1/{token}/snapshot?locked=0|1&theme=dark|light` — `ETag` e `304`; campos `id`, `title`, `specRev`, `manifestRev`, `permissionRev`, `status` (`ok|failed|needs_permission|needs_ai`), `failureCode`, `failureDetail` (quando houver falha), `spec`, `data`, `stateSchema`, `state`, `stateRev`, `summary`, `updatedAt`, `refreshAfter`, `answer?`, `theme`, `permission`, `permissionRequired`, `locked`, `questionCount?`, `questionLimit?`. Dados externos ficam vazios até a permissão ser concedida; campos `private` viram placeholder quando `locked=1`; instalação pausada responde 401. `questionCount`/`questionLimit` contam as perguntas do dia no escopo da instalação.
  - `POST /api/home-widgets/v1/{token}/state` `{ops:[{opId,path,op,value?,by?,at}]}` — contadores somam deltas e limitam ao intervalo; `bool`, `text`, `list` são último valor sincronizado; lotes são idempotentes por `opId`; operação inválida devolve 422 e não corrompe nada.
  - `POST /api/home-widgets/v1/{token}/actions/{actionKey}` `{confirm?}` — só ações declaradas no manifesto permitido; `write`/`server` pedem confirmação (`requiresConfirm`), ações sensíveis devolvem `pending_approval`, tudo em `audit_log`.
  - `POST /api/home-widgets/v1/{token}/ask` `{question}` — ≤500 caracteres (501 ou mais é rejeitado com 422 `home_widget.invalid_spec`, sem truncar); limite 30/dia por widget/instalação; resposta ≤280 caracteres com TTL 24 h; pergunta não é guardada (só hash); custo em `usage_records`; orçamento conferido antes.
- Rotas autenticadas do app (sessão normal, `/api/app/organizations/{orgId}/home-widgets`): templates, lista, criar, ver, snapshot, `PUT …/{id}/spec`, `DELETE …/{id}`, `GET/POST …/state`, `POST …/permission` (`grant|refuse|revoke`), `POST …/ask` (≤500; 501+ = 422), `POST …/actions/{key}`, `POST …/installs`, `DELETE …/installs/{installId}`, `POST …/installs/{installId}/rotate`, `POST …/installs/{installId}/pause` (`{paused: boolean}` → `{install, routinePaused, routineResumed}`), `POST …/refresh`, `POST …/routine` (`pause|resume`; grava auditoria e mantém o estado).
- Token de instalação: `POST …/installs` `{deviceId, platform, appVersion?, osVersion?, sizePref?, themePref?}` devolve **uma vez** `token` (`hw_` + 32 bytes hex); `platform` aceita `ios`, `android`, `web` e `desktop`. O servidor guarda só SHA-256, compara em tempo constante, aplica rate limit por token e por IP e revoga na hora (`removedAt`/`revokedAt`/`pausedAt` → 401). Rotacionar revoga o token anterior. A listagem mostra `pausedAt` e `active = false` para instalação pausada.
- Ciclo de vida: remover a última instalação ativa pausa a rotina (`pausedReason = no_installs`) e preserva definição/versões/estado; criar nova instalação retoma; pausar pela rota `pause` mantém token/estado e pausa a rotina se for a última instalação ativa, retomando ao reativar; apagar o widget (`DELETE …/{id}`) apaga definição, versões, atualizações, estado, operações, instalações, respostas e rotina (o token morre).
- Feature flag: `HOME_WIDGETS`, padrão desligada, única chave de lançamento. Desligada, o runtime responde 404 e as ferramentas/rotas do app não existem. Sem allowlist/beta fechada.
- Identidade visual oficial: `packages/ui/src/styles/dougbot-tokens.css`, `doug.css`, `vidro.css`, componentes de `packages/ui`, fontes Inter/Manrope/JetBrains Mono, logo "The Doug" (`apps/web/public/favicon.svg`). Não usar `docs/design` (sistema antigo azul/Onest).

## 2. Renderizadores nativos

### iOS (WidgetKit + App Intents, iOS 17+ para botões; 26.4+ para o widget)

1. Extensão WidgetKit com App Group próprio; `TimelineProvider` lê o último snapshot JSON do App Group, tenta `GET snapshot` com o token (timeout curto, `If-None-Match`/304, cache em falha) e devolve timeline com `.after(refreshAfter + jitter)`.
2. `AppIntentConfiguration` com uma entidade de widget salvo (o seletor da galeria do sistema mostra DougBot › tamanhos › widget salvo). A pessoa escolhe qual dos até 5 widgets colocar na Tela de Início.
3. Renderizar as primitivas de `HomeWidgetSpec` v1 com SwiftUI (`vstack`, `hstack`, `card`, `text`, `number`, `badge`, `icon`, `list`, `progress`, `button`, `counter`, `check`, `toggle`, `input`, `sparkline`, `bars`, `image`). Nada de HTML/JS/WebView.
4. `Text(timerInterval:)` para contagem regressiva; `containerBackground` para claro/escuro; tamanhos P/M/G (e XL no iOS 27+ quando o sistema oferecer).
5. Botões: `App Intents`/`Link`; `state` altera o cache local e enfileira a operação; `open_url` abre o link aprovado; `ask` abre o app/folha de pergunta; `write`/`server` abre o app para confirmação.
6. Estado bloqueado: campos `private` viram placeholder quando o aparelho está bloqueado (ler `locked=1` ou mascarar localmente com o mesmo critério).
7. Adicionar à Tela de Início: não é programático no iOS; o app mostra o guia do picker (`Editar → Adicionar Widget → DougBot → Widgets → Adicionar Widget → Escolher`) e reconcilia instalações removidas ao abrir (`WidgetCenter.shared.getCurrentConfigurations()`), marcando `removedAt` no servidor.
8. Push: só para alerta/mudança de schema (`content-available`/alerta) e recarregar timelines; não usar push para dados a cada toque.
9. Cache/fila: snapshot + estado + fila de operações em arquivo atômico no App Group (limite 64 KiB, proteção `NSFileProtectionCompleteUntilFirstUserAuthentication`), limpos ao sair/trocar workspace/revogar/apagar.

### Android (Glance/AppWidgetProvider, Android 12+ para widgets personalizados)

1. `AppWidgetProvider` + Glance; `onUpdate` desenha o cache e agenda `WorkManager` (mínimo 15 min) + FCM data para buscar snapshot e chamar `updateAppWidget`.
2. Config activity para escolher o widget salvo e o tamanho; `requestPinAppWidget` a partir do app (pin com confirmação do sistema).
3. `onDeleted` avisa o app: chamar `POST …/installs/{id}/remove` (ou endpoint autenticado equivalente) para revogar o token, marcar `removedAt` e pausar a rotina quando for a última instalação ativa.
4. Lista com rolagem (coleção), digitação direta quando a versão suportar e folha de texto do app como fallback; ao confirmar, sincronizar via fila/`state`.
5. Cache/fila em armazenamento privado criptografado (`EncryptedSharedPreferences`/arquivo), limite 64 KiB, limpos ao sair/trocar workspace/revogar/apagar.
6. Tema claro/escuro do sistema + acento do design system; `KeyguardManager.isKeyguardLocked` para mascarar campos `private`.
7. Não guardar token de conector nem chave de modelo no aparelho: só o token de instalação (`hw_…`) do widget.

### Widget fixo de atalhos do Android (Nova conversa, Câmera, Voz) — débito

- Mesma flag `HOME_WIDGETS`; separado dos Douggy Widgets personalizados; não conta no limite de 5, não tem spec/estado/conector/rotina.
- Provider fixo (RemoteViews/Glance) visível no seletor como widget do DougBot, Android 8.0 Oreo+ ou `minSdk` do app; arrastável/redimensionável; segue tema claro/escuro.
- Três botões acessíveis (TalkBack, alvo ≥44 px, contraste ≥4,5:1): **Nova conversa** (faísca), **Câmera**, **Voz** (microfone).
- Nova conversa: abre o app direto em chat novo, campo focado, agente padrão; cancelar/voltar não cria conversa vazia.
- Câmera: novo chat + câmera do sistema; primeira vez pede permissão no contexto; foto entra como anexo do chat novo; cancelar descarta sem órfão; negada/revogada explica e abre Configurações; sem câmera, botão desabilitado com motivo.
- Voz: novo chat + ditado automático; primeira vez explica a gravação antes de pedir microfone; permissão concedida ouve e preenche o campo para revisar/enviar; cancelar encerra sem guardar áudio; negada/revogada explica e abre Configurações; sem fala/erro/sem rede mostra Tentar de novo sem spinner infinito; nada em segundo plano.
- Limites/custo: cada conversa é chat normal (`usage_records`, orçamento/plano do workspace); com limite/plano/orçamento/computador indisponível mostra o cartão de erro existente com Resolve e não inicia run; o limite de 30 perguntas/dia não se aplica aos atalhos.
- Sessão: expirada abre login e retoma a intenção; trocar de conta/workspace não reaproveita foto/áudio/chat; logs estruturados só com evento/ação/resultado, sem áudio/foto/transcrição/conteúdo.

## 2.1 Desktop Electron (já implementado)

O app desktop (`apps/desktop`) usa a mesma conta e o mesmo runtime, mas com uma superfície própria por widget:

- **Janela:** `widget.html` local (`dougbot-desktop://app/widget.html`), preload `widget.cjs`, uma `BrowserWindow` por `orgId:widgetId` (sem moldura, transparente, redimensionável, `backgroundThrottling: false`), sem duplicar ao adicionar duas vezes; restaurar ativos no boot, desativados ficam salvos e só abrem ao ativar.
- **Instalação:** `platform: "desktop"`; `deviceId` persistido em `home-widgets-desktop.json`; pausa/ativação por `POST …/installs/{installId}/pause`; remoção por `DELETE …/installs/{installId}`; exclusão por `DELETE …/{id}`; token só no processo principal, logs estruturados sem token/conteúdo.
- **Sincronização:** snapshot a cada 2 s com `If-None-Match`/304 + notificação imediata entre a página web e o widget (`homeWidgetNotifyChange` / `main:home-widgets-changed`); estado otimista com `opId`, fila persistida offline e retomada automática com backoff; 5xx mantém último estado com mensagem amigável; 401 limpa cache/fila e pede login; 404 fecha e limpa.
- **Gestão:** painel inline no widget (Editar no DougBot, Desativar/Ativar, Remover da área de trabalho, tema, tamanhos P/M/G/XL, Apagar de vez com confirmação) e controles na página/lista/cartão do chat quando abertos no app desktop.
- **Contrato para os apps nativos:** usem a mesma rota `pause` para pausar/retomar instalações sem perder token/estado e a mesma distinção de instalação pausada (401 no runtime). O desktop é a prova atual de uso real do widget no computador; o instalador Windows assinado continua etapa de distribuição.

## 3. Fluxo da folha "Permitir" no app

1. Widget com conector/host/IA/escrita começa `pending`; snapshot vem com `permissionRequired: true`, dados externos vazios e estado local preservado.
2. O app mostra a folha com conector (ler / ler e alterar), hosts aprovados, uso de IA (30/dia) e o aviso literal: "O que você digita no widget fica guardado na sua conta DougBot e sincroniza entre aparelhos."
3. Permitir chama `POST …/permission {action:"grant"}` (sessão do app). Se havia uma revisão pendente por ampliação de manifesto, ela é promovida a nova `specRev`; senão só registra o consentimento (`permissionRev++`/`permissionHash`). Recusar/revogar vale na hora (`refuse|revoke`).
4. Sem permissão, ações de escrita e perguntas respondem 403 `home_widget.permission_required`; estado local continua funcionando offline.

## 4. Offline, erros e privacidade (checklist nativo)

- [ ] Cache do último snapshot/estado desenha com o aparelho em modo avião; toques locais (contador, check, texto, lista) entram na fila.
- [ ] Ao voltar a rede, a fila sincroniza sozinha, operações repetidas não duplicam e o estado canônico do servidor volta à tela (contadores somam entre aparelhos; demais campos ficam com o último sincronizado).
- [ ] Pergunta/ação de servidor offline mostram "precisa de internet" ou ficam desabilitadas, sem spinner infinito.
- [ ] Fechar/matar o app durante a fila preserva cache e fila (escrita atômica); cache corrompido cai em estado seguro com opção de atualizar.
- [ ] 401 na sincronização (sessão/token revogado) limpa dados sensíveis, para de mostrar dados novos e pede reconexão/novo login.
- [ ] Permissão negada/revogada: ação recusada com motivo e caminho para Permitir; conector desconectado: estado `failed`/reconectar com dados antigos marcados como desatualizados, sem loop.
- [ ] Sem orçamento/plano/computador offline: estado `needs_ai`/`failed` com motivo e ação Resolve; rotina pausa quando for o caso.
- [ ] Renderer com spec desconhecido ou campo faltando faz fallback neutro, nunca crash; erro inesperado mostra toast com tentar de novo e preserva alteração válida.
- [ ] Widget apagado durante rotina/instalação ativa: respostas 404/401, sem notificação órfã; rotina cancelada.
- [ ] Logs estruturados no aparelho e no servidor (requestId, widgetId, installId em hash, errorCode, latencyMs), sem estado digitado, pergunta, token ou segredo.
- [ ] Lembrar que o estado do widget entra na exportação e no apagamento da conta; widget é sempre privado do dono, sem compartilhamento.

## 5. Débito da conta Apple

- Criar **App ID** e **App Group** próprios do widget (ex.: `group.<bundle>.widgets`), perfis de provisionamento e entitlements para o app e a extensão WidgetKit; validar assinatura e App Group em aparelho real.
- Publicar a extensão no mesmo bundle/versão do app; testar o picker do sistema, timeline, botões `App Intents`, estado bloqueado e o limite de memória de 30 MB da extensão.
- Enquanto os identificadores não existirem, o código iOS pode compilar em simulador com um App Group de desenvolvimento, mas instalação em aparelho real e publicação na App Store ficam bloqueadas.

## 6. Checklist de aceite dos apps

### iOS
- [ ] Instalar pelo picker do sistema, escolher um widget salvo, ver P/M/G nos temas claro/escuro.
- [ ] Botões `state` usam cache/fila e sincronizam; `ask` abre a folha e mostra resposta curta com contagem 30/dia; `write` pede confirmação no app.
- [ ] Remover da Tela de Início e reabrir o app reconcilia a instalação e pausa a rotina quando é a última; readicionar retoma mantendo estado.
- [ ] Snapshot com `locked=1` mascara campos `private`; 401 após revogação limpa cache e pede reconexão.
- [ ] Widgets de atalhos não se aplicam ao iOS (só Android).

### Android
- [ ] Widget personalizado aparece no seletor, fixa com confirmação, redimensiona e desenha cache offline nos temas do sistema.
- [ ] `onDeleted` revoga a instalação e pausa a última rotina; readicionar retoma com o mesmo estado.
- [ ] Digitação direta ou folha do app sincroniza texto/lista; pergunta e ações seguem as regras de permissão.
- [ ] Widget fixo de atalhos: Nova conversa, Câmera e Voz com todos os fluxos de primeiro uso, permissão concedida/negada, câmera indisponível, voz sem fala/erro/offline, sessão expirada e limite/orçamento; logs sem conteúdo sensível.
- [ ] Teste em aparelho/emulador real com prints/vídeo e logs.

### Contrato compartilhado
- [ ] App nunca guarda token de conector/chave de modelo; só o token `hw_` da instalação, em Keychain/EncryptedSharedPreferences.
- [ ] Tokens de instalação antigos respondem 401 após remoção, rotação ou exclusão do widget.
- [ ] Limite de 5 widgets, 30 perguntas/dia, resposta ≤280 caracteres, snapshot ≤32 KiB e spec ≤24 KiB respeitados também no cliente.
