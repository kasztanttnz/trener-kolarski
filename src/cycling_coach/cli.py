"""Command line: `uv run coach <command>`."""

from __future__ import annotations

import argparse
import json
import logging
import secrets
import sys
from datetime import date

from .config import PROJECT_ROOT

ENV_TEMPLATE = """\
# --- Cycling coach configuration ---
# Coach engine:
#   claude-code = your own Claude plan (Pro/Max) through Claude Code - install it and log in once: `claude` -> /login
#   api         = the paid Claude API; then fill in ANTHROPIC_API_KEY (https://console.anthropic.com)
COACH_ENGINE=claude-code
ANTHROPIC_API_KEY=
# On a server (no browser to log in): run `claude setup-token` on your own computer and paste the token here.
# It is your personal Claude plan login - keep it secret.
CLAUDE_CODE_OAUTH_TOKEN=

# Install new versions automatically (checked every 20 minutes; your data is never touched)
COACH_AUTO_UPDATE=true

# Server only: the address of the app (a domain pointing at the server), used for the HTTPS certificate
COACH_DOMAIN=

# Access token for the phone app (keep secret)
COACH_APP_TOKEN={token}

# Optional: Garmin login used only if saved tokens expire (otherwise run `uv run coach garmin-login` once)
GARMIN_EMAIL=
GARMIN_PASSWORD=

# Schedule (local time)
COACH_TZ=Europe/Warsaw
COACH_MORNING_TIME=06:30
COACH_MORNING_DEADLINE=09:30
COACH_ACTIVITY_POLL_MINUTES=15

# Web push contact (mailto: or https: URL - required by push services)
COACH_VAPID_SUBJECT=mailto:coach@example.com
COACH_PORT=8787
"""


def cmd_setup(_: argparse.Namespace) -> None:
    env = PROJECT_ROOT / ".env"
    if env.exists():
        print(f".env already exists at {env} - not touching it.")
    else:
        env.write_text(ENV_TEMPLATE.format(token=secrets.token_urlsafe(24)))
        env.chmod(0o600)
        print(f"Created {env}.")
    from . import push
    push.public_key()  # generates the VAPID key pair if missing
    from dotenv import dotenv_values
    token = dotenv_values(env).get("COACH_APP_TOKEN", "")
    port = dotenv_values(env).get("COACH_PORT", "8787")
    print("Push keys ready.\n\nNext:\n  uv run coach serve\n"
          f"  then open http://localhost:{port}/#token={token}\n"
          "  (the token is your password for the app - keep it private)")


def cmd_set_password(_: argparse.Namespace) -> None:
    import getpass
    from . import auth
    pw = getpass.getpass("Nowe hasło do aplikacji (min. 8 znaków): ")
    if pw != getpass.getpass("Powtórz hasło: "):
        sys.exit("Hasła się różnią.")
    auth.set_password(pw)
    print("Hasło ustawione. Logujesz się nim w aplikacji.")


def cmd_garmin_login(_: argparse.Namespace) -> None:
    from . import garmin
    garmin.interactive_login()


def cmd_garmin_test(_: argparse.Namespace) -> None:
    from . import garmin
    today = date.today().isoformat()
    print("FTP:", garmin.current_ftp())
    print("Sleep synced today:", garmin.sleep_synced(today))
    print(json.dumps(garmin.wellness_trend(3), indent=1, ensure_ascii=False))
    print(json.dumps(garmin.recent_activities(7), indent=1, ensure_ascii=False)[:3000])


def cmd_serve(args: argparse.Namespace) -> None:
    import uvicorn
    from .config import settings
    uvicorn.run("cycling_coach.server:app", host=args.host or settings.host, port=args.port or settings.port)


def cmd_set_api_key(args: argparse.Namespace) -> None:
    from pathlib import Path
    from . import claude_code
    try:
        st = claude_code.save_api_key(Path(args.file).read_text(encoding="utf-8").strip())
    except (OSError, ValueError) as exc:
        raise SystemExit(f"Nie udało się zapisać klucza: {exc}")
    print(f"Klucz API zapisany (…{st['key_end']}). Trener działa na modelu {st['model_name']}.")


def cmd_update(args: argparse.Namespace) -> None:
    from . import updates
    info = updates.check()
    print(f"Wersja: {info['current']}")
    if info.get("error"):
        sys.exit(f"Nie udało się sprawdzić aktualizacji: {info['error']}")
    if info["mode"] != "git":
        sys.exit("Ta instalacja nie jest kopią repozytorium git - zobacz INSTALL-PL.md (lub scripts/update.sh dla Dockera).")
    if not info["available"]:
        print("Masz najnowszą wersję.")
        return
    print(f"Nowa wersja: {info.get('latest', '?')}")
    for n in info.get("notes", []):
        print(f"  - {n}")
    if args.check:
        return
    res = updates.apply(restart=False)
    print(f"Zaktualizowano {res['from']} -> {res['to']}. Kopia bazy: {res['backup']}")
    print("Uruchom aplikację ponownie: uv run coach serve")


def cmd_report(_: argparse.Namespace) -> None:
    from . import coach
    print(coach.morning_report())


def cmd_analyze(args: argparse.Namespace) -> None:
    from . import coach, garmin
    acts = [a for a in garmin.latest_activities(15) if garmin.is_cycling(a)]
    if args.activity_id:
        acts = [a for a in acts if str(a.get("activityId")) == args.activity_id] or [{"activityId": args.activity_id}]
    if not acts:
        sys.exit("No cycling activities found.")
    print(coach.activity_report(acts[0]))


def cmd_chat(_: argparse.Namespace) -> None:
    from . import coach
    print("Czat z trenerem (Ctrl+D aby wyjść)")
    while True:
        try:
            text = input("\nTy: ").strip()
        except EOFError:
            break
        if text:
            print("\nTrener:", coach.chat(text))


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)
    p = argparse.ArgumentParser(prog="coach")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("setup", help="create .env with an app token and generate push keys").set_defaults(fn=cmd_setup)
    sub.add_parser("set-password", help="set or reset the app password").set_defaults(fn=cmd_set_password)
    k = sub.add_parser("set-api-key", help="use a Claude API key from a file (e.g. klucz-api.txt from a shared package)")
    k.add_argument("file")
    k.set_defaults(fn=cmd_set_api_key)
    sub.add_parser("garmin-login", help="log in to Garmin once (supports MFA) and save tokens").set_defaults(fn=cmd_garmin_login)
    sub.add_parser("garmin-test", help="check Garmin data access").set_defaults(fn=cmd_garmin_test)
    s = sub.add_parser("serve", help="run the web app + scheduler")
    s.add_argument("--host"); s.add_argument("--port", type=int)
    s.set_defaults(fn=cmd_serve)
    u = sub.add_parser("update", help="download the newest version (your data stays untouched)")
    u.add_argument("--check", action="store_true", help="only check, don't install")
    u.set_defaults(fn=cmd_update)
    sub.add_parser("report", help="generate the morning report now (prints it)").set_defaults(fn=cmd_report)
    a = sub.add_parser("analyze", help="analyze the latest ride (or --activity-id)")
    a.add_argument("--activity-id")
    a.set_defaults(fn=cmd_analyze)
    sub.add_parser("chat", help="chat with the coach in the terminal").set_defaults(fn=cmd_chat)
    args = p.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
