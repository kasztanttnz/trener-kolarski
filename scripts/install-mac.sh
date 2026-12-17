#!/usr/bin/env bash
# One-step installer for macOS: installs what's missing, prepares the app, starts it in the background,
# turns on the Tailscale address for the iPhone, and opens the app. Safe to run again (skips what's done).
set -uo pipefail

# Filled in once the shared repository exists; then a zip copy becomes an auto-updating git copy in ~/trener.
REPO_URL="https://github.com/kasztanttnz/trener-kolarski.git"

APP="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

bold() { printf '\n\033[1m%s\033[0m\n' "$*"; }
ok() { printf '  ✓ %s\n' "$*"; }
info() { printf '  %s\n' "$*"; }
fail() { printf '\n\033[31m✗ %s\033[0m\n' "$*"; printf '\nNaciśnij Enter, żeby zamknąć.'; read -r _; exit 1; }
wait_enter() { printf '  → %s Potem naciśnij Enter. ' "$*"; read -r _; }

bold "Trener kolarski – instalacja"
info "Zajmie to kilka minut. Nie zamykaj tego okna."

# 1. Tailscale (address for the phone)
bold "1/7 Tailscale"
TS=""
for c in "$(command -v tailscale 2>/dev/null)" /Applications/Tailscale.app/Contents/MacOS/Tailscale /usr/local/bin/tailscale; do
  [ -n "$c" ] && [ -x "$c" ] && TS="$c" && break
done
while [ -z "$TS" ]; do
  info "Tailscale nie jest zainstalowany. Otwieram stronę pobierania."
  open "https://tailscale.com/download/mac"
  wait_enter "Zainstaluj Tailscale, otwórz go i zaloguj się."
  [ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ] && TS=/Applications/Tailscale.app/Contents/MacOS/Tailscale
done
ts_running() { "$TS" status --json 2>/dev/null | grep -q '"BackendState": *"Running"'; }
until ts_running; do
  open -a Tailscale 2>/dev/null
  wait_enter "Zaloguj się w Tailscale (ikona w pasku menu u góry ekranu → Log in)."
done
ok "Tailscale działa"

# 2. git (Apple's command line tools)
bold "2/7 Narzędzia Apple (git)"
if ! xcode-select -p >/dev/null 2>&1; then
  info "Instaluję narzędzia wiersza poleceń Apple – w okienku kliknij „Zainstaluj”."
  xcode-select --install >/dev/null 2>&1
  until xcode-select -p >/dev/null 2>&1; do sleep 5; done
fi
ok "git jest gotowy"

# 3. uv
bold "3/7 uv"
if ! command -v uv >/dev/null 2>&1; then
  curl -LsSf https://astral.sh/uv/install.sh | sh >/dev/null || fail "Nie udało się zainstalować uv."
fi
command -v uv >/dev/null 2>&1 || fail "Nie znaleziono uv po instalacji."
ok "uv jest gotowy"

# 4. Claude Code
bold "4/7 Claude Code"
if ! command -v claude >/dev/null 2>&1; then
  curl -fsSL https://claude.ai/install.sh | bash >/dev/null || fail "Nie udało się zainstalować Claude Code."
fi
command -v claude >/dev/null 2>&1 || fail "Nie znaleziono Claude Code po instalacji."
ok "Claude Code jest gotowy (konto podłączysz w aplikacji)"

# 5. The app
bold "5/7 Aplikacja"
SRC="$APP"  # where the installer was started from (e.g. the unzipped package, which may contain klucz-api.txt)
if [ -n "$REPO_URL" ] && [ ! -d "$APP/.git" ]; then
  # A copy from a zip: use an auto-updating copy from the shared repository instead.
  if [ ! -d "$HOME/trener/.git" ]; then
    git clone --quiet "$REPO_URL" "$HOME/trener" || fail "Nie udało się pobrać aplikacji z $REPO_URL."
  fi
  APP="$HOME/trener"
elif [ ! -d "$APP/.git" ] && [ "$APP" != "$HOME/trener" ]; then
  # From a zip (e.g. in Downloads): keep the app in a fixed place, ~/trener.
  [ -e "$HOME/trener" ] || cp -R "$APP" "$HOME/trener" || fail "Nie udało się skopiować aplikacji do ~/trener."
  APP="$HOME/trener"
fi
cd "$APP" || fail "Brak folderu aplikacji."
uv run --quiet coach setup >/dev/null || fail "Przygotowanie aplikacji się nie udało."
scripts/install-mac-service.sh >/dev/null || fail "Nie udało się uruchomić usługi."
ok "Aplikacja działa w tle (folder: $APP)"
# A private package from the organiser may contain an API key: connect it, then remove the file.
if [ -f "$SRC/klucz-api.txt" ]; then
  if uv run --quiet coach set-api-key "$SRC/klucz-api.txt" >/dev/null 2>&1; then
    ok "Trener podłączony (dostęp od osoby, która udostępniła Ci aplikację)"
    API_READY=1
  else
    info "Klucz API z paczki nie działa – zaloguj się swoim kontem w Profil → Konto Claude."
  fi
  rm -f "$SRC/klucz-api.txt" "$APP/klucz-api.txt"
fi

# 6. Public HTTPS address for the iPhone
bold "6/7 Adres dla iPhone'a"
OUT="$(mktemp)"
"$TS" funnel --bg 8787 >"$OUT" 2>&1 &
FPID=$!
opened=""
for _ in $(seq 1 600); do
  if [ -z "$opened" ] && grep -q "login.tailscale.com" "$OUT"; then
    link="$(grep -o 'https://login.tailscale.com[^ ]*' "$OUT" | head -1)"
    info "Tailscale prosi o włączenie Funnel. Otwieram stronę – kliknij tam „Enable”."
    open "$link"; opened=1
  fi
  kill -0 "$FPID" 2>/dev/null || break
  sleep 1
done
wait "$FPID" 2>/dev/null
DNS="$("$TS" status --json 2>/dev/null | python3 -c 'import sys,json; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))' 2>/dev/null)"
[ -n "$DNS" ] || fail "Nie udało się odczytać adresu z Tailscale. Uruchom instalator ponownie."
URL="https://$DNS"
if grep -q '^COACH_VAPID_SUBJECT=' .env; then
  sed -i '' "s#^COACH_VAPID_SUBJECT=.*#COACH_VAPID_SUBJECT=$URL#" .env
else
  echo "COACH_VAPID_SUBJECT=$URL" >> .env
fi
scripts/restart.sh >/dev/null
ok "Adres aplikacji: $URL"

# 7. Open the app
bold "7/7 Otwieram aplikację"
TOKEN="$(grep '^COACH_APP_TOKEN=' .env | cut -d= -f2-)"
for _ in $(seq 1 60); do curl -s -o /dev/null http://127.0.0.1:8787/ && break; sleep 1; done
open "http://localhost:8787/#token=$TOKEN"
ok "Gotowe"

bold "Co dalej (w aplikacji, która właśnie się otworzyła):"
info "1. Profil → Hasło i urządzenia: ustaw hasło."
if [ -n "${API_READY:-}" ]; then
  info "2. Konto Claude jest już podłączone – nic nie musisz robić."
else
  info "2. Profil → Konto Claude: zaloguj się swoim planem Pro lub Max albo wklej klucz API, jeśli go dostałeś."
fi
info "3. Profil: połącz Garmin i/lub Stravę."
info "4. Na iPhonie otwórz w Safari: $URL"
info "   → zaloguj się hasłem → Udostępnij → Do ekranu początkowego."
printf '\nMożesz zamknąć to okno.\n'
