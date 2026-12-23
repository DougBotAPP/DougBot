# DougBot no seu servidor: guia para quem foi convidado

Você foi convidado para o DougBot, o workspace onde pessoas e agentes de IA trabalham juntos. Com este convite você pode
rodar o DougBot no seu próprio servidor e usar o app no celular. Para ver o código e mandar correções (PRs), aceite o
convite do GitHub para a organização **DougBotAPP**, se recebeu um.

**No Mac ou Windows:** [baixe o app](https://dougbot.app/download). Em **Monte seu time de IA**, confira seu nome e digite seu e-mail.
Para usar no celular e com a equipe, ligue **De qualquer lugar · domínio do DougBot** antes de apertar **Começar**.
Você também pode fazer isso depois, em **Preferências › Servidores**. O app cria sua conta neste computador e já
abre o DougBot. Digitar o e-mail não vincula sua conta Google. Para entrar pelo navegador em outro aparelho,
use **Configurações › Sua conta › Adicionar uma senha**. Para o celular, você também pode usar o QR pessoal abaixo.
Se o computador dormir ou você fechar o app, o servidor para. Para deixá-lo disponível o tempo todo, use uma VPS.

## 1. Instale num servidor

O que você precisa:

- Um servidor Linux de 64 bits: amd64, ou arm64 (como a Ampere A1 da Oracle) quando a imagem publicada já trouxer as duas
  plataformas (`docker manifest inspect ghcr.io/dougbotapp/dougbot:latest` lista `arm64`). Para começar: 2 vCPUs, 4 GB de RAM e 20 GB de disco.
- Para usar o domínio do DougBot, conexão de saída por HTTPS e pela porta 7844 (UDP ou TCP). Não precisa de conta na
  Cloudflare, domínio próprio, VPN ou porta de entrada aberta. O endereço é público e a Cloudflare termina o HTTPS.
  O banco e os arquivos continuam no seu servidor.

No servidor, rode:

```sh
curl -fsSL https://dougbot.app/install | sh -s -- --network dougbot
```

O instalador oferece instalar o Docker se faltar. Quando o endereço HTTPS for confirmado, abra o **link privado do
dono**. Escolha **Continuar com Google** ou crie a conta com e-mail e senha. O link fica em `.env.owner-link` na
pasta da instalação. Não o envie a ninguém e apague o arquivo depois de criar a conta. Se o endereço não ficar
pronto, o instalador tenta restaurar o acesso anterior (local numa instalação nova).

Se aparecer um endereço local, use o comando SSH e abra o endereço `http://localhost` com a porta indicada pelo
instalador. Se você já entrava pelo Google, informe o mesmo e-mail e siga a recuperação de senha. Se o servidor não
envia e-mail, quem administra a VPS pode rodar o comando `password-link` mostrado na tela e abrir o link privado
pelo mesmo acesso SSH. Para tentar o HTTPS de novo, repita a instalação na mesma pasta com `--network dougbot`.

Para a equipe, envie **convites do workspace**, nunca o link do dono. Cada pessoa abre o convite e entra com o
e-mail convidado, sem instalar o Tailscale. O QR code do instalador só indica o servidor, não dá acesso à conta.

**Outras opções:** rode `curl -fsSL https://dougbot.app/install | sh` sem a opção de rede. Na pergunta sobre como
acessar, o padrão é **Só nesta máquina**. No terminal, escolha 1 para um domínio do DougBot ou 2 para um domínio seu
apontado para o servidor, com as portas 80 e 443 abertas.
Para o Tailscale, tecle 3 e Enter, e aperte Enter na pergunta da chave: aparece um link (e um QR code) para entrar na
sua conta e aprovar o servidor. Se o HTTPS da sua rede estiver desligado, o instalador mostra o link para ligar e
espera. Depois instale o [Tailscale](https://tailscale.com/download) no seu computador, na mesma conta. Se o Tailscale
não entrar (ninguém abriu o link, chave recusada), o DougBot liga só nesta máquina e o instalador diz como tentar de
novo.

Sem terminal interativo (cloud-init, por exemplo) não há quem abra o link: para o Tailscale, passe uma auth key dele.

```sh
curl -fsSL https://dougbot.app/install | sh -s -- --yes --tailscale-key tskey-auth-…
```

No Tailscale, abra o endereço que o instalador mostrar e crie a primeira conta: ela vira a dona do servidor.

## 2. O app no celular

1. iPhone: entre no TestFlight pelo link que o instalador mostra no fim e instale o **DougBot**. Android: o APK
   do mesmo fim de instalação.
2. Se o seu servidor está no Tailscale, instale o app do Tailscale no celular e entre na mesma conta.
3. Com o HTTPS confirmado, abra **Configurações › Sua conta › Parear celular** no computador e escaneie o QR com
   o seu celular. Esse QR entra na sua conta, vale por poucos minutos e só funciona uma vez. Não o compartilhe.
4. Se tiver só o QR do instalador, no app toque em **Meu servidor**, escaneie o QR ou digite o endereço HTTPS
   e entre com a sua própria conta. Esse QR só escolhe o servidor.

## 3. Agentes, templates e o computador dos agentes

Já vêm no DougBot o Doug (o seu braço direito), o **time Doug** (os agentes da casa e as habilidades deles; a lista
de times mostra quantos vêm na sua imagem),
os bots e as integrações. Num workspace de empresa, o time Doug inteiro é o primeiro da lista de times prontos, e os
times por negócio são recortes dele; o workspace pessoal tem os times dele. Quem já tinha o servidor instalado passa a
ver o time depois da atualização, e os agentes criados antes continuam como estavam.

Os textos do time vão dentro da imagem, que é pública: quem a baixa, e quem administra o servidor, consegue lê-los no
disco. Dentro do DougBot eles não aparecem nas telas nem na API, e os agentes não os repassam. `DOUG_TEAM_TEXTS=off`
no `.env` desliga o time. Uma imagem que você monta do código não os traz.

As chaves de IA (Claude, OpenAI, Gemini e outras) você coloca em **Configurações › IA e uso**: ficam criptografadas no
seu servidor.

Os agentes trabalham num computador: o próprio servidor (o instalador oferece isso), uma outra VPS sua ou o seu Mac. Para
conectar outro, vá em **Configurações › Computadores › Conectar computador** e rode o comando que aparece.

Para pensar com um plano (Claude, ChatGPT, Gemini) ou com os modelos grátis do OpenCode, o agente precisa do programa
desse plano no computador dele. O instalador oferece os quatro, e o DougBot instala depois com **Instalar para mim**, na
hora de conectar a IA. Num servidor, não instale como root com o comando do fabricante: ele vai para a pasta do root,
que os agentes não enxergam. No terminal, como root, use o do seu servidor:

```sh
curl -fsSL https://SEU-ENDERECO/api/machines/install.sh | sh -s -- --requirements opencode,antigravity
```

## 4. Atualizar

O dougbot.app roda sempre a versão mais nova, e a imagem que você baixa é a mesma depois de ela já estar funcionando lá.
O seu servidor se atualiza sozinho: o serviço `updater` olha a cada 5 minutos, e quando sai uma versão nova ele a
instala, espera os agentes pararem no próximo passo e volta para a anterior se a nova não subir bem
([doug-0077](adr/doug-0077-self-host-updates.md)). `docker compose logs updater` mostra o que ele fez, e
`AUTO_UPDATE=off` no `.env` desliga. Vale para Linux, Mac (Docker Desktop, OrbStack, Colima) e Windows (Docker
Desktop, pelo WSL 2 ou pelo PowerShell). O servidor que roda dentro do app DougBot, no Mac ou no Windows, se atualiza
junto com o app, quando ninguém mexe no computador por 10 minutos e nenhum agente está trabalhando, ou de madrugada.

Um servidor instalado antes do atualizador precisa de uma última atualização à mão, que já o traz. Na pasta da
instalação (`/opt/dougbot`, ou `~/dougbot`):

```sh
curl -fsSLO https://dougbot.app/install/docker-compose.yml
docker compose pull && docker compose up -d
```

Se responder "permission denied" (uma instalação feita com sudo deixa o `.env` só para o administrador), ponha `sudo`
antes do `curl` e de cada `docker compose`.

As suas configurações ficam no `.env` e não se perdem.

## 5. Mandar uma correção

Achou um problema ou quer melhorar algo? Faça um fork, mude, assine os commits com `git commit -s` e abra um PR para
`DougBotAPP/dougbot`. O passo a passo está em [.github/CONTRIBUTING.md](../.github/CONTRIBUTING.md). Quando o PR entra,
a mudança chega no dougbot.app e em todo servidor que atualizar.

## Bom saber

- O DougBot é AGPL-3.0. Você recebe o código sob essa licença; o convite é para mantermos um grupo próximo, não um
  segredo.
- Problemas: abra uma issue em https://github.com/DougBotAPP/dougbot/issues.
