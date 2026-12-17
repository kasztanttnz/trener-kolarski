#!/usr/bin/env bash
# Update a Docker (server) install to the newest version. Your data in ./data and .env are not touched.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p data/backups
cp data/coach.sqlite3 "data/backups/przed-aktualizacja-$(date +%Y%m%d-%H%M%S).sqlite3" 2>/dev/null || true
git pull --ff-only
docker compose up -d --build
echo "Zaktualizowano do wersji $(grep -m1 '^version' pyproject.toml | cut -d'"' -f2)."
