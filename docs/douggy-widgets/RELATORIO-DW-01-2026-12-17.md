# Douggy Widgets — relatório de status e entrega (2026-12-17, 0.8.54)

Este relatório fecha a entrega web + desktop Electron dos Douggy Widgets atrás da flag `HOME_WIDGETS` (desligada por padrão). As decisões estão em `docs/adr/doug-0191-douggy-widgets.md` e `docs/adr/doug-0192-douggy-widgets-desktop.md`; o contrato para os apps nativos iOS/Android e as diretrizes de replicação estão em `docs/douggy-widgets/caminho-das-pedras-apps.md`. O código nativo iOS/Android continua sendo débito declarado e não faz parte desta entrega.

Estado por versão do app desktop: **0.8.51** capacidade visual e animações seguras; **0.8.52** opacidade controlável no widget flutuante; **0.8.53** conector real v1 somente leitura e UX P1; **0.8.54** correção do accent com `skin: "agent"` (commit `e389c91e1112356526b7f2ddd84722165c21c251`). O build Windows x64 0.8.54 foi validado em Windows real; o instalador local não tem assinatura Authenticode e o merge/deploy fica com os mantenedores.

## O que funciona hoje

- **Widget web e desktop Electron:** widgets privados de Tela de Início descritos por `HomeWidgetSpec` v1 (JSON declarativo, nunca código), com estado sincronizado na conta, cache local e fila de operações offline, permissões por manifesto, perguntas com limite de 30/dia, ações auditadas, rotina e histórico. Funciona na web (1440 e 390, rota `/org/$orgId/widgets` e `/douggy-widgets/index.html`) e no app desktop Electron (uma janela própria por widget na área de trabalho, preload congelado, sincronização em 2 s com `ETag`/`304` e aviso imediato entre página e widget).
- **Criação e edição pelo chat com agente real:** as ferramentas `list_home_widgets`, `create_home_widget`, `change_home_widget` e `update_home_widget` criam e editam widgets; `change_home_widget` aceita `patch` parcial mesclado ao spec atual, preservando layout, estado e dados. No Windows real do 0.8.54, a IA real alterou o accent de `violet` para `pink` via `change_home_widget`: o resultado da ferramenta retornou `pink`, o banco/API persistiu `spec.accent: "pink"` e o DOM/UI mostrou `wz--accent-pink` (`#ec4899`).
- **Templates, visuais e animações seguras:** `skin`, `accent` (11 valores fechados: lime, blue, green, teal, amber, violet, pink, orange, red, ink, paper), `icon` de lista fechada offline, `visual` (surface/radius/pattern/align) e `animation` (preset/speed). Tudo é CSS/SVG/JS embutido, sem HTML, CSS arbitrário, URL ou rede; `prefers-reduced-motion` desliga animações e o preset `count` anima via `requestAnimationFrame` sem rede. O renderer web, a prévia e o widget desktop compartilham as mesmas classes e presets.
- **Opacidade Normal/Inteligente/Manual (0.8.52, específica do Electron):** cada widget guarda preferência local em `home-widgets-desktop.json`; `normal` = 100%, `manual` = 30–100%, `smart` = 100% com interação (hover/foco/ponteiro/arrasto/menu/pergunta/detalhes) e repouso em `smartIdle` (30–85%, padrão 55%, após ~350 ms), com transição de 140 ms desligada em `prefers-reduced-motion`. Aplicada por variável CSS no cartão (`--widget-opacity`), nunca em `win.setOpacity`, com sliders acessíveis por teclado e alvos >= 44 px.
- **Conector real v1 somente leitura (0.8.53):** 1 app conectado por widget, escopo `read` obrigatório (`read_write` é recusado). O servidor resolve o app conectado real (MCP, servidor por endereço, Composio, conector nativo) pelas mesmas fontes do Tool Gateway e executa a leitura sem expor tokens. Rotina e Perguntar usam somente ferramentas de leitura não sensíveis; a resposta é validada contra o schema, limitada a 32 KiB, com segredos mascarados (`maskConnectorSecrets`) e linhas de lista normalizadas. Conector revogado, removido ou com `needs_reconnect` marca `status=failed`, `failureCode=connector_disconnected`, mantém os dados antigos visíveis com aviso, pausa a rotina e oferece Reconectar (`POST …/home-widgets/{id}/reconnect`). O cartão inline mostra app, escopo, execução em segundo plano e onde os dados ficam guardados (última leitura na conta; tokens só no servidor). A UI web/desktop tem selo do conector, cartão Permitir/Negar/Reconectar, estado "Conector desconectado", contador de perguntas (30/dia) e menu único `···` com Editar pelo chat, Permissões, Atualizar, Pausar/Remover do desktop e Apagar de vez com consequência nomeada.
- **Correção do accent com `skin: "agent"` (0.8.54):** `displaySpecOf` em `packages/engine/src/home-widgets/service.ts` forçava `accent: "blue"` na leitura de todo widget `skin: "agent"`. O bloco foi removido e o valor salvo passou a ser a fonte em resultado das ferramentas, view, API, snapshot, lista, HTML web e desktop; permanece apenas a normalização legada do exemplo de água (`example` + `template: "agua"` com `progress.max > 8` → 8). Widget legado de exemplo com `skin=agent`/`accent=amber` agora lê `amber`, nunca blue. As regressões cobrem `violet` e todos os accents válidos, o legado amber, a classe `wz--accent-violet` no HTML e `.wz.wz--accent-violet` no CSS desktop.
- **Estado, sincronização e falhas:** estado otimista com `opId` e fila offline persistida; 5xx mantém os dados e mostra mensagem amigável com backoff; 401 limpa cache/fila e pede login; 404 fecha/limpa; instalação pausada responde 401 no runtime; exclusão limpa definição, versões, estado, instalações, respostas, rotina e cache local. Tamanhos P/M/G/XL, pin (always-on-top), tema escuro/claro e foco visível funcionam na web e no desktop.
- **Provas automatizadas e no Windows real:** testes de servidor, UI, web e desktop verdes (números em "Evidências"); build Windows x64 0.8.54 testado em Windows real com instalação limpa, accent violet na página, IA real mudando para pink, conector somente leitura (Atualizar/Perguntar sem nenhuma escrita), menu/Permissões, opacidade, P/M/G/XL, pin, tema, dados antigos preservados e segredos `[oculto]`.

## O que falta (fora do v1 e débitos declarados)

- **Escrita externa real (`read_write`) fora do v1:** somente leitura por enquanto; trava dupla, aprovação explícita e auditoria de escrita ficam para um desenho futuro.
- **Mais de um app conectado por widget:** o v1 mantém 1 app somente leitura por widget.
- **Apps reais não conectados na conta de QA:** Gmail, Google Drive, WhatsApp e Composio reais não estavam conectados; a prova real usou um servidor MCP local de teste com dados e segredos fictícios. Os demais caminhos usam as mesmas fontes do Tool Gateway e são cobertos por testes com MCP injetado.
- **Apps nativos iOS/Android:** renderizadores nativos (WidgetKit/App Intents e Glance/AppWidgetProvider), tokens de instalação nos aparelhos, cache/fila nativos, folha Permitir nativa, widget fixo de atalhos do Android (Nova conversa/Câmera/Voz) e conta Apple/App Group ainda não implementados; contrato e checklist em `docs/douggy-widgets/caminho-das-pedras-apps.md`.
- **Windows real:** logoff/logon real do Windows não foi verificado nesta rodada; o fechamento gracioso via `WM_CLOSE` herdado do Electron pode ainda ocorrer e não foi retestado no 0.8.54 (o app permaneceu aberto no estado final da QA); o instalador local não tem assinatura Authenticode (distribuição assinada fica para a esteira de release).
- **CLI free local:** o CLI free local (1.18.34 em ACP) pode travar na etapa de texto final depois de chamadas de ferramentas MCP encadeadas; as ferramentas executam e persistem, e um follow-up em texto separado conclui.
- **P2/P3 de UX e resíduos herdados:** o card "Resposta do DougBot" pode reabrir em sincronizações/tema (com resposta aberta o modo Inteligente permanece 100% por design); no tamanho P o corpo rola internamente para alcançar ações; o texto "Widget · Só você" permanece em widget antigo; ao abrir o 0.8.54 sobre configuração local antiga, o flutuante pode mostrar o último snapshot salvo até a primeira sincronização; widget antigo de planilha mantém rolagem interna. Outros resíduos declarados nos relatórios de QA permanecem registrados no arquivo de QA.
- **Merge/deploy:** publicação em produção e merge da entrega ficam com os mantenedores; nenhum deploy automático foi feito por esta entrega.

## Como testar

### Homologação com a flag e MCP local de teste

1. Suba o servidor com `HOME_WIDGETS=true` (a flag é a única chave de lançamento; desligada, as rotas respondem 404, as ferramentas não aparecem e a interface some). Faça login e abra `/org/{orgId}/widgets` (ou `/douggy-widgets/index.html?org={orgId}`).
2. Para o conector, conecte um servidor MCP local de teste com uma ferramenta somente leitura e dados/segredos fictícios (para origem HTTP interna de teste, a variável `MCP_PRIVATE_SERVERS` pode liberar o endereço exato do servidor local). Crie um widget com `create_home_widget({ connector: { app: "<nome>", scope: "read" } })` ou pelo chat.
3. Verifique: selo conectado somente leitura; cartão Permitir/Negar com app, escopo, segundo plano e onde os dados ficam guardados; `Atualizar` e `Perguntar` usando só a ferramenta de leitura (contador `n/30`); segredos mascarados (`[oculto]`); ao desconectar a fonte, estado "Conector desconectado" com dados antigos e `Reconectar`; nenhuma chamada de escrita.
4. Pelo chat, peça `change_home_widget` com `patch: { accent: "violet", animation: { speed: "normal", preset: "pulse" } }` em widget `skin: "agent"` (ou `pink`). Confira no resultado da ferramenta, na API, no snapshot e no DOM/UI as classes `wz--accent-violet`/`wz--accent-pink`, a variável `--w-accent` correspondente e a ausência de `wz--accent-blue`.
5. No app desktop Electron (`bun run --filter '@dougbot/desktop' dev:electron` com a conta configurada), adicione o widget à área de trabalho, teste menu único/Permissões, opacidade Normal/Inteligente/Manual, tamanhos P/M/G/XL, pin, tema e persistência após reiniciar.

### Testes automatizados e checks

Executados em 2026-12-17 sobre o commit de código `e389c91e11` (worktree limpa; o repositório não tem script `quality-gate`; o recorte abaixo cobre o que muda nesta entrega):

```bash
bun test apps/server/test/home-widgets-tools.test.ts apps/server/test/home-widgets.test.ts apps/server/test/home-widgets-connector.test.ts
# 12 pass, 0 fail, 455 expect() calls em 3 arquivos

bun test packages/ui/test/home-widgets-spec.test.ts apps/web/test/douggy-widgets-regression.test.ts
# 25 pass, 0 fail, 230 expect() calls em 2 arquivos (7 UI spec + 18 web regression)

bun test apps/desktop/test/electron/home-widgets.test.ts
# 20 pass, 0 fail, 379 expect() calls

bun test apps/desktop/test/widget-opacity-ui.test.tsx
# 2 pass, 0 fail, 47 expect() calls

bun run typecheck          # executado por pacote; engine, server, web, ui, desktop e demais pacotes OK
bun run lint               # exit 0; 508 warnings pré-existentes (sem erros)
bun run check:boundaries   # boundaries ok
```

O CI completo do repositório (`bun run ci:local` / workflow CI) inclui suítes de backend, web, mobile, desktop, e2e com Docker, migrations, licenças e varredura de segredos; não foi executado integralmente nesta máquina por escopo e tempo (mudança só de documentação sobre código já testado). Os testes acima foram rodados novamente após a redação dos docs para registrar os números reais.

### Roteiro manual no Windows (build 0.8.54)

1. Instale o `DougBot_0.8.54_x64-setup.exe` (ou extraia o `DougBot_0.8.54_x64-portable.zip`) e confirme `ProductVersion 0.8.54.0`; abra a página do widget com um widget real `skin: "agent"`.
2. Confirme na página e no flutuante o accent salvo (`violet` → classe `wz--accent-violet`, `--w-accent: #a78bfa`, sem `wz--accent-blue`) e nenhum erro de console.
3. No chat com agente real, peça para mudar o accent (ex.: `pink`) usando `change_home_widget`; confira `tool_result`, API e DOM/UI (`wz--accent-pink`, `--w-accent: #ec4899`). Se o CLI free ficar "Pensando" após a ferramenta, a chamada já persistiu: cancele o run e faça um follow-up em texto pedindo só a confirmação.
4. Repita com o MCP local de teste: `Atualizar`, `Perguntar`, `Reconectar`; confirme somente leitura, contador de perguntas, segredos `[oculto]` e dados antigos quando desconectado.
5. Teste o menu único `···` e Permissões (itens e alvos >= 44 px), opacidade Normal/Inteligente/Manual (valores computados), tamanhos P/M/G/XL sem overflow de documento, pin, tema escuro/claro e restauração após reiniciar o app. Confira que os dados antigos e os widgets anteriores seguem preservados.

## Evidências

- **Commits/versões:** 0.8.51 (visuais/animações seguras), 0.8.52 (opacidade desktop), 0.8.53 (conector real somente leitura + UX P1) e 0.8.54 (`e389c91e1112356526b7f2ddd84722165c21c251`, correção de accent com skin agent).
- **Automatizados:** resultados e comandos na seção "Testes automatizados e checks" (12 + 25 + 20 + 2 testes passando, 0 falhas; typecheck, lint e boundaries OK).
- **Prova de homologação em navegador real:** widget real com `skin: "agent"` e `accent: "violet"` retornou `accent: "violet"` na API e renderizou no Chromium real `wz--skin-agent wz--accent-violet wz--anim-pulse wz--speed-normal`, `--w-accent: #a78bfa`, sem `wz--accent-blue` e sem erros de console (JSON e print arquivados no arquivo local de QA, não versionado).
- **Windows real — 0.8.54 PASS:** instalação limpa do zip portátil (2.106 arquivos, hash confere com o LEIA-ME; `ProductVersion 0.8.54.0`), página com accent violet (`#a78bfa`), IA real aplicando `pink` via `change_home_widget` (tool result/API/DOM `wz--accent-pink` `#ec4899`), conector somente leitura com `Atualizar` e `Perguntar` chamando só a ferramenta de leitura e contador de perguntas, zero escrita externa, menu único/Permissões com alvos >= 44 px, opacidade Normal 100% / Inteligente 55% em repouso e 100% em hover (transição 0.14 s) / Manual 60%, tamanhos P/M/G/XL sem overflow de documento, pin e tema restaurados, segredos `[oculto]` e dados antigos preservados. Relatório, 31 prints e medições JSON estão no arquivo local de QA (não versionados); as rodadas 0.8.51–0.8.53 e o build 0.8.53 foram preservados.
- **Build Windows x64 0.8.54 (local, sem Authenticode):** `DougBot_0.8.54_x64-setup.exe` (214.584.541 bytes, SHA-256 `e2dc40af8a83fa16a85ab6fbc714f3eb1f211075e5c5ad070127cf263134f2ee`) e `DougBot_0.8.54_x64-portable.zip` (276.344.871 bytes, SHA-256 `a3671020b0b1480b3e15018b69eb1da9ab11f14cace2d06b2d1e0a43c8c40c78`), com `SHA256SUMS.txt` e `LEIA-ME.md` no arquivo de QA local. `latest.yml` confere com o instalador; `app.asar` contém `0.8.54`, `wz--accent-violet` e `wz-connector-seal`; zip validado com 2106 arquivos.
- **Vídeo/GIF de uso real no Windows:** evidência audiovisual separada, não versionada no repositório; será anexada/referenciada no PR quando a gravação final for entregue.
- **Resíduos e limites:** ver "O que falta" acima e os relatórios de QA preservados (Gmail/Drive/WhatsApp/Composio reais não conectados; MCP local de teste com dados/segredos fictícios; `WM_CLOSE` herdado; CLI free pode travar no texto final após tools MCP; logoff/logon Windows não verificado; instalador local sem Authenticode).
