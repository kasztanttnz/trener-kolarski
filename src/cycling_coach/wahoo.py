"""Wahoo (ELEMNT / KICKR) through the official Wahoo Cloud API: rides with power, HR and TSS.

Like Strava, every install uses its own Wahoo developer app (Client ID + Secret), entered in the app.
Wahoo has to approve a new app before it returns data (it answers 422 until then).
Summaries are cached per workout, so a sync costs one API call (sandbox apps: 250 calls a day).
"""
from __future__ import annotations

import json
import logging
import secrets
import threading
import time
from typing import Any
from urllib.parse import urlencode

import requests

from . import db

log = logging.getLogger(__name__)
_lock = threading.Lock()
BASE = "https://api.wahooligan.com"
SCOPE = "user_read workouts_read offline_data"
# workout_type_id values in Wahoo's BIKING family
CYCLING_TYPES = {0, 11, 12, 13, 14, 15, 16, 49, 61, 64, 68, 70}
INDOOR_TYPES = {12, 49, 61, 68}


# --- app credentials (entered in Ustawienia → Wahoo) ----------------------------------------------

def credentials() -> tuple[str, str]:
    raw = db.get_kv("wahoo_app")
    saved = json.loads(raw) if raw else {}
    return saved.get("client_id", ""), saved.get("client_secret", "")


def save_credentials(client_id: str, client_secret: str) -> None:
    db.set_kv("wahoo_app", json.dumps({"client_id": client_id.strip(), "client_secret": client_secret.strip()}))


def configured() -> bool:
    cid, secret = credentials()
    return bool(cid and secret)


# --- OAuth ------------------------------------------------------------------------------------------

def authorize_url(redirect_uri: str) -> str:
    cid, _ = credentials()
    state = secrets.token_urlsafe(24)
    db.set_kv("wahoo_oauth_state", json.dumps({"state": state, "exp": time.time() + 600, "redirect_uri": redirect_uri}))
    return f"{BASE}/oauth/authorize?" + urlencode({
        "client_id": cid, "redirect_uri": redirect_uri, "response_type": "code", "scope": SCOPE, "state": state,
    })


def check_state(state: str) -> str | None:
    """The redirect URI of a valid, unused login attempt (Wahoo wants it again with the code)."""
    raw = db.get_kv("wahoo_oauth_state")
    db.set_kv("wahoo_oauth_state", "{}")
    saved = json.loads(raw) if raw else {}
    ok = bool(saved.get("state")) and secrets.compare_digest(saved["state"], state or "") and saved.get("exp", 0) > time.time()
    return saved.get("redirect_uri") if ok else None


def _token_request(**data: str) -> dict[str, Any]:
    cid, secret = credentials()
    res = requests.post(f"{BASE}/oauth/token", params={"client_id": cid, "client_secret": secret, **data}, timeout=20)
    if res.status_code >= 400:
        raise RuntimeError(f"Wahoo odrzucił logowanie ({res.status_code}): {res.text[:200]}")
    return res.json()


def _save_tokens(tok: dict[str, Any], name: str | None = None) -> None:
    raw = db.get_kv("wahoo_tokens")
    old = json.loads(raw) if raw else {}
    db.set_kv("wahoo_tokens", json.dumps({
        "access_token": tok["access_token"], "refresh_token": tok.get("refresh_token") or old.get("refresh_token"),
        "expires_at": time.time() + int(tok.get("expires_in") or 7200),
        "name": name if name is not None else old.get("name", ""),
    }))


def exchange_code(code: str, redirect_uri: str) -> None:
    tok = _token_request(code=code, grant_type="authorization_code", redirect_uri=redirect_uri)
    _save_tokens(tok, name="")
    try:
        u = _get("/v1/user")
        _save_tokens(tok, name=f"{u.get('first', '')} {u.get('last', '')}".strip())
    except Exception:
        log.warning("Wahoo user lookup failed", exc_info=True)


def connected() -> bool:
    return bool(db.get_kv("wahoo_tokens"))


def account_name() -> str:
    raw = db.get_kv("wahoo_tokens")
    return json.loads(raw).get("name", "") if raw else ""


def disconnect() -> None:
    if connected():
        try:
            requests.delete(f"{BASE}/v1/permissions", headers={"Authorization": f"Bearer {_access_token()}"}, timeout=10)
        except Exception:
            log.warning("Wahoo deauthorize failed", exc_info=True)
    db.delete_kv("wahoo_tokens")


def _access_token() -> str:
    with _lock:
        raw = db.get_kv("wahoo_tokens")
        if not raw:
            raise RuntimeError("Wahoo nie jest połączony (Ustawienia → Wahoo).")
        tok = json.loads(raw)
        if tok["expires_at"] - time.time() < 300:  # refresh only right before a call (Wahoo keeps max 10 tokens)
            fresh = _token_request(refresh_token=tok["refresh_token"], grant_type="refresh_token")
            _save_tokens(fresh)
            return fresh["access_token"]
        return tok["access_token"]


def _get(path: str, **params: Any) -> Any:
    res = requests.get(BASE + path, params=params, timeout=30,
                       headers={"Authorization": f"Bearer {_access_token()}", "Content-Type": "application/json"})
    if res.status_code == 422:
        raise RuntimeError("Wahoo jeszcze nie zatwierdził Twojej aplikacji API (status 422).")
    if res.status_code == 429:
        raise RuntimeError("Limit zapytań Wahoo - spróbuj później.")
    res.raise_for_status()
    return res.json()


# --- rides ------------------------------------------------------------------------------------------

def is_cycling(w: dict[str, Any]) -> bool:
    return w.get("workout_type_id") in CYCLING_TYPES


def _summary(workout: dict[str, Any]) -> dict[str, Any]:
    """Summary of a finished workout; cached, since it doesn't change once uploaded."""
    wid = workout.get("id")
    if workout.get("workout_summary"):
        return workout["workout_summary"]
    key = f"wahoo_sum:{wid}"
    cached = db.get_kv(key)
    if cached:
        return json.loads(cached)
    s = _get(f"/v1/workouts/{wid}/workout_summary") or {}
    if s:
        db.set_kv(key, json.dumps({k: s.get(k) for k in (
            "duration_active_accum", "distance_accum", "power_avg", "power_bike_np_last", "power_bike_tss_last",
            "heart_rate_avg", "cadence_avg", "ascent_accum", "calories_accum")}))
    return s


def _local(ts: Any) -> str:
    """Wahoo gives UTC ("2026-12-17T16:24:46.000Z"); the app shows and matches local time, like Garmin's."""
    from datetime import datetime
    from zoneinfo import ZoneInfo
    from .config import settings
    try:
        dt = datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
        return dt.astimezone(ZoneInfo(settings.timezone)).strftime("%Y-%m-%d %H:%M:%S")
    except (TypeError, ValueError):
        return str(ts or "")


def _num(v: Any) -> float | None:
    try:
        return round(float(v)) if v not in (None, "") and float(v) else None
    except (TypeError, ValueError):
        return None


def latest_activities(limit: int = 5) -> list[dict[str, Any]]:
    """Recent rides in the app's common activity format (same keys as Garmin/Strava in the sync snapshot)."""
    out = []
    for w in (_get("/v1/workouts", page=1, per_page=max(1, min(limit * 2, 30))).get("workouts") or []):
        if not is_cycling(w):
            continue
        s = _summary(w)
        secs = float(s.get("duration_active_accum") or 0) or (w.get("minutes") or 0) * 60
        out.append({k: v for k, v in {
            "source": "wahoo", "id": w.get("id"), "name": w.get("name") or ("Trenażer" if w.get("workout_type_id") in INDOOR_TYPES else "Jazda"),
            "start": _local(w.get("starts")),
            "type": "indoor_cycling" if w.get("workout_type_id") in INDOOR_TYPES else "cycling",
            "min": round(secs / 60), "km": round(float(s.get("distance_accum") or 0) / 1000, 1),
            "avg_w": _num(s.get("power_avg")), "np_w": _num(s.get("power_bike_np_last")),
            "avg_hr": _num(s.get("heart_rate_avg")), "tss": _num(s.get("power_bike_tss_last")),
        }.items() if v not in (None, "", 0)})
        if len(out) >= limit:
            break
    return out
