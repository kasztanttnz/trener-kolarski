"""Login: your own password + a device session that lasts a year (an HttpOnly cookie).

The app token from .env still works as a spare key (first setup, recovery, the desktop mockup, scripts).
"""

from __future__ import annotations

import hashlib
import hmac
import json
import secrets
import threading
import time

from . import db

SESSION_COOKIE = "coach_session"
SESSION_DAYS = 365
_fails: dict[str, list[float]] = {}
_fails_lock = threading.Lock()
MAX_FAILS, WINDOW_S = 5, 600


# --- password ----------------------------------------------------------------------------

def _hash(password: str, salt: bytes) -> str:
    return hashlib.scrypt(password.encode(), salt=salt, n=2**14, r=8, p=1, dklen=32).hex()


def password_set() -> bool:
    return bool(db.get_kv("password"))


def set_password(password: str) -> None:
    if len(password) < 8:
        raise ValueError("Hasło musi mieć co najmniej 8 znaków.")
    salt = secrets.token_bytes(16)
    db.set_kv("password", json.dumps({"salt": salt.hex(), "hash": _hash(password, salt)}))


def check_password(password: str) -> bool:
    raw = db.get_kv("password")
    if not raw:
        return False
    rec = json.loads(raw)
    return hmac.compare_digest(_hash(password, bytes.fromhex(rec["salt"])), rec["hash"])


# --- too many wrong passwords -------------------------------------------------------------------

def blocked(ip: str) -> bool:
    now = time.time()
    with _fails_lock:
        recent = [t for t in _fails.get(ip, []) if now - t < WINDOW_S]
        _fails[ip] = recent
        return len(recent) >= MAX_FAILS


def record_fail(ip: str) -> None:
    with _fails_lock:
        _fails.setdefault(ip, []).append(time.time())


def clear_fails(ip: str) -> None:
    with _fails_lock:
        _fails.pop(ip, None)


# --- device sessions (only a hash of the cookie is stored) ------------------------------------

def _sessions() -> dict[str, dict]:
    raw = db.get_kv("sessions")
    return json.loads(raw) if raw else {}


def _save(sessions: dict[str, dict]) -> None:
    db.set_kv("sessions", json.dumps(sessions))


def new_session(device: str) -> str:
    token = secrets.token_urlsafe(32)
    sessions = {k: v for k, v in _sessions().items() if v["exp"] > time.time()}
    sessions[hashlib.sha256(token.encode()).hexdigest()] = {
        "created": int(time.time()), "exp": int(time.time()) + SESSION_DAYS * 86400, "device": device[:120],
    }
    _save(sessions)
    return token


def valid_session(token: str | None) -> bool:
    if not token:
        return False
    s = _sessions().get(hashlib.sha256(token.encode()).hexdigest())
    return bool(s) and s["exp"] > time.time()


def end_session(token: str | None) -> None:
    if token:
        sessions = _sessions()
        sessions.pop(hashlib.sha256(token.encode()).hexdigest(), None)
        _save(sessions)


def end_all_sessions() -> None:
    _save({})


def device_count() -> int:
    return sum(1 for v in _sessions().values() if v["exp"] > time.time())
