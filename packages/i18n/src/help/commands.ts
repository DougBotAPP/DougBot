/** Commands to copy verbatim in every translation. Each block belongs to its own page. */
const commands = {
  dump: 'BUN_BE_BUN=1 "$(find /Applications/DougBot.app/Contents -type f -name agentes-runner)" \\\n  ~/.dougbot/app/current/server/native.js db dump --data ~/.dougbot --out dougbot.sql',
  install: "curl -fsSL https://dougbot.app/install | sh",
  setup:
    'docker run --rm -it --user "$(id -u):$(id -g)" -v "$PWD":/work -w /work ghcr.io/dougbotapp/dougbot:latest setup',
  emailLog: "docker compose logs dougbot | grep 'email (not sent'",
  connectComputer: "curl -fsSL https://dougbot.app/install | sh -s -- --computer yes",
  backup:
    "S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com\nS3_ACCESS_KEY_ID=…\nS3_SECRET_ACCESS_KEY=…\nS3_BACKUP_BUCKET=dougbot-backups\nCOMPOSE_PROFILES=tailscale,backup",
  restore:
    "docker compose stop dougbot\ndocker compose exec -T postgres dropdb -U dougbot --force dougbot\ndocker compose exec -T postgres createdb -U dougbot dougbot\ndocker compose exec -T postgres pg_restore -U dougbot -d dougbot --exit-on-error < dougbot.dump\ndocker compose start dougbot",
  upgrade: "curl -fsSLO https://dougbot.app/install/docker-compose.yml\ndocker compose pull\ndocker compose up -d",
};

export const command = (name: keyof typeof commands) => ({ code: commands[name] });
