# DougBot no seu servidor: guia para quem foi convidado

Você foi convidado para o DougBot, o workspace onde pessoas e agentes de IA trabalham juntos. Com este convite você pode
rodar o DougBot no seu próprio servidor, usar o app no celular e mandar correções (PRs) que chegam para todo mundo.

Prefere não instalar nada? Crie a sua conta em https://dougbot.app: é o mesmo DougBot, num servidor compartilhado.

## 1. Aceite o convite no GitHub

Chega um e-mail do GitHub para a organização **dougbot-app**. Aceite. Depois disso você vê o código em
https://github.com/dougbot-app/dougbot e pode baixar a imagem do DougBot.

## 2. Crie um token para baixar a imagem

A imagem do DougBot é privada, só para convidados. O instalador pede um token seu, uma vez:

1. Abra https://github.com/settings/tokens/new (token **classic**).
2. Nome: `dougbot-servidor`. Validade: a que preferir.
3. Marque só **read:packages**.
4. Clique em **Generate token** e copie o `ghp_…`. Ele aparece uma vez.

## 3. Instale num servidor

O que você precisa:

- Um servidor Linux de 64 bits (amd64; arm64 ainda não). Para começar: 2 vCPUs, 4 GB de RAM e 20 GB de disco.
- Uma conta grátis no [Tailscale](https://login.tailscale.com/start), para ter HTTPS privado sem domínio nem porta
  aberta. Ou um domínio apontado para o servidor, com as portas 80 e 443 abertas.

No servidor, rode:

```sh
curl -fsSL https://dougbot.app/install | sh
```

Ele instala o Docker se faltar, pede o seu **usuário do GitHub** e o **token** do passo 2 (o token não aparece na
tela), e faz algumas perguntas: Enter aceita o padrão em cada uma. Para o Tailscale, siga o
[Quick start do SELF_HOSTING.md](../SELF_HOSTING.md) (passos 1 a 3: MagicDNS, HTTPS e uma auth key).

Sem terminal interativo (cloud-init, por exemplo), passe tudo junto:

```sh
curl -fsSL https://dougbot.app/install | sh -s -- --yes --github seu-usuario:ghp_xxx
```

No fim ele mostra o endereço do seu DougBot e um QR code. Abra o endereço e crie a primeira conta: ela vira a dona do
servidor.

## 4. O app no celular

1. iPhone: entre no TestFlight pelo link que você recebeu junto com o convite e instale o **DougBot**. Android: o APK
   que vem no mesmo convite.
2. Se o seu servidor está no Tailscale, instale o app do Tailscale no celular e entre na mesma conta.
3. No app, na tela de entrada, toque em **Servidor: DougBot · Trocar** e escaneie o QR code (ou digite o endereço do
   seu servidor). No site, **Abrir no celular** (no menu da sua conta) mostra um QR code que já entra logado.

## 5. Agentes, templates e o computador dos agentes

Já vem tudo no DougBot: os templates de time (o time do Doug incluído), os bots e as integrações. As chaves de IA (Claude, OpenAI,
Gemini e outras) você coloca em **Configurações › IA e uso**: ficam criptografadas no seu servidor.

Os agentes trabalham num computador: o próprio servidor (o instalador oferece isso), uma outra VPS sua ou o seu Mac. Para
conectar outro, vá em **Configurações › Computadores › Conectar computador** e rode o comando que aparece.

## 6. Atualizar

O dougbot.app roda sempre a versão mais nova, e a imagem que você baixa é a mesma depois de ela já estar funcionando lá.
Para atualizar o seu servidor, na pasta da instalação (`/opt/agentes`, ou `~/agentes`):

```sh
curl -fsSLO https://dougbot.app/install/docker-compose.yml
docker compose pull && docker compose up -d
```

As suas configurações ficam no `.env` e não se perdem. Quer que atualize sozinho? Ponha essas duas linhas num cron
diário.

## 7. Mandar uma correção

Achou um problema ou quer melhorar algo? Faça um fork, mude, assine os commits com `git commit -s` e abra um PR para
`dougbot-app/dougbot`. O passo a passo está em [.github/CONTRIBUTING.md](../.github/CONTRIBUTING.md). Quando o PR entra,
a mudança chega no dougbot.app e em todo servidor que atualizar.

## Bom saber

- O DougBot é AGPL-3.0. Você recebe o código sob essa licença; o convite é para mantermos um grupo próximo, não um
  segredo.
- Problemas: abra uma issue em https://github.com/dougbot-app/dougbot/issues.
