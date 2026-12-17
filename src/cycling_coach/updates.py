"""Updates over git: check the shared repository for a newer version, back up the data, pull, restart.

Only code changes. The data folder (database, logins, photos) and .env are not tracked by git, so an update
never touches them. The database is copied to data/backups/ before every update anyway.
Docker installs update from the host with scripts/update.sh (the code is baked into the image).
"""

from __future__ import annotations

import logging
import os
import shutil
import sqlite3
import subprocess
import threading
import time
import tomllib
from datetime import datetime
from typing import Any

from .config import PROJECT_ROOT, settings

log = logging.getLogger(__name__)
_lock = threading.Lock()
_last: dict[str, Any] = {}


def _git(*args: str, timeout: int = 60) -> str:
    res = subprocess.run(["git", *args], cwd=PROJECT_ROOT, capture_output=True, text=True, timeout=timeout)
    if res.returncode:
        raise RuntimeError((res.stderr or res.stdout).strip()[:300] or f"git {args[0]} failed")
    return res.stdout.strip()


def current_version() -> str:
    try:
        return tomllib.loads((PROJECT_ROOT / "pyproject.toml").read_text())["project"]["version"]
    except Exception:
        return "?"


def mode() -> str:
    if os.getenv("COACH_IN_DOCKER"):
        return "docker"
    if (PROJECT_ROOT / ".git").exists() and shutil.which("git"):
        try:
            if _git("remote"):
                return "git"
        except Exception:
            pass
        return "git-no-remote"
    return "none"


def check() -> dict[str, Any]:
    """Look for a newer version on the shared repository. Never raises."""
    info: dict[str, Any] = {"mode": mode(), "current": current_version(), "available": False,
                            "checked": datetime.now().isoformat(timespec="seconds"),
                            "auto": settings.auto_update}
    if info["mode"] != "git":
        _last.update(info)
        return info
    try:
        branch = _git("rev-parse", "--abbrev-ref", "HEAD")
        _git("fetch", "--quiet", "origin", branch, timeout=90)
        notes = _git("log", f"HEAD..origin/{branch}", "--format=%s", "--no-merges")
        info["available"] = bool(notes)
        info["notes"] = [n for n in notes.splitlines() if n][:20]
        if notes:
            remote_toml = _git("show", f"origin/{branch}:pyproject.toml")
            info["latest"] = tomllib.loads(remote_toml)["project"]["version"]
    except Exception as exc:
        info["error"] = str(exc)
    _last.clear()
    _last.update(info)
    return info


def last_check() -> dict[str, Any]:
    return dict(_last) if _last else check()


def _backup_db() -> str:
    folder = settings.data_dir / "backups"
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / f"przed-aktualizacja-{datetime.now():%Y%m%d-%H%M%S}.sqlite3"
    src = sqlite3.connect(settings.db_path)
    dst = sqlite3.connect(target)
    with dst:
        src.backup(dst)  # consistent copy even while the app is running
    src.close(); dst.close()
    for old in sorted(folder.glob("przed-aktualizacja-*.sqlite3"))[:-5]:  # keep the last 5
        old.unlink(missing_ok=True)
    return str(target)


def apply(restart: bool = True) -> dict[str, Any]:
    """Back up the database, pull the new code, install dependencies, then restart the app."""
    if mode() != "git":
        raise RuntimeError("Ta instalacja nie aktualizuje się sama (brak repozytorium git). Zobacz INSTALL-PL.md.")
    with _lock:
        changed = [l for l in _git("status", "--porcelain", "--untracked-files=no").splitlines() if l.strip()]
        if changed:
            raise RuntimeError("W kodzie są lokalne zmiany, więc aktualizacja ich nie nadpisze: " + ", ".join(c[3:] for c in changed[:5]))
        before = current_version()
        backup = _backup_db()
        _git("pull", "--ff-only", "--quiet", timeout=120)
        uv = shutil.which("uv") or str(os.path.expanduser("~/.local/bin/uv"))
        res = subprocess.run([uv, "sync", "--frozen", "--quiet"], cwd=PROJECT_ROOT, capture_output=True, text=True, timeout=600)
        if res.returncode:
            raise RuntimeError("Nowy kod pobrany, ale instalacja zależności się nie udała: " + res.stderr[-300:])
        result = {"from": before, "to": current_version(), "backup": backup}
        log.info("updated %s -> %s (backup %s)", before, result["to"], backup)
    if restart:
        threading.Thread(target=_restart, args=(uv,), daemon=True).start()
    return result


def _restart(uv: str) -> None:
    """Replace this process with a fresh `uv run coach serve` (same terminal, same port)."""
    time.sleep(1.5)  # let the HTTP response go out
    logging.shutdown()
    os.chdir(PROJECT_ROOT)
    if os.name == "nt":
        # Windows: the service script (scripts/windows/run-coach.ps1) starts the coach again when it exits.
        # Without it, start a new copy a few seconds later, once this one has released the port.
        if not os.getenv("COACH_SUPERVISED"):
            subprocess.Popen(["cmd", "/c", f'timeout /t 4 /nobreak >nul & "{uv}" run coach serve'], cwd=PROJECT_ROOT,
                             creationflags=0x00000008 | 0x00000200)  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
        os._exit(0)
    os.execv(uv, [uv, "run", "coach", "serve"])


def nightly() -> None:
    """Scheduler job (every 20 min): check for a new version; install it automatically if COACH_AUTO_UPDATE is on
    and the coach isn't in the middle of writing something."""
    info = check()
    if info.get("available") and settings.auto_update:
        from . import jobs
        if jobs.busy():
            log.info("update available, waiting until the coach is idle")
            return
        try:
            apply()
        except Exception:
            log.exception("automatic update failed")
