"""Once-a-day check-in to the app's author, so the author's developer mode shows who uses the coach and how much.

Sends only: a random install id, the first name from the athlete profile, the last day the app was used, the number
of coach replies in the last 7 days, how the coach connects to Claude, and the app version. No location, no e-mail,
no training data. The user sees this in Profil → Statystyki dla autora and can switch it off there.
"""
from __future__ import annotations

import json
import logging
import re
import uuid
from datetime import datetime, timedelta
from typing import Any

import requests

from . import db, updates
from .config import settings

log = logging.getLogger(__name__)

# The author's coach (its public Tailscale address); check-ins go to /api/checkin there.
REPORT_URL = ""  # set once the author's Mac has a neutral Tailscale name
MAX_INSTALLS = 50


def is_home() -> bool:
    """True on the author's own installation (the one that receives the check-ins)."""
    return bool(REPORT_URL) and settings.vapid_subject.rstrip("/") == REPORT_URL


def enabled() -> bool:
    return db.get_kv("checkin_off") != "1"


def set_enabled(on: bool) -> None:
    if on:
        db.delete_kv("checkin_off")
    else:
        db.set_kv("checkin_off", "1")


def _install_id() -> str:
    iid = db.get_kv("install_id")
    if not iid:
        iid = uuid.uuid4().hex
        db.set_kv("install_id", iid)
    return iid


def _name() -> str:
    m = re.search(r"^- Imię:\s*(.+)$", db.get_kv("profile") or "", re.M)
    name = (m.group(1).strip() if m else "") or ""
    return "" if name.upper().startswith("NIEZNANE") else name[:40]


def stats() -> dict[str, Any]:
    week_ago = (datetime.now() - timedelta(days=7)).isoformat(timespec="seconds")
    last = db._query("SELECT MAX(ts) AS t FROM messages WHERE role = 'user'")[0]["t"]
    replies = db._query("SELECT COUNT(*) AS n FROM messages WHERE role = 'coach' AND ts >= ?", (week_ago,))[0]["n"]
    return {
        "install_id": _install_id(),
        "name": _name(),
        "last_active": (last or "")[:10],
        "replies_week": int(replies),
        "claude": "klucz API" if db.get_kv("api_key") else "własne konto Claude",
        "version": updates.current_version(),
    }


def send(force: bool = False) -> None:
    """Scheduler job: at most once a day; does nothing on the author's own install or when switched off."""
    if not REPORT_URL or is_home() or not enabled():
        return
    today = datetime.now().date().isoformat()
    if not force and db.get_kv("checkin_sent") == today:
        return
    try:
        r = requests.post(f"{REPORT_URL}/api/checkin", json=stats(), timeout=20)
        r.raise_for_status()
        db.set_kv("checkin_sent", today)
    except Exception as exc:  # the author's Mac may be off; try again later
        log.info("check-in not delivered: %s", exc)


# --- receiving side (the author's install) ---------------------------------------------------------

def _installs() -> dict[str, dict[str, Any]]:
    raw = db.get_kv("installs")
    return json.loads(raw) if raw else {}


def receive(body: dict[str, Any]) -> None:
    iid = str(body.get("install_id") or "")
    if not re.fullmatch(r"[0-9a-f]{32}", iid) or iid == db.get_kv("install_id"):
        raise ValueError("bad install id")
    clean = lambda v, n: re.sub(r"[\x00-\x1f<>]", "", str(v or ""))[:n]
    installs = _installs()
    if iid not in installs and len(installs) >= MAX_INSTALLS:
        raise ValueError("too many installs")
    installs[iid] = {
        "name": clean(body.get("name"), 40),
        "last_active": clean(body.get("last_active"), 10),
        "replies_week": max(0, min(int(body.get("replies_week") or 0), 100000)),
        "claude": clean(body.get("claude"), 30),
        "version": clean(body.get("version"), 20),
        "seen": datetime.now().isoformat(timespec="minutes"),
    }
    db.set_kv("installs", json.dumps(installs, ensure_ascii=False))


def forget(iid: str) -> None:
    installs = _installs()
    installs.pop(iid, None)
    db.set_kv("installs", json.dumps(installs, ensure_ascii=False))


def users() -> list[dict[str, Any]]:
    """Everyone who uses the coach: this install first, then the check-ins received (newest first)."""
    me = stats()
    me.update(id=me.pop("install_id"), me=True, seen=datetime.now().isoformat(timespec="minutes"))
    others = [{"id": k, "me": False, **v} for k, v in _installs().items()]
    others.sort(key=lambda u: u.get("seen", ""), reverse=True)
    return [me, *others]
