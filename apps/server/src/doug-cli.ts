import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  psQuote,
  psText,
  RUNNER_BUN_SHA256,
  RUNNER_BUN_VERSION,
  RUNNER_BUN_WINDOWS_SHA256,
  shQuote,
  withoutTrailingSlashes,
} from "../runner/install-script";
import { createPrecompressedStatic } from "./http/static-assets";

/**
 * Installing the `doug` command (packages/cli, docs/adr/doug-0220-local-folder-and-cli.md) from this very server, of
 * this server's build and pointed at it:
 *
 *   curl -fsSL <PUBLIC_URL>/install/doug.sh | sh
 *   irm <PUBLIC_URL>/install/doug.ps1 | iex
 *
 * Both find a Node.js or a Bun this computer already has (the DougBot app's own included), or fetch the Bun the
 * runner's installer pins, checked by its SHA-256, into the command's folder. No administrator, nothing outside the
 * person's home. Placing the command is the program's own work (`doug install`, packages/cli/src/install.ts).
 */

const shas = Object.entries(RUNNER_BUN_SHA256)
  .map(([target, sha]) => `    ${target}) BUN_SHA256=${sha} ;;`)
  .join("\n");

export function dougInstallSh(publicUrl: string): string {
  const server = shQuote(withoutTrailingSlashes(publicUrl.trim()));
  return `#!/bin/sh
# Installs doug: DougBot from the terminal. Usage: curl -fsSL <server>/install/doug.sh | sh
set -eu

SERVER=${server}
BUN_VERSION=${RUNNER_BUN_VERSION}

case "\${DOUGBOT_LANG:-\${LC_ALL:-\${LC_MESSAGES:-\${LANG:-}}}}" in pt*|PT*) PT=1 ;; *) PT="" ;; esac
fail() {
  if [ -n "$PT" ]; then printf 'doug: %s\\n' "$2" >&2; else printf 'doug: %s\\n' "$1" >&2; fi
  exit 1
}
say() { if [ -n "$PT" ]; then printf '%s\\n' "$2"; else printf '%s\\n' "$1"; fi; }

download() {
  if command -v curl >/dev/null 2>&1; then curl -fsSL --retry 3 --retry-delay 2 "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then wget -q --tries=3 --waitretry=2 -O "$2" "$1"
  else fail "curl or wget is needed." "Precisa do curl ou do wget."; fi
}
sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d ' ' -f 1
}
unpack() {
  if command -v unzip >/dev/null 2>&1; then unzip -q -o "$1" -d "$2"
  elif command -v python3 >/dev/null 2>&1; then python3 -m zipfile -e "$1" "$2"
  else return 1; fi
}
new_enough() { "$1" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)' >/dev/null 2>&1; }

# The DougBot app's own program, which allows folders for the agents on this computer and is a Bun when told so.
find_app() {
  APP=""
  for A in "/Applications/DougBot.app/Contents/Resources/bin/dougbot-runner" \\
    "$HOME/Applications/DougBot.app/Contents/Resources/bin/dougbot-runner" \\
    /opt/DougBot/resources/bin/dougbot-runner; do
    if [ -x "$A" ]; then APP="$A"; return 0; fi
  done
}

# In RUNTIME: what runs it. Empty when this computer has nothing that does.
find_runtime() {
  RUNTIME=""
  for R in node bun; do
    R=$(command -v "$R" 2>/dev/null) || continue
    case "$R" in /*) ;; *) continue ;; esac
    if new_enough "$R"; then RUNTIME="$R"; return 0; fi
  done
  for R in "$PROGRAM/bun" "$HOME/.dougbot-runner/runtime/bun" "$HOME/.bun/bin/bun"; do
    if [ -x "$R" ] && new_enough "$R"; then RUNTIME="$R"; return 0; fi
  done
  if [ -n "$APP" ] && BUN_BE_BUN=1 "$APP" -e 'process.exit(0)' >/dev/null 2>&1; then RUNTIME="$APP"; fi
}

fetch_bun() {
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64|Linux-amd64)
      BUN_TARGET=linux-x64
      # Bun's default x64 build needs AVX2.
      grep -qw avx2 /proc/cpuinfo 2>/dev/null || BUN_TARGET=linux-x64-baseline ;;
    Linux-aarch64|Linux-arm64) BUN_TARGET=linux-aarch64 ;;
    Darwin-x86_64) BUN_TARGET=darwin-x64-baseline ;;
    Darwin-arm64) BUN_TARGET=darwin-aarch64 ;;
    *) fail "Install Node.js 18 or newer (https://nodejs.org) and try again." "Instale o Node.js 18 ou mais novo (https://nodejs.org) e tente de novo." ;;
  esac
  case "$BUN_TARGET" in
${shas}
  esac
  say "Downloading Bun $BUN_VERSION, which runs it…" "Baixando o Bun $BUN_VERSION, que roda o comando…"
  download "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-$BUN_TARGET.zip" "$WORK/bun.zip" ||
    fail "The download failed. Try again." "O download falhou. Tente de novo."
  [ "$(sha256 "$WORK/bun.zip")" = "$BUN_SHA256" ] ||
    fail "The download didn't match its checksum, so nothing was installed." "O download não confere com o esperado, então nada foi instalado."
  unpack "$WORK/bun.zip" "$WORK" ||
    fail "Unpacking it needs unzip or python3." "Para descompactar, precisa do unzip ou do python3."
  mkdir -p "$PROGRAM"
  cp "$WORK/bun-$BUN_TARGET/bun" "$PROGRAM/bun.new"
  chmod 755 "$PROGRAM/bun.new"
  mv -f "$PROGRAM/bun.new" "$PROGRAM/bun"
  RUNTIME="$PROGRAM/bun"
  new_enough "$RUNTIME" ||
    fail "Install Node.js 18 or newer (https://nodejs.org) and try again." "Instale o Node.js 18 ou mais novo (https://nodejs.org) e tente de novo."
}

run_doug() {
  case "$RUNTIME" in
    *-runner) BUN_BE_BUN=1 "$RUNTIME" "$@" ;;
    *) "$RUNTIME" "$@" ;;
  esac
}

main() {
  [ -n "\${HOME:-}" ] || fail "HOME isn't set." "A variável HOME não está definida."
  PROGRAM="\${XDG_DATA_HOME:-$HOME/.local/share}/doug"
  WORK=$(mktemp -d)
  trap 'rm -rf "$WORK"' EXIT
  # A Bun reads the settings of the folder it starts in, and the person may be in a project's.
  cd "$WORK"
  download "$SERVER/install/doug.js" "$WORK/doug.js" ||
    fail "$SERVER didn't answer, or needs DougBot's update." "$SERVER não respondeu, ou precisa da atualização do DougBot."
  case "$(head -n 1 "$WORK/doug.js")" in
    '#!/usr/bin/env node') ;;
    *) fail "$SERVER answered with something else, so nothing was installed." "$SERVER respondeu outra coisa, então nada foi instalado." ;;
  esac
  find_app
  find_runtime
  [ -n "$RUNTIME" ] || fetch_bun
  set -- install --server "$SERVER" --runtime "$RUNTIME"
  if [ -n "$APP" ]; then set -- "$@" --runner "$APP"; fi
  run_doug "$WORK/doug.js" "$@"
  # Signing in needs the person: only with a terminal, which a pipe into sh leaves at /dev/tty.
  if [ -z "\${DOUG_NO_LOGIN:-}" ] && [ -t 1 ] && (exec </dev/tty) 2>/dev/null; then
    cd "$HOME"
    run_doug "$PROGRAM/doug.js" login --server "$SERVER" </dev/tty
  fi
}

main "$@"
`;
}

export function dougInstallPs1(publicUrl: string): string {
  const say = (en: string, pt: string) => `$(if ($Pt) { ${psText(pt)} } else { ${psText(en)} })`;
  return `# Installs doug: DougBot from the terminal. Usage: irm <server>/install/doug.ps1 | iex

function Install-Doug {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $Server = ${psQuote(withoutTrailingSlashes(publicUrl.trim()))}
  $BunVersion = ${psQuote(RUNNER_BUN_VERSION)}
  $Pt = $env:DOUGBOT_LANG -like 'pt*' -or (-not $env:DOUGBOT_LANG -and (Get-UICulture).Name -like 'pt*')
  if (-not $env:DOUGBOT_LANG) { $env:DOUGBOT_LANG = if ($Pt) { 'pt' } else { 'en' } }
  $Program = Join-Path $env:LOCALAPPDATA 'Programs\\doug'
  $Work = Join-Path ([IO.Path]::GetTempPath()) ('doug-' + [guid]::NewGuid())
  New-Item -ItemType Directory -Path $Work | Out-Null
  # A Bun reads the settings of the folder it starts in, and the person may be in a project's.
  Push-Location $Work
  function NewEnough([string]$Path) {
    try { & $Path -e 'process.exit(Number(process.versions.node.split(String.fromCharCode(46))[0]) >= 18 ? 0 : 1)' 2>$null | Out-Null; return $LASTEXITCODE -eq 0 } catch { return $false }
  }
  try {
    $File = Join-Path $Work 'doug.js'
    Invoke-WebRequest -UseBasicParsing -Uri "$Server/install/doug.js" -OutFile $File
    if ((Get-Content -TotalCount 1 $File) -ne '#!/usr/bin/env node') { throw ${say("The server answered with something else, so nothing was installed.", "O servidor respondeu outra coisa, então nada foi instalado.")} }
    $Runtime = $null
    $Found = @('node', 'bun') | ForEach-Object { Get-Command "$_.exe" -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source }
    $Found = @($Found) + @((Join-Path $Program 'bun.exe'), (Join-Path $env:USERPROFILE '.dougbot-runner\\runtime\\bun.exe'), (Join-Path $env:USERPROFILE '.bun\\bin\\bun.exe'))
    foreach ($One in $Found) { if ($One -and (Test-Path $One) -and (NewEnough $One)) { $Runtime = $One; break } }
    $App = Join-Path $env:LOCALAPPDATA 'Programs\\DougBot\\resources\\bin\\dougbot-runner.exe'
    if (-not (Test-Path $App)) { $App = $null }
    if (-not $Runtime) {
      $Arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
      switch ($Arch) {
        'AMD64' { $Target = 'windows-x64-baseline'; $Sha = ${psQuote(RUNNER_BUN_WINDOWS_SHA256["windows-x64-baseline"])} }
        'ARM64' { $Target = 'windows-aarch64'; $Sha = ${psQuote(RUNNER_BUN_WINDOWS_SHA256["windows-aarch64"])} }
        default { throw ${say("Install Node.js 18 or newer (https://nodejs.org) and try again.", "Instale o Node.js 18 ou mais novo (https://nodejs.org) e tente de novo.")} }
      }
      Write-Host ${say("Downloading Bun, which runs it...", "Baixando o Bun, que roda o comando...")}
      $Zip = Join-Path $Work 'bun.zip'
      Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/oven-sh/bun/releases/download/bun-v$BunVersion/bun-$Target.zip" -OutFile $Zip
      if ((Get-FileHash -Algorithm SHA256 $Zip).Hash.ToLower() -ne $Sha) { throw ${say("The download didn't match its checksum, so nothing was installed.", "O download não confere com o esperado, então nada foi instalado.")} }
      Expand-Archive -Path $Zip -DestinationPath $Work -Force
      New-Item -ItemType Directory -Force -Path $Program | Out-Null
      $Runtime = Join-Path $Program 'bun.exe'
      Copy-Item -Force (Join-Path $Work "bun-$Target\\bun.exe") $Runtime
    }
    $Words = @('install', '--server', $Server, '--runtime', $Runtime)
    if ($App) { $Words += @('--runner', $App) }
    & $Runtime $File @Words
    if ($LASTEXITCODE -ne 0) { return }
    if (-not $env:DOUG_NO_LOGIN -and [Environment]::UserInteractive -and -not [Console]::IsInputRedirected) {
      Push-Location $env:USERPROFILE
      try { & $Runtime (Join-Path $Program 'doug.js') login --server $Server } finally { Pop-Location }
    }
  } finally {
    Pop-Location
    Remove-Item -Recurse -Force $Work -ErrorAction SilentlyContinue
  }
}

try { Install-Doug } catch { Write-Host "doug: $($_.Exception.Message)" -ForegroundColor Red }
`;
}

/** `/install/doug.js` as this image built it, and the two installers. Never the web app's page when missing. */
export function registerDougCli(app: OpenAPIHono, options: { webDir: string; publicUrl: string }): void {
  const dougStatic = createPrecompressedStatic({ root: options.webDir, path: "install/doug.js" });
  const text = (type: string) => ({ "content-type": `${type}; charset=utf-8`, "cache-control": "no-cache" });
  app.get("/install/doug.js", async (c) => {
    const res = await dougStatic(c, async () => {});
    if (!res) return c.text("Not found", 404);
    res.headers.set("cache-control", "no-cache");
    res.headers.set("content-type", "text/javascript; charset=utf-8");
    return res;
  });
  app.get("/install/doug.sh", (c) => c.body(dougInstallSh(options.publicUrl), 200, text("text/x-shellscript")));
  app.get("/install/doug.ps1", (c) => c.body(dougInstallPs1(options.publicUrl), 200, text("text/plain")));
}
