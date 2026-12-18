#!/bin/sh
# Render the current stack for a Coolify resource originally installed with the old template.
# Its service name controls routing and generated secrets. No access to Docker or the resource.
set -eu
cd "$(dirname "$0")"
sed -e 's/^  dougbot:$/  agentes:/' \
    -e 's/DOUG_COMPOSE_SERVICE=dougbot/DOUG_COMPOSE_SERVICE=agentes/' \
    -e 's|http://dougbot:3000|http://agentes:3000|' \
    -e 's/POSTGRES_USER:-dougbot/POSTGRES_USER:-agentes/g' \
    -e 's/POSTGRES_DB:-dougbot/POSTGRES_DB:-agentes/g' \
    -e 's/SERVICE_URL_DOUGBOT/SERVICE_URL_AGENTES/g' \
    -e 's/SERVICE_HEX_64_DOUGBOTSECRET/SERVICE_HEX_64_AGENTESSECRET/g' \
    -e 's/DOUGBOT_SECRET/AGENTES_SECRET/g' \
    -e 's/DOUGBOT_IMAGE/AGENTES_IMAGE/g' \
    -e 's/DOUGBOT_MEMORY/AGENTES_MEMORY/g' docker-compose.yaml
