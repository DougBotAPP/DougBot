<p align="center">
  <img src="apps/web/public/icon-512.png" alt="DougBot" width="96">
</p>

<h1 align="center">DougBot</h1>

<p align="center"><b>The open-source workspace where your team and AI agents work together, and the work gets done.</b></p>

<p align="center">
  <a href="https://dougbot.app">dougbot.app</a> ·
  <a href=".github/README.md">The full page</a> ·
  <a href=".github/README.pt-BR.md">Em português</a> ·
  <a href=".github/CONTRIBUTING.md">Contribute</a>
</p>

The repository's page, with screens and everything DougBot does, is [.github/README.md](.github/README.md)
([em português](.github/README.pt-BR.md)).

## Try DougBot on your computer

[Download the desktop app](https://dougbot.app/download) for Mac, Windows or Linux. Enter your name and email,
then open DougBot on this computer only. DougBot runs while the app is open.
You don't need Docker or a separate server.

## Run it on a Linux VPS

For a **public HTTPS address** through Cloudflare, run this on a fresh 64-bit Linux VPS. It installs Docker if
needed, skips the questions and leaves the agents' computer off.

```sh
curl -fsSL https://dougbot.app/install/vps/en | sh
```

Lost the terminal? Run the same command again to recover access to a healthy server without restarting it.

Open the **private owner link** in the terminal to create your account. Never share that link.

For **guided setup or private access**, use the command below. Press Enter at the network prompt to keep DougBot
on this machine only, or choose Tailscale for a private network.

```sh
curl -fsSL https://dougbot.app/install | sh
```

For English, add `-s -- --lang en` after `sh` in the guided command. See [SELF_HOSTING.md](SELF_HOSTING.md) for all options.

## Get help from our team

[Join the implementation list](https://dougbot.app/#lista) for setup on your company's own server, custom agents
and ongoing support.

On your phone: DougBot for iPhone is on the [App Store](https://apps.apple.com/us/app/dougbot/id6834280635).

<p align="center">
  <a href="https://apps.apple.com/us/app/dougbot/id6834280635"><img src="https://img.shields.io/badge/Download_on_the-App_Store-000000?style=for-the-badge&logo=apple&logoColor=white" alt="Download DougBot on the App Store"></a>
</p>

How the code is organized, for people and coding agents: [CLAUDE.md](CLAUDE.md). Help:
[issues](https://github.com/DougBotAPP/dougbot/issues) or [dev@dougbot.app](mailto:dev@dougbot.app)
([SUPPORT.md](SUPPORT.md)); security reports: [SECURITY.md](SECURITY.md).

## Credits

<sub>DougBot is licensed under the <a href="LICENSE">AGPL-3.0</a>. Based on agentes.chat by Codari Global, LLC (<a href="NOTICE">NOTICE</a>).</sub>
