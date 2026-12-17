"""Strava access through the official OAuth API (activities + power/HR streams). Strava has no sleep or HRV data."""

from __future__ import annotations

import json
import logging
import os
import secrets
import threading
import time
from typing import Any
from urllib.parse import urlencode

import requests

from . import db
from .analysis import analyze_streams

log = logging.getLogger(__name__)
_lock = threading.Lock()
API = "https://www.strava.com/api/v3"
SCOPE = "read,activity:read_all"
CYCLING_TYPES = ("Ride", "VirtualRide", "GravelRide", "MountainBikeRide", "EBikeRide", "Velomobile")


# --- app credentials (from .env or entered in the app's Profile tab) ---------------------

def credentials() -> tuple[str, str]:
    raw = db.get_kv("strava_app")
    saved = json.loads(raw) if raw else {}
    return (os.getenv("STRAVA_CLIENT_ID") or saved.get("client_id", ""),
            os.getenv("STRAVA_CLIENT_SECRET") or saved.get("client_secret", ""))


def save_credentials(client_id: str, client_secret: str) -> None:
    db.set_kv("strava_app", json.dumps({"client_id": client_id.strip(), "client_secret": client_secret.strip()}))


def configured() -> bool:
    cid, secret = credentials()
    return bool(cid and secret)


# --- OAuth ----------------------------------------------------------------------------------

def authorize_url(redirect_uri: str) -> str:
    cid, _ = credentials()
    state = secrets.token_urlsafe(24)
    db.set_kv("strava_oauth_state", json.dumps({"state": state, "exp": time.time() + 600}))
    return "https://www.strava.com/oauth/authorize?" + urlencode({
        "client_id": cid, "redirect_uri": redirect_uri, "response_type": "code",
        "approval_prompt": "auto", "scope": SCOPE, "state": state,
    })


def check_state(state: str) -> bool:
    raw = db.get_kv("strava_oauth_state")
    db.set_kv("strava_oauth_state", "{}")  # one-time use
    saved = json.loads(raw) if raw else {}
    return bool(saved.get("state")) and secrets.compare_digest(saved["state"], state or "") and saved.get("exp", 0) > time.time()


def _token_request(**data: str) -> dict[str, Any]:
    cid, secret = credentials()
    res = requests.post("https://www.strava.com/oauth/token",
                        data={"client_id": cid, "client_secret": secret, **data}, timeout=20)
    if res.status_code >= 400:
        raise RuntimeError(f"Strava odrzuciła logowanie ({res.status_code}): {res.text[:200]}")
    return res.json()


def exchange_code(code: str, scope: str) -> dict[str, Any]:
    if "activity:read" not in (scope or ""):
        raise RuntimeError("Nie udzielono dostępu do aktywności. Połącz ponownie i zostaw zaznaczone uprawnienia do aktywności.")
    tok = _token_request(code=code, grant_type="authorization_code")
    athlete = tok.get("athlete") or {}
    _save_tokens(tok, name=f"{athlete.get('firstname', '')} {athlete.get('lastname', '')}".strip())
    return tok


def _save_tokens(tok: dict[str, Any], name: str | None = None) -> None:
    raw = db.get_kv("strava_tokens")
    old = json.loads(raw) if raw else {}
    db.set_kv("strava_tokens", json.dumps({
        "access_token": tok["access_token"], "refresh_token": tok["refresh_token"],
        "expires_at": tok["expires_at"], "name": name if name is not None else old.get("name", ""),
    }))


def connected() -> bool:
    return bool(db.get_kv("strava_tokens"))


def account_name() -> str:
    raw = db.get_kv("strava_tokens")
    return json.loads(raw).get("name", "") if raw else ""


def disconnect() -> None:
    raw = db.get_kv("strava_tokens")
    if raw:
        try:
            requests.post("https://www.strava.com/oauth/deauthorize",
                          data={"access_token": json.loads(raw)["access_token"]}, timeout=10)
        except Exception:
            log.warning("Strava deauthorize failed", exc_info=True)
    db.delete_kv("strava_tokens")


def _access_token() -> str:
    with _lock:
        raw = db.get_kv("strava_tokens")
        if not raw:
            raise RuntimeError("Strava nie jest połączona (Profil → Połącz ze Stravą).")
        tok = json.loads(raw)
        if tok["expires_at"] - time.time() < 300:
            fresh = _token_request(refresh_token=tok["refresh_token"], grant_type="refresh_token")
            _save_tokens(fresh)
            return fresh["access_token"]
        return tok["access_token"]


def _get(path: str, **params: Any) -> Any:
    res = requests.get(API + path, params=params, headers={"Authorization": f"Bearer {_access_token()}"}, timeout=30)
    if res.status_code == 429:
        raise RuntimeError("Limit zapytań Strava - spróbuj za 15 minut.")
    res.raise_for_status()
    return res.json()


# --- data for the coach -----------------------------------------------------------------------

def is_cycling(a: dict[str, Any]) -> bool:
    return (a.get("sport_type") or a.get("type")) in CYCLING_TYPES


def compact(a: dict[str, Any]) -> dict[str, Any]:
    out = {
        "strava_id": a.get("id"), "name": a.get("name"), "type": a.get("sport_type") or a.get("type"),
        "start": a.get("start_date_local"),
        "moving_min": round((a.get("moving_time") or 0) / 60),
        "distance_km": round((a.get("distance") or 0) / 1000, 1),
        "elevation_m": a.get("total_elevation_gain"),
        "avg_w": a.get("average_watts"), "weighted_avg_w": a.get("weighted_average_watts"),
        "max_w": a.get("max_watts"), "power_meter": a.get("device_watts"),
        "avg_hr": a.get("average_heartrate"), "max_hr": a.get("max_heartrate"),
        "kj": a.get("kilojoules"), "suffer_score": a.get("suffer_score"), "trainer": a.get("trainer"),
    }
    return {k: v for k, v in out.items() if v not in (None, "")}


def latest_activities(limit: int = 10) -> list[dict[str, Any]]:
    return _get("/athlete/activities", per_page=max(1, min(limit, 50)))


def recent_activities(days: int) -> list[dict[str, Any]]:
    after = int(time.time() - days * 86400)
    return [compact(a) for a in _get("/athlete/activities", after=after, per_page=100)]


def activity_analysis(activity_id: str, ftp: float | None) -> dict[str, Any]:
    act = _get(f"/activities/{activity_id}")
    streams = _get(f"/activities/{activity_id}/streams", keys="time,watts,heartrate,cadence", key_by_type="true")
    t = (streams.get("time") or {}).get("data") or []
    cols = {k: (streams.get(k) or {}).get("data") or [] for k in ("watts", "heartrate", "cadence")}
    samples = []
    for i, ts in enumerate(t):
        s: dict[str, Any] = {"sumDuration": ts}
        for key, col in (("directPower", "watts"), ("directHeartRate", "heartrate"), ("directBikeCadence", "cadence")):
            if i < len(cols[col]):
                s[key] = cols[col][i]
        samples.append(s)
    laps = [{
        "lap": lap.get("lap_index"), "min": round((lap.get("moving_time") or 0) / 60, 1),
        "avg_w": lap.get("average_watts"), "avg_hr": lap.get("average_heartrate"),
        "max_hr": lap.get("max_heartrate"), "cad": lap.get("average_cadence"),
    } for lap in (act.get("laps") or [])[:40]]
    return {
        "source": "strava",
        "summary": compact(act),
        "description": (act.get("description") or "")[:500],
        "laps": laps,
        "stream_analysis": analyze_streams(samples, ftp) if samples else {"note": "Brak strumieni danych w Strava."},
    }
