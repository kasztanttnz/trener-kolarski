"""Coach engine that runs on the user's Claude plan through the Claude Code CLI (`claude -p`), not the paid API.

Each reply starts `claude -p` with the coach's system prompt and the conversation, the coach tools as a local MCP
server, and the Read tool limited to the photo folder (so it can look at uploaded pictures).
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path

from .config import settings

log = logging.getLogger(__name__)
TIMEOUT_S = 900


def claude_bin() -> str:
    found = settings.claude_bin or shutil.which("claude") or str(Path.home() / ".local" / "bin" / "claude")
    if not Path(found).exists():
        raise RuntimeError("Nie znaleziono Claude Code (polecenie `claude`). Zainstaluj je i zaloguj się swoim planem: `claude` → /login "
                           "(na serwerze: token z `claude setup-token` w .env jako CLAUDE_CODE_OAUTH_TOKEN).")
    return found


def _env(with_app_login: bool = True) -> dict[str, str]:
    env = dict(os.environ)
    # Use the Claude plan login, never an API key, and don't look like a nested Claude Code session.
    for key in list(env):
        if key == "CLAUDE_CODE_OAUTH_TOKEN" and env[key].strip():
            continue  # long-lived login for servers (`claude setup-token`) - this one must reach Claude Code
        if key in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDECODE") or key.startswith("CLAUDE_CODE_"):
            env.pop(key)
    # An account signed in from the app (Profil → Konto Claude) wins over the computer's own Claude login.
    if with_app_login:
        from . import db
        if tok := db.get_kv("claude_token"):
            env["CLAUDE_CODE_OAUTH_TOKEN"] = tok
    return env


def _mcp_config() -> str:
    return json.dumps({"mcpServers": {"coach": {
        "command": sys.executable,
        "args": ["-m", "cycling_coach.mcp_server"],
        "env": {"COACH_DATA_DIR": str(settings.data_dir)},
    }}})


class Cancelled(Exception):
    pass


def ask(system: str, prompt: str, cancel: "threading.Event | None" = None) -> str:
    workdir = settings.data_dir / "uploads"  # photos live here; Read can only see this folder
    workdir.mkdir(parents=True, exist_ok=True)
    cmd = [
        claude_bin(), "-p",
        "--output-format", "json",
        "--model", settings.claude_code_model,
        "--fallback-model", settings.claude_code_fallback,
        "--effort", "high",
        "--system-prompt", system,
        "--mcp-config", _mcp_config(), "--strict-mcp-config",
        "--tools", "Read",
        "--allowedTools", "mcp__coach", "Read",
        "--setting-sources", "",
        "--disable-slash-commands",
        "--no-session-persistence",
    ]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                            cwd=workdir, env=_env())
    started, stdout, stderr, sent = time.monotonic(), "", "", False
    while True:
        try:
            # communicate() keeps what it has read between timeouts, so polling it once a second loses nothing
            stdout, stderr = proc.communicate(None if sent else prompt, timeout=1)
            break
        except subprocess.TimeoutExpired:
            sent = True
            if cancel is not None and cancel.is_set():
                proc.kill(); proc.communicate()
                raise Cancelled
            if time.monotonic() - started > TIMEOUT_S:
                proc.kill(); proc.communicate()
                raise RuntimeError("Claude Code nie odpowiedział w ciągu 15 minut - spróbuj ponownie.")
    proc = subprocess.CompletedProcess(cmd, proc.returncode, stdout, stderr)
    out = proc.stdout.strip()
    try:
        data = json.loads(out.splitlines()[-1]) if out else {}
    except json.JSONDecodeError:
        data = {}
    if not data:
        log.error("claude -p failed (%s): %s %s", proc.returncode, out[-500:], proc.stderr[-1000:])
        raise RuntimeError(_explain(proc.stderr or out))
    u = data.get("usage") or {}
    log.info("claude -p: subtype=%s turns=%s duration=%sms models=%s tokens in=%s cache_read=%s cache_write=%s out=%s",
             data.get("subtype"), data.get("num_turns"), data.get("duration_ms"), list((data.get("modelUsage") or {}).keys()),
             u.get("input_tokens"), u.get("cache_read_input_tokens"), u.get("cache_creation_input_tokens"), u.get("output_tokens"))
    if data.get("is_error"):
        raise RuntimeError(_explain(str(data.get("result") or data.get("subtype"))))
    return (data.get("result") or "").strip()


def _explain(text: str) -> str:
    low = text.lower()
    if "limit" in low and ("usage" in low or "reached" in low or "reset" in low):
        return f"Wyczerpany limit Twojego planu Claude - trener odpowie po jego odnowieniu. ({text.strip()[:200]})"
    if "login" in low or "not logged in" in low or "authenticat" in low or "invalid api key" in low:
        return ("Claude Code nie jest zalogowany. Na komputerze: uruchom `claude` i wpisz /login. Na serwerze: uruchom "
                "`claude setup-token` na swoim komputerze i wpisz token do .env jako CLAUDE_CODE_OAUTH_TOKEN.")
    return f"Claude Code zwrócił błąd: {text.strip()[:300]}"


# --- signing in to Claude from the app -------------------------------------------------------------------------------
# `claude setup-token` prints a claude.ai sign-in link and waits for the code shown after signing in; it then prints a
# long-lived (1 year) token for that account. We drive it in a pseudo-terminal so the user can do it from the phone.
import re
import threading
import time

_login: dict = {}
_login_lock = threading.Lock()
_ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b[()][A-Z0-9]")
_status_cache: dict = {}


def _read(fd: int, seconds: float, until: re.Pattern) -> str:
    import select
    buf, end = "", time.time() + seconds
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.3)
        if r:
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                break
            if not chunk:
                break
            buf += chunk.decode(errors="replace")
            if until.search(_ANSI.sub("", buf).replace("\r", "").replace("\n", "")):
                break
    return _ANSI.sub("", buf)


def _stop_login() -> None:
    import signal
    if _login.get("pid"):
        try:
            os.kill(_login["pid"], signal.SIGKILL)
            os.waitpid(_login["pid"], 0)
        except (ProcessLookupError, ChildProcessError):
            pass
        try:
            os.close(_login["fd"])
        except OSError:
            pass
    _login.clear()


def save_token(raw: str) -> dict:
    """Fallback (e.g. on Windows): the user runs `claude setup-token` in a terminal and pastes the printed token."""
    from . import db
    m = re.search(r"sk-ant-oat\w*-[A-Za-z0-9_\-]{20,}", raw.replace("\n", "").replace("\r", "").replace(" ", ""))
    if not m:
        raise ValueError("To nie wygląda na token Claude. Skopiuj całą linię zaczynającą się od sk-ant-oat…")
    db.set_kv("claude_token", m.group(0))
    _status_cache.clear()
    st = status(refresh=True)
    if not st.get("logged_in"):
        db.delete_kv("claude_token")
        _status_cache.clear()
        raise ValueError("Claude nie przyjął tego tokenu. Wygeneruj nowy poleceniem claude setup-token.")
    return st


def start_login() -> str:
    """Start `claude setup-token` and return the claude.ai sign-in link."""
    if os.name == "nt":
        raise RuntimeError("WINDOWS")
    import fcntl
    import pty
    import struct
    import termios
    with _login_lock:
        _stop_login()
        env = _env(with_app_login=False)
        env.pop("CLAUDE_CODE_OAUTH_TOKEN", None)
        env.update({"BROWSER": "/usr/bin/true", "TERM": "xterm-256color"})
        pid, fd = pty.fork()
        if pid == 0:  # child
            try:
                os.execvpe(claude_bin(), [claude_bin(), "setup-token"], env)
            finally:
                os._exit(1)
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 1000, 0, 0))  # wide: the link stays on one line
        out = _read(fd, 40, re.compile(r"https://claude\.(ai|com)/\S*oauth\S+\s"))
        m = re.search(r"https://claude\.(?:ai|com)/\S*oauth\S+", out.replace("\r", " "))
        if not m:
            _login.update(pid=pid, fd=fd)
            _stop_login()
            log.error("setup-token gave no link: %s", out[-400:])
            raise RuntimeError("Nie udało się rozpocząć logowania do Claude. Spróbuj ponownie za chwilę.")
        _login.update(pid=pid, fd=fd, started=time.time())
        return m.group(0)


def finish_login(code: str) -> dict:
    code = code.strip()
    if not code or len(code) > 400 or any(c in code for c in "\r\n\x1b"):
        raise ValueError("Nieprawidłowy kod.")
    from . import db
    with _login_lock:
        if not _login or time.time() - _login.get("started", 0) > 15 * 60:
            _stop_login()
            raise ValueError("Logowanie wygasło - zacznij od nowa.")
        fd = _login["fd"]
        os.write(fd, code.encode())
        time.sleep(0.3)
        os.write(fd, b"\r")
        out = _read(fd, 60, re.compile(r"sk-ant-oat\w*-[A-Za-z0-9_\-]{20,}.*?(\s{2}|$)"))
        _stop_login()
    flat = out.replace("\r", "").replace("\n", "")
    m = re.search(r"sk-ant-oat\w*-[A-Za-z0-9_\-]{20,}", flat)
    if not m:
        log.error("setup-token gave no token: %s", re.sub(r"sk-ant-\S+", "sk-ant-…", out)[-400:])
        raise ValueError("Claude nie przyjął kodu. Zacznij od nowa i wklej cały kod ze strony claude.ai.")
    db.set_kv("claude_token", m.group(0))
    _status_cache.clear()
    return status(refresh=True)


def logout() -> dict:
    from . import db
    db.delete_kv("claude_token")
    _status_cache.clear()
    return status(refresh=True)


def status(refresh: bool = False) -> dict:
    """Which Claude account the coach uses: signed in from the app, or the computer's own Claude Code login."""
    from . import db
    if not refresh and _status_cache and time.time() - _status_cache.get("at", 0) < 600:
        return _status_cache["data"]
    via_app = bool(db.get_kv("claude_token"))
    if key := db.get_kv("api_key"):
        from . import coach
        model = coach.api_model()
        data = {"via_api": True, "logged_in": True, "key_end": key[-4:], "model": model,
                "model_name": "Sonnet" if "sonnet" in model else "Opus" if "opus" in model else "Haiku" if "haiku" in model else model}
        _status_cache.update(at=time.time(), data=data)
        return data
    data: dict = {"via_app": via_app, "logged_in": False}
    try:
        proc = subprocess.run([claude_bin(), "auth", "status", "--json"], capture_output=True, text=True, env=_env(), timeout=30)
        info = json.loads(proc.stdout or "{}")
        data.update(logged_in=bool(info.get("loggedIn")), email=info.get("email"),
                    plan=info.get("subscriptionType") or info.get("planTier"), method=info.get("authMethod"))
    except Exception as exc:  # noqa: BLE001
        data["error"] = str(exc)[:200]
    _status_cache.update(at=time.time(), data=data)
    return data


# --- API key pasted in the app (e.g. given by the person who shared the app; paid per use on their account) ----------
def save_api_key(raw: str) -> dict:
    import anthropic
    from . import coach, db
    key = raw.strip()
    if not re.fullmatch(r"sk-ant-api\w*-[A-Za-z0-9_\-]{20,}", key):
        raise ValueError("To nie wygląda na klucz API. Klucz zaczyna się od sk-ant-api…")
    try:
        anthropic.Anthropic(api_key=key).models.retrieve(coach.API_MODEL_DEFAULT, timeout=20)  # checks the key, costs nothing
    except anthropic.AuthenticationError:
        raise ValueError("Anthropic odrzucił ten klucz. Sprawdź, czy skopiowano go w całości i czy nie został usunięty.")
    except anthropic.PermissionDeniedError:
        raise ValueError("Ten klucz nie ma dostępu do modelu Claude. Poproś o nowy klucz.")
    except anthropic.APIError as exc:
        raise ValueError(f"Nie udało się sprawdzić klucza: {exc}")
    db.set_kv("api_key", key)
    _status_cache.clear()
    return status(refresh=True)


def remove_api_key() -> dict:
    from . import db
    db.delete_kv("api_key")
    _status_cache.clear()
    return status(refresh=True)
