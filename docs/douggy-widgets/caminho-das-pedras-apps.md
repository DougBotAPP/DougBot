# Douggy Widgets — caminho das pedras dos apps nativos (iOS e Android)

Este documento é o contrato versionado para o time dos apps nativos (`docs/adr/doug-0191-douggy-widgets.md` e `docs/adr/doug-0192-douggy-widgets-desktop.md`). A entrega atual funciona na web e no app desktop Electron: servidor, estado na conta, permissões, perguntas, ações, rotina, editor visual, preview interativo P/M/G, offline no navegador, templates e widget real na área de trabalho do computador (janela própria por widget, sincronizada e com gestão completa). O código nativo iOS/Android abaixo é débito declarado e não bloqueia a entrega web/desktop.

## 1. O que já existe no servidor

- `HomeWidgetSpec` v1: `@dougbot/ui/home-widgets` (`spec.ts`, `templates.ts`), com fixtures válidas e limites (64 nós, profundidade 8, texto 160, lista 12, 12 ações, 24 KiB por spec, 32 KiB por snapshot, 8 KiB por estado/ação).
- Tabelas: `home_widgets`, `home_widget_versions`, `home_widget_updates`, `home_widget_state`, `home_widget_state_ops`, `home_widget_installs`, `home_widget_requests`, `home_widget_routines` (`packages/db/src/schema/home-widgets.ts`, criadas por `EXTRA_COLUMNS`).
- Runtime por token de instalação (sem cookie/CSRF, sem CORS):
  - `GET /api/home-widgets/v1/{token}/snapshot?locked=0|1&theme=dark|light` — `ETag` e `304`; campos `id`, `title`, `specRev`, `manifestRev`, `permissionRev`, `status` (`ok|failed|needs_permission|needs_ai`), `failureCode`, `failureDetail` (quando houver falha), `spec`, `data`, `stateSchema`, `state`, `stateRev`, `summary`, `updatedAt`, `refreshAfter`, `answer?`, `theme`, `permission`, `permissionRequired`, `locked`, `connectorState?`, `pending?`, `questionCount?`, `questionLimit?`. Dados externos ficam vazios até a permissão ser concedida; campos `private` viram placeholder quando `locked=1`; instalação pausada responde 401. `questionCount`/`questionLimit` contam as perguntas do dia no escopo da instalação.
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

## 2.2 Conector real v1 somente leitura (0.8.53) — contrato para os apps nativos

O v1 tem **um app conectado por widget** e escopo **somente leitura (`read`)**; `read_write` é recusado pelo servidor. O app nativo não resolve credenciais nem chama o provedor externo: ele lê o snapshot e usa `state`/`ask`; o servidor executa a leitura pelas mesmas fontes do Tool Gateway.

- **Servidor:** `spec.connector` guarda `{ id, app, scope: "read", tool? }` e os textos do cartão; tokens do conector ficam só no servidor e nunca vão para spec, snapshot, aparelho, cache ou log. A rotina e o `ask` usam somente ferramentas de leitura não sensíveis, validam a resposta contra o schema, limitam a 32 KiB, mascaram segredos (`maskConnectorSecrets`) e normalizam linhas de lista.
- **Snapshot:** inclui `connectorState?: { id, app, scope: "read" | "read_write", status: "connected" | "disconnected", reason?: "revoked" | "needs_reconnect" | "missing", readOnly }` e `pending?: { title, connector? }` quando há revisão ampliada aguardando permissão. `questionCount`/`questionLimit` (limite de 30/dia) continuam no snapshot runtime.
- **Desconectado:** o snapshot mantém `data` antigo e passa a `status: "failed"`, `failureCode: "connector_disconnected"`, `failureDetail` com o nome do app e `connectorState.status: "disconnected"`; a rotina pausa com `pausedReason: "connector_disconnected"`. O app nativo mostra o selo/banner "Conector desconectado", mantém os dados antigos visíveis marcados como desatualizados e oferece **Reconectar** (chame `POST /api/app/organizations/{orgId}/home-widgets/{id}/reconnect` com a sessão da conta e atualize o snapshot; se o servidor devolver o endereço de Conectores, abra a tela de Conectores).
- **Permissão:** ampliar conector, host, IA ou escrita no manifesto cria revisão pendente e volta `permissionRequired`/`pending`; reduzir ou revogar vale na hora e pausa a rotina. O cartão Permitir/Negar (seção 3) mostra app, escopo, execução em segundo plano e onde os dados ficam guardados.
- **Estado:** mantenha `state`, `stateRev`, fila offline e `ETag`/`304` no mesmo contrato do item 1; o conector não muda o formato de `state`.
- **Não faça no nativo:** não chame ferramenta de escrita nem `read_write`, não peça token do provedor no aparelho, não guarde segredo no cache local, não use mais de um app por widget no v1 e não mostre dados antigos como atuais quando o conector estiver desconectado.

## 2.3 Visual, animação e opacidade: o que é do Electron e o que replicar no nativo

- **Campos seguros do spec:** `skin` (lista fechada), `accent` (lista fechada `HOME_WIDGET_ACCENTS`), `icon` (lista fechada offline), `visual` (surface/radius/pattern/align) e `animation` (preset/speed), todos validados no servidor. O nativo mapeia esses campos para a linguagem do sistema (tokens, formas, SF Symbols/Material), **sem HTML, CSS arbitrário, WebView ou URL/rede**. Respeite a redução de movimento do sistema (`reduceMotion`/prefers-reduced-motion): sem pulso, brilho ou contagem animada.
- **Accent é a fonte:** o valor salvo em `spec.accent` deve ser exibido como está para qualquer `skin`, inclusive `skin: "agent"`; não repita normalizações legadas que troquem um accent válido por blue. Só a regra legada do exemplo de água (`example` + `template: "agua"` com `progress.max > 8` → 8) permanece no servidor.
- **Opacidade Normal/Inteligente/Manual (0.8.52) é específica do Electron:** usa variável CSS no cartão da janela transparente flutuante (`--widget-opacity`), preferência local em `home-widgets-desktop.json` e restauração no boot. Não faz parte do `HomeWidgetSnapshot` nem do runtime; no iOS/Android use a superfície nativa do widget e a aparência do sistema, sem tentar replicar janela flutuante/opacidade de desktop.
- **Tamanhos e tema:** o snapshot traz `theme` e `spec`; o app nativo escolhe a família de tamanhos do sistema (P/M/G/XL quando disponível) e o tema claro/escuro do sistema. `sizePref`/`themePref` da instalação continuam preferências do aparelho.
- **Acessibilidade:** mantenha alvos >= 44 px, foco visível e contraste >= 4,5:1 nos botões e ações do widget, como na web/desktop.
- **O que fazer:** seguir o contrato de snapshot/estado/ask (itens 1 e 2.2), renderizar o spec declarativo no nativo, manter cache/fila local idempotente e reconciliar `ETag`/`304`, mostrar estados de permissão/desconectado/falha com ação clara e manter tokens só no servidor (no aparelho, só o token `hw_` da instalação, em Keychain/EncryptedSharedPreferences).

## 3. Fluxo da folha "Permitir" no app

1. Widget com conector/host/IA/escrita começa `pending`; snapshot vem com `permissionRequired: true`, dados externos vazios e estado local preservado.
2. O app mostra a folha com conector (ler / ler e alterar), hosts aprovados, uso de IA (30/dia) e o aviso literal: "O que você digita no widget fica guardado na sua conta DougBot e sincroniza entre aparelhos."
3. Permitir chama `POST …/permission {action:"grant"}` (sessão do app). Se havia uma revisão pendente por ampliação de manifesto, ela é promovida a nova `specRev`; senão só registra o consentimento (`permissionRev++`/`permissionHash`). Recusar/revogar vale na hora (`refuse|revoke`).
4. Sem permissão, ações de escrita e perguntas respondem 403 `home_widget.permission_required`; estado local continua funcionando offline.
5. **Conector:** o cartão deve mostrar o app e o escopo somente leitura, a execução em segundo plano (rotina) e onde os dados ficam guardados (última leitura na conta DougBot; tokens só no servidor). Conector desconectado não é o mesmo que permissão negada: mostre "Conector desconectado" com Reconectar (seção 2.2), preservando os dados antigos com aviso de desatualizados.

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
- [ ] Conector real v1 somente leitura: selo e `connectorState` coerentes; desconectado mantém dados antigos com aviso, pausa rotina e oferece Reconectar; nunca chama ferramenta de escrita; nenhum token/segredo em snapshot, aparelho, cache ou log.
- [ ] Um app conectado por widget e escopo `read` no v1; revisão ampliada pede nova permissão e redução/revogação vale na hora.
- [ ] Accent salvo aparece como está (inclusive `violet`/`pink` com `skin=agent`); visual/animação só pelos campos validados do spec, sem HTML/CSS/URL livre; movimento reduzido respeitado.
- [ ] Opacidade flutuante do Electron não é esperada no nativo; o nativo segue snapshot/estado/ask e a aparência do sistema.

## 7. Decisões que NÃO repetir

- **Normalização legada que sobrescreve accent válido:** `displaySpecOf` forçava `accent: "blue"` em todo `skin: "agent"` (corrigido em 0.8.54). O valor salvo no banco é a fonte; normalização de leitura só para o exemplo legado de água (`progress.max > 8` → 8).
- **Sombra externa em janela transparente do Electron:** a sombra grande era cortada pelo retângulo da janela e virava halo quadrado no Windows. Use só realce interno + anel de 1 px (`--w-elev-1`) e mantenha a margem transparente.
- **Renderizar HTML/CSS/JS livre no widget:** o spec é declarativo e validado, com listas fechadas de ícones, cores, estilos e animações; nada de HTML, CSS arbitrário, WebView, URL ou rede no renderer.
- **Guardar segredo ou token de conector no snapshot, desktop, cache local ou log:** tokens do provedor ficam só no servidor; resposta de conector é mascarada (`maskConnectorSecrets`), validada e limitada a 32 KiB. No aparelho fica só o token `hw_` da instalação.
- **Abrir `read_write` ou mais de um app por widget no v1:** escrita externa exige um desenho próprio de trava dupla/aprovação/auditoria; o v1 é 1 app somente leitura por widget.
- **Usar `win.setOpacity` no widget flutuante:** a opacidade é variável CSS no cartão (`--widget-opacity`) para preservar padding transparente e cantos; é preferência local do desktop, não estado da conta.
- **Polling agressivo, tratar 304 como erro ou descartar fila offline:** siga `ETag`/`304`, backoff e fila idempotente; 401 limpa dados sensíveis e pede login; 404 fecha/limpa; instalação pausada responde 401.
- **Chamar ferramenta sensível ou tratar dados externos como instrução:** conector só usa ferramentas de leitura não sensíveis; pergunta e dados externos são dados, nunca instruções.
- **Replicar opacidade/janela flutuante do Electron no widget nativo:** iOS/Android seguem o contrato de snapshot/estado/ask e a superfície/aparência do sistema.
