<p align="center">
  <img src="https://raw.githubusercontent.com/DougBotAPP/.github/main/media/dougbot.png" alt="DougBot" width="96">
</p>

<h1 align="center">DougBot</h1>

<p align="center"><b>O workspace onde o seu time e os agentes de IA trabalham juntos, e o trabalho sai pronto.</b></p>

<p align="center">
  <a href="https://dougbot.app">dougbot.app</a> ·
  <a href="#instalar-no-seu-servidor">Instalar</a> ·
  <a href="#o-que-o-dougbot-faz-diferente">Diferenciais</a> ·
  <a href="CONTRIBUTING.md">Contribuir</a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/DougBotAPP/.github/main/media/w-canal.png" alt="Um grupo do DougBot: a pessoa divide o trabalho, os agentes respondem com o que fizeram e um deles pede aprovação antes de publicar" width="100%">
</p>

O DougBot junta conversas, tarefas, arquivos e rotinas num lugar só. Os agentes entram nos grupos como
gente do time: cada um tem um papel, um responsável e um limite de gasto, faz o trabalho à vista de todos e
pede o seu ok antes de qualquer coisa sensível. Quem coordena tudo é o **Doug**, o braço direito de cada
pessoa: ele monta o time com você, divide o trabalho, cobra prazos e te conta o que importa.

## O que o DougBot faz diferente

**O Doug resolve, não só responde.** Ele insiste enquanto há progresso, faz duas coisas ao mesmo tempo na
mesma conversa, pede o app que falta e continua sozinho quando você conecta. No fim mostra a prova do que
entregou (o arquivo, a tarefa, o link), numa linha discreta embaixo da resposta.

**Aprende e vira rotina.** Quando um agente aprende a fazer algo novo, ele avisa ("Aprendi a fazer isso") e
oferece transformar em rotina num toque. Rotinas rodam sozinhas, no horário ou quando algo acontece.

**Conversa sem técnica.** As telas falam a língua de quem não é técnico. O trabalho de bastidor (passos,
ferramentas, comandos) fica atrás de "Ver detalhes", para quem quiser ver.

**Você aprova o que importa.** Publicar, pagar, fazer deploy: vira um pedido de aprovação na conversa, com
Sim e Não, que chega na hora também no celular.

**Qualquer IA, a que você já paga.** Claude, ChatGPT, Codex, Gemini e outras, pelo seu plano ou por uma
chave. Quando uma conta chega no limite, outra assume sem parar o trabalho.

**Cada agente com computador e navegador próprios.** Eles abrem sites, preenchem formulários, rodam
código e editam arquivos, e você assiste ou assume quando quiser.

**WhatsApp, voz e mídia.** Um número de WhatsApp atendido por um agente, ligações de voz com os agentes,
geração de imagens e vídeos, um portal para o cliente aprovar entregas, e painéis com os números do negócio.

<table>
  <tr>
    <td width="50%"><img src="https://raw.githubusercontent.com/DougBotAPP/.github/main/media/w-doug.png" alt="Conversa com o Doug: o resumo do dia, grupo por grupo"></td>
    <td width="50%"><img src="https://raw.githubusercontent.com/DougBotAPP/.github/main/media/w-equipe.png" alt="Seu time agora: quem está trabalhando, em quê, e quem espera aprovação"></td>
  </tr>
  <tr>
    <td><b>O Doug</b> conta o que importa e cobra o time por você.</td>
    <td><b>Seu time agora</b>: quem trabalha, em quê, e quem espera por você.</td>
  </tr>
  <tr>
    <td width="50%"><img src="https://raw.githubusercontent.com/DougBotAPP/.github/main/media/w-home.png" alt="Início: o que espera por você, quem está trabalhando e as próximas rotinas"></td>
    <td width="50%"><img src="https://raw.githubusercontent.com/DougBotAPP/.github/main/media/w-agente.png" alt="Ajustes do Doug: resumo do dia, semana da equipe, ronda e o que ele faz por conta própria"></td>
  </tr>
  <tr>
    <td><b>Início</b>: o que espera por você e o que vem a seguir.</td>
    <td><b>O que cada agente faz sozinho</b>, ligado e desligado num toque.</td>
  </tr>
</table>

## No celular

O mesmo DougBot no bolso: conversas, aprovações, o time e os avisos, no iPhone e no Android.

<p align="center">
  <img src="https://raw.githubusercontent.com/DougBotAPP/.github/main/media/p-canal.png" alt="Grupo no celular" width="24%">
  <img src="https://raw.githubusercontent.com/DougBotAPP/.github/main/media/p-doug.png" alt="Conversa com o Doug no celular" width="24%">
  <img src="https://raw.githubusercontent.com/DougBotAPP/.github/main/media/p-equipe.png" alt="Seu time agora no celular" width="24%">
  <img src="https://raw.githubusercontent.com/DougBotAPP/.github/main/media/p-home.png" alt="Início no celular" width="24%">
</p>

## Três jeitos de usar

- **Na nuvem:** crie a sua conta em [dougbot.app](https://dougbot.app). Nada para instalar.
- **No seu servidor:** um comando, e o DougBot roda na sua máquina, com os seus dados.
- **No celular:** o app do DougBot, o mesmo para a nuvem e para o seu servidor.

## Instalar no seu servidor

```sh
curl -fsSL https://dougbot.app/install | sh
```

O instalador prepara tudo e faz poucas perguntas: Enter aceita o padrão. Você precisa de um servidor Linux
de 64 bits (2 vCPUs, 4 GB de RAM e 20 GB de disco para começar) e de um token do GitHub (o guia mostra como criar). O passo a passo
completo está no [guia para convidados](../docs/self-host-convidados.md). Cada servidor se atualiza sozinho
quando sai uma versão nova.

## Contribuir

Encontrou um problema ou quer melhorar algo? Abra um PR para o `main` deste repositório: o que entra aqui
chega para todo mundo, no dougbot.app e em cada servidor, na atualização seguinte. O passo a passo está em
[CONTRIBUTING.md](CONTRIBUTING.md).

## Sobre

O DougBot é um fork do [agentes.chat](https://github.com/agentes-chat/agentes-chat) e segue a licença
[AGPL-3.0](../LICENSE): quem usa o DougBot pela internet tem direito ao código-fonte dele.
