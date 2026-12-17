#!/usr/bin/env bash
# Build a clean package of the app to give to someone else: code only, none of your data.
# Leaves out: data/ (database, Garmin login, photos, push keys), .env (your token and keys),
# screenshots, the virtualenv, git and editor files. The recipient runs `uv run coach setup` for their own.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="dist/trener-$(date +%Y-%m-%d).zip"
mkdir -p dist
rm -f "$OUT"
zip -qr "$OUT" \
  src scripts .agents/skills/cycling-training \
  pyproject.toml uv.lock .python-version skills-lock.json \
  "Zainstaluj trenera (Mac).command" "Zainstaluj trenera (Windows).bat" \
  README.md INSTALL-PL.md Dockerfile docker-compose.yml Caddyfile .gitignore .dockerignore \
  -x '*/__pycache__/*' '*.pyc' '*.DS_Store' 'scripts/make_share.sh'
[ -f "docs/Instrukcja instalacji.pdf" ] && zip -qj "$OUT" "docs/Instrukcja instalacji.pdf"

# Safety check: refuse to finish if anything private slipped in.
TOKEN=$(grep -E '^COACH_APP_TOKEN=' .env 2>/dev/null | cut -d= -f2- || true)
LIST=$(unzip -Z1 "$OUT")
if echo "$LIST" | grep -qE '(^|/)(data|\.env|garmin_tokens|uploads)(/|$)|vapid_private|\.sqlite'; then
  echo "ERROR: private files in the package:"; echo "$LIST" | grep -E 'data/|\.env|garmin_tokens|uploads|vapid|sqlite'; rm -f "$OUT"; exit 1
fi
if [ -n "$TOKEN" ] && unzip -p "$OUT" | grep -qF "$TOKEN"; then
  echo "ERROR: your app token appears inside the package."; rm -f "$OUT"; exit 1
fi
echo "Package ready: $OUT ($(du -h "$OUT" | cut -f1), $(echo "$LIST" | wc -l | tr -d ' ') files)"
echo "Send this file to your friend together with INSTALL-PL.md instructions (also inside the zip)."
