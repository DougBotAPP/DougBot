# Contributing to DougBot

<p><b>English</b> · <a href="#português">Português</a></p>

Thanks for helping. This is DougBot's official repository, and every pull request lands on it. What lands
here reaches every DougBot server that updates. How each company's own repository sits below it is in
[docs/adr/doug-0044-dougbot-official-repo.md](../docs/adr/doug-0044-dougbot-official-repo.md).

## The path of a pull request

1. **Clone this repository** (access is by invitation; ask a maintainer) and make a branch from `main`.
   Pull requests come from your branch.
   ```sh
   git clone https://github.com/DougBotAPP/dougbot.git && cd dougbot
   git switch -c fix-something
   ```
2. **Make the change, with tests.** The engineering rules are in [CLAUDE.md](../CLAUDE.md), for people and coding
   agents alike: PostgreSQL is the only required dependency, every tenant-owned table has `org_id`, keys never reach a
   client, environment variables live only in `packages/config/src/schema.ts`, and committed migrations never change.
3. **Run the checks** before you open the pull request:
   ```sh
   bun install
   bun run typecheck && bun run lint && bun run check:boundaries
   bun test path/to/file.test.ts   # the tests of what you changed, one file at a time
   ```
   Tests run on in-memory PGlite with a fake model provider: no `.env`, no Docker, no network.
4. **Sign off every commit** with `git commit -s`. It adds the line `Signed-off-by: Your Name <you@example.com>`,
   which says you have the right to send this code under the project's license
   ([Developer Certificate of Origin](https://developercertificate.org)). Forgot? `git rebase --signoff origin/main`,
   then `git push --force-with-lease`.
5. **Push the branch and open the pull request** from your branch to `main` of `DougBotAPP/dougbot`. Say what changed and
   why, and how you tested it. GitHub may hold your pull request's CI until a maintainer approves the run; maintainers
   review and merge.

## Run it locally

You need [Bun](https://bun.sh) (the version in `packageManager` in `package.json`) and a PostgreSQL 15 or newer
database with the pgvector extension, of its own: never a production one.

```sh
bun install
cp .env.example .env   # set DATABASE_URL and DOUGBOT_SECRET (openssl rand -base64 48)
bun run dev
```

The server listens on port 3000 and the web app on http://localhost:5173. The first account you create owns the
instance. More in [SELF_HOSTING.md](../SELF_HOSTING.md).

## What goes where

- **Good for everyone** (a fix, a feature, a template, a bot, a translation): a pull request here.
- **Only your company's** (your brand, a client, an integration nobody else uses): in your company's own repository, or
  behind an environment variable or a folder in `clients/` (docs/adr/doug-0032-client-code.md), off for everyone else.
- **A problem that comes from the origin project**: it can come here too; when it makes sense, we
  take it there.

## License

DougBot is AGPL-3.0 (see [LICENSE](../LICENSE), and [NOTICE](../NOTICE)). Your contribution
comes in under the same license, with your sign-off on every commit (step 4), and under the project's
[Contributor License Agreement](../CLA.md).

## Questions and security

Questions go in [issues](https://github.com/DougBotAPP/dougbot/issues) or to [dev@dougbot.app](mailto:dev@dougbot.app).
Security problems never go in a public issue: see [SECURITY.md](../SECURITY.md).

---

## Português

Obrigado por ajudar. Este é o repositório oficial do DougBot, e todo PR entra nele. O
que entra aqui chega a todo servidor do DougBot que se atualiza. Como o repositório de cada empresa se encaixa abaixo dele está
em [docs/adr/doug-0044-dougbot-official-repo.md](../docs/adr/doug-0044-dougbot-official-repo.md).

### O caminho de um PR

1. **Clone este repositório** (o acesso é por convite; peça a um mantenedor) e crie um branch a partir do `main`.
   Os PRs vêm do seu branch.
   ```sh
   git clone https://github.com/DougBotAPP/dougbot.git && cd dougbot
   git switch -c corrige-algo
   ```
2. **Faça a mudança com testes.** As regras de engenharia estão em [CLAUDE.md](../CLAUDE.md) (vale para pessoas e para
   agentes de código): PostgreSQL é a única dependência obrigatória, toda tabela de um workspace tem `org_id`, chaves
   nunca vão para o cliente, variáveis de ambiente só em `packages/config/src/schema.ts`, migração commitada não muda.
3. **Rode as verificações** antes de abrir o PR:
   ```sh
   bun install
   bun run typecheck && bun run lint && bun run check:boundaries
   bun test caminho/do/arquivo.test.ts   # os testes do que você mudou, um arquivo por vez
   ```
   Os testes rodam no PGlite em memória, com um provedor de modelo falso: sem `.env`, sem Docker, sem rede.
4. **Assine cada commit** com `git commit -s`. Isso põe a linha `Signed-off-by: Seu Nome <seu@email>`, que diz que
   você tem o direito de mandar esse código sob a licença do projeto
   ([Developer Certificate of Origin](https://developercertificate.org)). Esqueceu? `git rebase --signoff origin/main`
   e `git push --force-with-lease`.
5. **Suba o branch e abra o PR** do seu branch para o `main` de `DougBotAPP/dougbot`. Diga o que mudou e por quê, e como
   testou. O GitHub pode segurar a CI do seu PR até um mantenedor aprovar; a revisão e o merge são dos mantenedores.

### Rodar na sua máquina

Você precisa do [Bun](https://bun.sh) (a versão do `packageManager` no `package.json`) e de um PostgreSQL 15 ou mais
novo com a extensão pgvector, só para desenvolvimento: nunca um de produção.

```sh
bun install
cp .env.example .env   # preencha DATABASE_URL e DOUGBOT_SECRET (openssl rand -base64 48)
bun run dev
```

O servidor escuta na porta 3000 e o app web em http://localhost:5173. A primeira conta criada é a dona da instância.
Mais no [SELF_HOSTING.md](../SELF_HOSTING.md) (em inglês).

### O que vai para onde

- **Serve para todo mundo** (correção, recurso, template, bot, tradução): PR aqui.
- **Só da sua empresa** (marca, cliente, uma integração que ninguém mais usa): no repositório da própria empresa, ou atrás
  de uma variável de ambiente ou de uma pasta em `clients/` (docs/adr/doug-0032-client-code.md), desligado para os outros.
- **Problema que vem do projeto de origem**: pode vir aqui também; quando fizer sentido, levamos ao
  projeto de lá.

### Licença

O DougBot é AGPL-3.0 (veja [LICENSE](../LICENSE) e [NOTICE](../NOTICE)). A sua contribuição
entra sob a mesma licença, com a sua assinatura em cada commit (passo 4), e sob o
[Contrato de Licença de Contribuidor](../CLA.md) do projeto.

### Dúvidas e segurança

Dúvidas vão nas [issues](https://github.com/DougBotAPP/dougbot/issues) ou para [dev@dougbot.app](mailto:dev@dougbot.app).
Problemas de segurança nunca vão numa issue pública: veja o [SECURITY.md](../SECURITY.md).
