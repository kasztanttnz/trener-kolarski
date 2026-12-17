"""TrainingPeaks, read-only: the athlete's planned workouts and their workout libraries.

TrainingPeaks gives API access only to approved partner companies, so this uses the same web API as the
TrainingPeaks website, authorised by the user's own login cookie (`Production_tpAuth`), the way tools like
tp2intervals do. The cookie stays in this installation's database and is sent only to TrainingPeaks.
"""

from __future__ import annotations

import time
from typing import Any

import requests

from . import db

API = "https://tpapi.trainingpeaks.com"
COOKIE = "Production_tpAuth"
_token: dict[str, Any] = {}


def connected() -> bool:
    return bool(db.get_kv("tp_cookie"))


def _clean_cookie(raw: str) -> str:
    """Accept the bare value, `Production_tpAuth=...`, or a whole copied Cookie header."""
    raw = raw.strip().strip('"')
    for part in raw.split(";"):
        part = part.strip()
        if part.startswith(COOKIE + "="):
            return part.split("=", 1)[1].strip()
    return raw if "=" not in raw and " " not in raw else ""


def _access_token(cookie: str | None = None, force: bool = False) -> str:
    cookie = cookie or db.get_kv("tp_cookie")
    if not cookie:
        raise RuntimeError("TrainingPeaks nie jest połączony (Profil → TrainingPeaks).")
    if not force and _token.get("cookie") == cookie and _token.get("exp", 0) > time.time() + 60:
        return _token["value"]
    r = requests.get(f"{API}/users/v3/token", headers={"Cookie": f"{COOKIE}={cookie}"}, timeout=20)
    if r.status_code in (401, 403):
        raise RuntimeError("TrainingPeaks odrzucił logowanie - ciasteczko wygasło. Połącz ponownie w Profilu.")
    r.raise_for_status()
    data = r.json()
    tok = (data.get("token") or {}).get("access_token") or data.get("access_token")
    if not tok:
        raise RuntimeError("TrainingPeaks nie zwrócił tokenu - połącz ponownie w Profilu.")
    exp = (data.get("token") or {}).get("expires_in") or 1800
    _token.update(cookie=cookie, value=tok, exp=time.time() + float(exp))
    return tok


def _get(path: str) -> Any:
    for attempt in (0, 1):
        r = requests.get(f"{API}{path}", headers={"Authorization": f"Bearer {_access_token(force=attempt == 1)}"}, timeout=30)
        if r.status_code == 401 and attempt == 0:
            continue
        r.raise_for_status()
        return r.json()


def _user(cookie: str | None = None) -> dict[str, Any]:
    tok = _access_token(cookie)
    r = requests.get(f"{API}/users/v3/user", headers={"Authorization": f"Bearer {tok}"}, timeout=20)
    r.raise_for_status()
    data = r.json()
    user = data.get("user") or data
    return {"id": str(user.get("userId") or ""), "name": " ".join(x for x in (user.get("firstName"), user.get("lastName")) if x)
            or user.get("userName") or ""}


def connect(raw_cookie: str) -> dict[str, Any]:
    cookie = _clean_cookie(raw_cookie)
    if not cookie or len(cookie) < 20:
        raise ValueError(f"Wklej wartość ciasteczka {COOKIE} (długi ciąg znaków).")
    user = _user(cookie)  # raises if TrainingPeaks doesn't accept it
    if not user["id"]:
        raise ValueError("TrainingPeaks nie podał identyfikatora konta - sprawdź ciasteczko.")
    db.set_kv("tp_cookie", cookie)
    db.set_kv("tp_user", f'{user["id"]}|{user["name"]}')
    return status()


def disconnect() -> None:
    db.delete_kv("tp_cookie")
    db.delete_kv("tp_user")
    _token.clear()


def status() -> dict[str, Any]:
    raw = db.get_kv("tp_user") or ""
    uid, _, name = raw.partition("|")
    return {"connected": connected(), "name": name}


def _uid() -> str:
    raw = db.get_kv("tp_user") or ""
    uid = raw.partition("|")[0]
    if not uid:
        uid = _user()["id"]
    return uid


# --- workout structure → our step format (percent of FTP → watts) ---------------------------------------------------
def _steps(structure: Any, ftp: float) -> list[dict[str, Any]]:
    if not isinstance(structure, dict):
        return []
    pct = structure.get("primaryIntensityMetric") in (None, "percentOfFtp")
    out: list[dict[str, Any]] = []

    def step(s: dict[str, Any]) -> dict[str, Any]:
        length = s.get("length") or {}
        secs = int(length.get("value") or 0) if length.get("unit") in (None, "second") else 0
        main = next((t for t in s.get("targets") or [] if not t.get("unit")), {})
        cad = next((t for t in s.get("targets") or [] if t.get("unit") == "roundOrStridePerMinute"), {})
        lo, hi = main.get("minValue"), main.get("maxValue") or main.get("minValue")
        name = (s.get("name") or "").strip()
        low = name.lower()
        kind = ("warmup" if "warm" in low or "rozgrz" in low else "cooldown" if "cool" in low or "schło" in low
                else "recovery" if any(k in low for k in ("rest", "recover", "easy", "odpocz", "przerw")) else "interval")
        d: dict[str, Any] = {"kind": kind, "duration_s": secs}
        if name:
            d["note"] = name
        if lo is not None and pct:
            d.update(low_pct=float(lo), high_pct=float(hi))
            if ftp:
                d.update(low_w=round(ftp * float(lo) / 100), high_w=round(ftp * float(hi) / 100))
        elif lo is not None:
            d["target"] = f"{lo}-{hi}"
        if cad.get("minValue"):
            d.update(cadence_low=cad.get("minValue"), cadence_high=cad.get("maxValue") or cad.get("minValue"))
        return d

    for block in structure.get("structure") or []:
        reps = int((block.get("length") or {}).get("value") or 1) if block.get("type") == "repetition" else 1
        inner = [step(s) for s in block.get("steps") or []]
        if reps > 1:
            out.append({"kind": "repeat", "times": reps, "steps": inner})
        else:
            out.extend(inner)
    return out


def _workout(w: dict[str, Any], ftp: float, name_key: str = "title") -> dict[str, Any]:
    hours = w.get("totalTimePlanned")
    return {
        "id": w.get("workoutId") or w.get("exerciseLibraryItemId"),
        "date": str(w.get("workoutDay") or "")[:10] or None,
        "title": w.get(name_key) or w.get("title") or w.get("itemName"),
        "minutes": round(float(hours) * 60) if hours else None,
        "tss": w.get("tssPlanned"),
        "type_id": w.get("workoutTypeValueId") or w.get("workoutTypeId"),
        "description": (w.get("description") or "")[:600],
        "coach_comments": (w.get("coachComments") or "")[:400],
        "steps": _steps(w.get("structure"), ftp),
    }


def _ftp() -> float:
    raw = db.get_kv("ftp")
    try:
        return float(raw) if raw else 0.0
    except ValueError:
        return 0.0


def calendar(start: str, end: str) -> list[dict[str, Any]]:
    data = _get(f"/fitness/v6/athletes/{_uid()}/workouts/{start}/{end}") or []
    ftp = _ftp()
    return [_workout(w, ftp) for w in data]


def libraries() -> list[dict[str, Any]]:
    return [{"id": l.get("exerciseLibraryId"), "name": l.get("libraryName"), "owner": l.get("ownerName")}
            for l in _get("/exerciselibrary/v2/libraries") or []]


def library_items(search: str = "", limit: int = 40) -> list[dict[str, Any]]:
    ftp, q, out = _ftp(), search.strip().lower(), []
    for lib in libraries():
        for it in _get(f"/exerciselibrary/v2/libraries/{lib['id']}/items") or []:
            item = _workout(it, ftp, name_key="itemName")
            if q and q not in f"{item['title']} {item['description']}".lower():
                continue
            item["library"] = lib["name"]
            out.append(item)
            if len(out) >= limit:
                return out
    return out
