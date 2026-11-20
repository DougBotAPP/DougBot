# Como contribuir com o DougBot

Obrigado por ajudar. Este é o repositório oficial do DougBot: o que entra aqui chega ao dougbot.app e ao servidor de
cada pessoa que instalou o DougBot. Como ele se encaixa entre o agentes.chat e os forks de cada empresa está em
[docs/adr/doug-0044-dougbot-official-repo.md](../docs/adr/doug-0044-dougbot-official-repo.md).

## O caminho de um PR

1. **Faça um fork** deste repositório (botão Fork, no alto da página). Você entra com acesso de leitura; os PRs vêm do
   seu fork.
2. **Clone o seu fork e crie um branch** a partir do `main`:
   ```sh
   git clone https://github.com/<seu-usuario>/dougbot.git && cd dougbot
   git remote add oficial https://github.com/dougbot-app/dougbot.git
   git switch -c corrige-algo
   ```
3. **Faça a mudança com testes.** As regras de engenharia estão em [CLAUDE.md](../CLAUDE.md) (vale para pessoas e para
   agentes de código): PostgreSQL é a única dependência, toda tabela tem `org_id`, chaves nunca vão para o cliente,
   variáveis de ambiente só em `packages/config/src/schema.ts`, migração commitada não muda.
4. **Rode as verificações** antes de abrir o PR:
   ```sh
   bun install
   bun run typecheck && bun run lint && bun run check:boundaries
   bun test caminho/do/arquivo.test.ts   # os testes do que você mudou, um arquivo por vez
   ```
5. **Assine cada commit** com `git commit -s`. Isso põe a linha `Signed-off-by: Seu Nome <seu@email>`, que diz que
   você tem o direito de mandar esse código sob a licença do projeto
   ([Developer Certificate of Origin](https://developercertificate.org)). Esqueceu? `git rebase --signoff oficial/main`
   e `git push --force-with-lease`.
6. **Abra o PR** do seu branch para o `main` de `dougbot-app/dougbot`. Diga o que mudou e por quê, e como testou. A CI
   do seu PR só roda depois que um mantenedor aprova; o merge é dos mantenedores.

## O que vai para onde

- **Serve para todo mundo** (correção, recurso, template, bot, tradução): PR aqui.
- **Só da sua empresa** (marca, cliente, uma integração que ninguém mais usa): no seu próprio fork, ou atrás de uma
  variável de ambiente ou de uma pasta em `clients/` (ADR doug-0032), desligado para os outros.
- **Problema do agentes.chat em si:** pode vir aqui também; quando fizer sentido, levamos ao projeto de lá.

## Licença

O DougBot é AGPL-3.0 (veja [LICENSE](../LICENSE) e [NOTICE](../NOTICE)): um fork do
[agentes.chat](https://github.com/agentes-chat/agentes-chat) da Codari Global, LLC. A sua contribuição entra sob a
mesma licença. O [CLA.md](../CLA.md) na raiz é o contrato do agentes.chat com a Codari e não vale para PRs daqui.

## Problemas de segurança

Não abra issue pública: escreva para os mantenedores pelo GitHub (Security › Report a vulnerability) ou direto para quem
te convidou.
