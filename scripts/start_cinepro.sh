#!/usr/bin/env bash
# Start the CinePro Core OMSS sidecar (second-stage Direct Stream fallback engine).
# CineJoy's CineProEngine adapter (providers/streamEngine/CineProEngine.js) talks to it.
#
# Dev:           ./scripts/start_cinepro.sh
# Production:    docker run -p 3210:3000 -e TMDB_API_KEY=<key> ghcr.io/cinepro-org/core:latest
#                (then set CINEPRO_URL / CINEPRO_PUBLIC_URL in .env accordingly)

set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"          # streamx-backend/
CORE_DIR="$DIR/../research/core"
PORT="${CINEPRO_PORT:-3210}"

if [ ! -d "$CORE_DIR" ]; then
  echo "CinePro Core repo not found at $CORE_DIR (clone: git clone --depth 1 https://github.com/cinepro-org/core)" >&2
  exit 1
fi

TMDB_API_KEY="${TMDB_API_KEY:-$(grep -m1 '^TMDB_API_KEY=' "$DIR/.env" 2>/dev/null | cut -d= -f2- | tr -d '\r')}"
export NODE_OPTIONS="--dns-result-order=ipv4first"   # IPv6-first DNS breaks TMDB fetches on some hosts
cd "$CORE_DIR"
[ -d node_modules ] || npm install --ignore-scripts

echo "Starting CinePro Core sidecar on port $PORT..."
exec npx tsx src/server.ts
