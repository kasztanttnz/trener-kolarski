"""Developer mode (Profil → Tryb deweloperski): diagnostics and manual job runs, unlocked with a password.

The repository is public, so only a salted hash of the password is kept here, and the check runs on the server.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import platform
import re
import sys
import time
from datetime import date
from typing import Any

from . import checkin, coach, db, jobs, sync, updates
from .config import settings

_SALT = b"trener-kolarski-dev"
_HASH = "32b8a6cdfe799542b2cf642b21e059ceb8425d873e725ac260d6689231e9c168"
STARTED = time.time()
_fails: list[float] = []


def _digest(password: str) -> str:
    return hashlib.sha256(_SALT + password.encode()).hexdigest()


def enabled() -> bool:
    return db.get_kv("dev_mode") == "1"


def unlock(password: str) -> None:
    now = time.time()
    _fails[:] = [t for t in _fails if now - t < 600]
    if len(_fails) >= 5:
        raise PermissionError("Za dużo prób. Spróbuj za 10 minut.")
    if not hmac.compare_digest(_digest(password.strip()), _HASH):
        _fails.append(now)
        time.sleep(1)
        raise PermissionError("Nieprawidłowe hasło.")
    db.set_kv("dev_mode", "1")


def lock() -> None:
    db.delete_kv("dev_mode")


# --- unreleased features: visible only with developer mode on, each with its own switch -----------------------------
# New work goes here first. "Releasing" a feature = adding its key to RELEASED, which turns it on for everyone.
FEATURES: dict[str, tuple[str, str]] = {
    "dark_mode": ("Tryb ciemny", "Ustawienia → Wygląd: jasny, ciemny albo jak w systemie telefonu."),
    "plan_conditions": ("Warunki w planie", "Plan → szczegóły treningu: zdania „Jeśli…” w osobnych polach; spełnione zwijają się do ✓."),
    "plan_done": ("Zrobione w planie", "Plan pokazuje też miniony tydzień; dni z jazdą mają ✓ i są zwinięte."),
    "outdoor_steps": ("Wykres dla każdego treningu", "Trener zapisuje każdą jazdę jako kroki (też na zewnątrz i proste Z2), więc każda ma wykres."),
    "plan_history": ("Historia treningów", "Plan → przycisk Historia: jazdy z wykresem i podsumowaniem trenera. Profil pokazuje od razu, co trener o Tobie wie."),
    "center_popups": ("Okienka na środku", "Dzisiaj → HRV, tętno, sen, obciążenie, status: szczegóły otwierają się na środku ekranu, nie od dołu."),
    "vo2max_detail": ("VO2max: wykres i opis", "Dzisiaj → kafelek VO2max otwiera wykres (2 tygodnie / miesiąc / 3 miesiące) i wyjaśnienie. Status treningowy zajmuje pół szerokości."),
    "voice_input": ("Mówienie zamiast pisania", "Czat i notatki: przycisk mikrofonu – nagrywasz, a tekst pojawia się w polu wiadomości (rozpoznawanie mowy na tym Macu)."),
    "today_layout": ("Nowy ekran Dzisiaj", "Wskazówki na górze, bez opisu zrobionej jazdy; HRV i tętno spoczynkowe jako półkola z wykresem po dotknięciu; kolory nocy wg jakości snu; przyciski moc/tętno przy zrobionym treningu."),
    "chat_interrupt": ("Kolejna wiadomość przerywa trenera", "Czat: gdy trener jeszcze myśli, a Ty dopiszesz coś nowego, zaczyna od nowa i odpowiada na wszystkie wiadomości naraz."),
    "plan_v2": ("Plan: przybliżanie interwałów", "Plan: dotknij kroku, żeby przybliżyć go na wykresie (przytrzymaj i przesuwaj po liście); wynik tygodnia u góry; krótszy opis trenera z nagłówkami, bez dopisków w nawiasach."),
    "glow_ui": ("Nowy wygląd", "Ciemny wygląd z poświatą: szklane karty z kolorem danej wartości, świecące pierścienie i wykresy, pływający pasek zakładek, nowa czcionka liczb. Zawsze ciemny."),
    "lime_ui": ("Wygląd czarny z akcentem", "Czarny wygląd z jednym jasnoniebieskim akcentem: okrągłe przyciski z obwódką, kropkowane tła wykresów, pasek ikon z kolorową pigułką. Ma pierwszeństwo przed „Nowy wygląd”."),
    "sq_ui": ("Wygląd czerwone karty", "Czarne, mocno zaokrąglone karty z jedną czerwoną w pomarańczowe paski, cienkie duże liczby, przyciski-pigułki ze strzałką, podziałki i małe paski zakresu; nowy układ góry ekranu Dzisiaj i drobne animacje. Ma pierwszeństwo przed innymi wyglądami."),
    "soft_ui": ("Wygląd jasny, miękki", "Jasny wygląd: prawie białe karty z miękkim cieniem, granatowy tekst (Outfit), szałwiowy pas u góry z białym arkuszem, pastelowa karta, okrągłe przyciski z obwódką, cienkie łuki. Ma pierwszeństwo przed innymi wyglądami."),
    "sp_ui": ("Wygląd kropkowy", "Jasnoszary wygląd: liczby z kropek, karty z miękkim gradientem (zieleń, pomarańcz, róż) i ziarnem, limonkowe etykiety, oś ostatnich dni z trendem, karty pomiarów z małymi wykresami, tydzień jako karty z kulami; na komputerze lista wartości z lewej. Ma pierwszeństwo przed innymi wyglądami."),
    "wahoo": ("Połączenie z Wahoo", "Ustawienia → Połączenia → Wahoo: jazdy z licznika ELEMNT / trenażera KICKR (moc, tętno, TSS)."),
}
RELEASED: set[str] = set()


def _feature_switches() -> dict[str, bool]:
    raw = db.get_kv("dev_features")
    return json.loads(raw) if raw else {}


def flags() -> dict[str, bool]:
    """Which features this install shows: released ones always; the others only in developer mode (on by default)."""
    dev, switches = enabled(), _feature_switches()
    return {k: k in RELEASED or (dev and switches.get(k, True)) for k in FEATURES}


def set_feature(key: str, on: bool) -> None:
    if key not in FEATURES:
        raise KeyError(key)
    switches = _feature_switches()
    switches[key] = on
    db.set_kv("dev_features", json.dumps(switches))


def _log_path():
    return settings.data_dir / "logs" / "coach.log"


def _log_lines(max_bytes: int = 600_000) -> list[str]:
    path = _log_path()
    if not path.exists():
        return []
    with path.open("rb") as f:
        f.seek(max(0, path.stat().st_size - max_bytes))
        return f.read().decode("utf-8", "replace").splitlines()


def _usage_today(lines: list[str]) -> dict[str, int]:
    today = date.today().isoformat()
    tot = {"runs": 0, "in": 0, "cache_read": 0, "cache_write": 0, "out": 0}
    for line in lines:
        if not line.startswith(today):
            continue
        m = re.search(r"tokens in=(\d+) cache_read=(\d+) cache_write=(\d+) out=(\d+)", line)
        if m:
            vals = list(map(int, m.groups()))
        elif "coach run" in line and "usage=" in line:
            g = lambda k: int((re.search(rf"\b{k}=(\d+)", line) or [0, 0])[1])
            vals = [g("input_tokens"), g("cache_read_input_tokens"), g("cache_creation_input_tokens"), g("output_tokens")]
        else:
            continue
        tot["runs"] += 1
        for k, v in zip(("in", "cache_read", "cache_write", "out"), vals):
            tot[k] += v
    return tot


def _commit() -> str:
    try:
        return updates._git("log", "-1", "--format=%h · %cd", "--date=format:%Y-%m-%d %H:%M", timeout=10)
    except Exception:
        return "?"


def info() -> dict[str, Any]:
    if not enabled():
        return {"enabled": False}
    lines = _log_lines()
    sched = jobs.SCHED
    names = {"morning": "Raport poranny", "activities": "Nowe treningi", "sync": "Synchronizacja", "updates": "Aktualizacje", "checkin": "Statystyki dla autora"}
    job_list = [{"id": names.get(j.id, j.id), "next": j.next_run_time.strftime("%H:%M") if j.next_run_time else "–"}
                for j in (sched.get_jobs() if sched else [])]
    db_size = settings.db_path.stat().st_size if settings.db_path.exists() else 0
    log_tail = [l for l in lines if not l.startswith("INFO:     ") and " apscheduler." not in l][-80:]
    return {
        "enabled": True,
        "version": updates.current_version(),
        "commit": _commit(),
        "update_mode": updates.mode(),
        "engine": coach.engine(),
        "model": coach.api_model() if coach.engine() == "api" else "plan Claude (claude -p)",
        "busy": jobs.busy(),
        "uptime_min": round((time.time() - STARTED) / 60),
        "python": sys.version.split()[0],
        "os": f"{platform.system()} {platform.release()}",
        "pid": os.getpid(),
        "timezone": settings.timezone,
        "db_mb": round(db_size / 1e6, 1),
        "jobs": job_list,
        "usage_today": _usage_today(lines),
        "log": log_tail,
        "users": checkin.users(),
        "features": [{"key": k, "title": t, "desc": d, "released": k in RELEASED, "on": flags()[k]}
                     for k, (t, d) in FEATURES.items()],
        "home": checkin.is_home(),
    }


ACTIONS = {
    "sync": ("Synchronizacja danych", lambda: sync.run()),
    "activities": ("Sprawdzenie nowych treningów", lambda: jobs.poll_activities()),
    "morning": ("Raport poranny (wymuszony)", lambda: jobs.morning_check(force=True)),
    "updates": ("Sprawdzenie i instalacja aktualizacji", lambda: updates.nightly()),
}
