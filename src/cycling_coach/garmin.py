"""Garmin Connect access (unofficial API via `garminconnect`), returning compact data for the coach."""

from __future__ import annotations

import json
import logging
import os
import shutil
import time
import threading
from datetime import date, datetime, timedelta, timezone
from typing import Any

from garminconnect import Garmin, GarminConnectAuthenticationError
from garminconnect.activity_details import parse_activity_detail_metrics

from .analysis import analyze_streams
from .config import settings

log = logging.getLogger(__name__)
_lock = threading.RLock()
_client: Garmin | None = None

CYCLING_HINTS = ("cycling", "biking", "virtual_ride", "indoor_cycling", "gravel", "mountain")


def interactive_login() -> None:
    """One-time login (asks for MFA code in the terminal). Saves tokens to data/garmin_tokens."""
    email = os.getenv("GARMIN_EMAIL") or input("Garmin e-mail: ").strip()
    password = os.getenv("GARMIN_PASSWORD")
    if not password:
        import getpass
        password = getpass.getpass("Garmin hasło: ")
    g = Garmin(email, password, prompt_mfa=lambda: input("Kod MFA z Garmin: ").strip())
    settings.garmin_tokens.mkdir(parents=True, exist_ok=True)
    g.login(tokenstore=str(settings.garmin_tokens))
    print(f"OK - zalogowano jako {g.get_full_name()}. Tokeny zapisane w {settings.garmin_tokens}")


# --- login from the app (Profile tab): email + password, then an MFA code if Garmin asks for one ---

_pending: dict[str, Any] = {}  # Garmin instance + MFA state waiting for the code (in memory only)


def _finish(g: Garmin) -> str:
    global _client
    settings.garmin_tokens.mkdir(parents=True, exist_ok=True)
    g.client.dump(str(settings.garmin_tokens))
    with _lock:
        _client = None  # next call loads the fresh tokens
    try:
        return client().get_full_name() or ""
    except Exception:
        return ""


def start_web_login(email: str, password: str) -> dict[str, str]:
    g = Garmin(email.strip(), password, return_on_mfa=True)
    status, state = g.login()
    if status == "needs_mfa":
        _pending.clear()
        _pending.update(garmin=g, state=state, exp=time.time() + 600)
        return {"status": "needs_mfa"}
    return {"status": "connected", "name": _finish(g)}


def finish_web_login(code: str) -> dict[str, str]:
    if not _pending or _pending["exp"] < time.time():
        _pending.clear()
        raise RuntimeError("Sesja logowania wygasła - wpisz e-mail i hasło jeszcze raz.")
    g = _pending["garmin"]
    g.resume_login(_pending["state"], code.strip())
    _pending.clear()
    return {"status": "connected", "name": _finish(g)}


def connected() -> bool:
    return settings.garmin_tokens.exists() and any(settings.garmin_tokens.iterdir())


def disconnect() -> None:
    global _client
    with _lock:
        _client = None
        shutil.rmtree(settings.garmin_tokens, ignore_errors=True)


def account_name() -> str:
    try:
        with _lock:
            return client().get_full_name() or ""
    except Exception:
        return ""


def client() -> Garmin:
    global _client
    with _lock:
        if _client is None:
            if not settings.garmin_tokens.exists():
                raise RuntimeError("Brak tokenów Garmin - uruchom najpierw: uv run coach garmin-login")
            g = Garmin(os.getenv("GARMIN_EMAIL"), os.getenv("GARMIN_PASSWORD"))
            g.login(tokenstore=str(settings.garmin_tokens))
            _client = g
        return _client


def _call(fn_name: str, *args: Any, **kwargs: Any) -> Any:
    """Call a Garmin method, re-logging once on auth failure. Errors become a dict, not an exception."""
    global _client
    for attempt in range(2):
        try:
            with _lock:
                return getattr(client(), fn_name)(*args, **kwargs)
        except GarminConnectAuthenticationError:
            _client = None
            if attempt:
                raise
        except Exception as exc:  # Garmin endpoints fail randomly; don't kill the whole report
            log.warning("Garmin %s failed: %s", fn_name, exc)
            return {"error": f"{fn_name}: {exc}"}
    return None


# --- shrinking Garmin's huge JSON ---------------------------------------------------

def slim(obj: Any, max_list: int = 12, depth: int = 0) -> Any:
    """Drop nulls, long time-series arrays and deep nesting so the coach gets the signal, not the noise."""
    if depth > 5:
        return "…"
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            if v is None or v == [] or v == {}:
                continue
            if isinstance(v, list) and len(v) > max_list:
                out[k] = f"<{len(v)} pozycji pominięto>"
                continue
            out[k] = slim(v, max_list, depth + 1)
        return out
    if isinstance(obj, list):
        return [slim(v, max_list, depth + 1) for v in obj]
    if isinstance(obj, float):
        return round(obj, 2)
    return obj


def find_key(obj: Any, key: str) -> Any:
    if isinstance(obj, dict):
        if obj.get(key) is not None:
            return obj[key]
        for v in obj.values():
            r = find_key(v, key)
            if r is not None:
                return r
    elif isinstance(obj, list):
        for v in obj:
            r = find_key(v, key)
            if r is not None:
                return r
    return None


def _clip(obj: Any, limit: int = 7000) -> Any:
    text = json.dumps(obj, ensure_ascii=False, default=str)
    return obj if len(text) <= limit else text[:limit] + "…(ucięte)"


# --- data for the coach -------------------------------------------------------------

def wellness(day: str) -> dict[str, Any]:
    sleep = _call("get_sleep_data", day)
    sleep_dto = sleep.get("dailySleepDTO", sleep) if isinstance(sleep, dict) else sleep
    sleep_extra = {}
    if isinstance(sleep, dict):
        for k in ("avgOvernightHrv", "hrvStatus", "restingHeartRate", "bodyBatteryChange", "avgSleepStress"):
            if sleep.get(k) is not None:
                sleep_extra[k] = sleep[k]
    hrv = _call("get_hrv_data", day)
    stats = _call("get_stats", day)
    stats_keys = ("restingHeartRate", "averageStressLevel", "bodyBatteryHighestValue", "bodyBatteryLowestValue",
                  "bodyBatteryMostRecentValue", "bodyBatteryChargedValue", "bodyBatteryDrainedValue",
                  "totalSteps", "activeKilocalories", "totalKilocalories")
    return {
        "date": day,
        "sleep": _clip(slim({**(sleep_dto if isinstance(sleep_dto, dict) else {}), **sleep_extra})),
        "hrv": _clip(slim(hrv.get("hrvSummary", hrv) if isinstance(hrv, dict) else hrv)),
        "morning_training_readiness": _clip(slim(_call("get_morning_training_readiness", day))),
        "day_stats": {k: stats.get(k) for k in stats_keys if isinstance(stats, dict) and stats.get(k) is not None},
        "training_status": _clip(slim(_call("get_training_status", day)), 5000),
    }


def sleep_synced(day: str) -> bool:
    sleep = _call("get_sleep_data", day)
    return bool(find_key(sleep, "sleepTimeSeconds"))


def _clock(ms: Any) -> str | None:
    """Garmin 'local' timestamps are milliseconds with the local time written as if it were UTC."""
    if not isinstance(ms, (int, float)):
        return None
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).strftime("%H:%M")


def _baseline(hrv: Any, key: str) -> Any:
    b = find_key(hrv, "baseline")
    return b.get(key) if isinstance(b, dict) else None


def wellness_trend(days: int) -> list[dict[str, Any]]:
    today = date.today()
    rows = []
    for i in range(days):
        d = (today - timedelta(days=i)).isoformat()
        sleep = _call("get_sleep_data", d)
        hrv = _call("get_hrv_data", d)
        ready = _call("get_morning_training_readiness", d)
        rows.append({
            "date": d,
            "sleep_h": round((find_key(sleep, "sleepTimeSeconds") or 0) / 3600, 1) or None,
            "sleep_score": find_key(find_key(sleep, "sleepScores"), "value") if find_key(sleep, "sleepScores") else None,
            "hrv_last_night_avg": find_key(hrv, "lastNightAvg"),
            "hrv_weekly_avg": find_key(hrv, "weeklyAvg"),
            "hrv_status": find_key(hrv, "status"),
            "resting_hr": find_key(sleep, "restingHeartRate"),
            "readiness_score": find_key(ready, "score"),
            "readiness_level": find_key(ready, "level"),
            "deep_s": find_key(sleep, "deepSleepSeconds"), "light_s": find_key(sleep, "lightSleepSeconds"),
            "rem_s": find_key(sleep, "remSleepSeconds"), "awake_s": find_key(sleep, "awakeSleepSeconds"),
            "sleep_start": _clock(find_key(sleep, "sleepStartTimestampLocal")),
            "sleep_end": _clock(find_key(sleep, "sleepEndTimestampLocal")),
            "hrv_low": _baseline(hrv, "balancedLow"), "hrv_high": _baseline(hrv, "balancedUpper"),
        })
    return rows


def _compact_activity(a: dict[str, Any]) -> dict[str, Any]:
    keys = ("activityId", "activityName", "startTimeLocal", "duration", "movingDuration", "distance",
            "averagePower", "normPower", "maxPower", "averageHR", "maxHR", "averageBikingCadenceInRevPerMinute",
            "trainingStressScore", "intensityFactor", "aerobicTrainingEffect", "anaerobicTrainingEffect",
            "trainingEffectLabel", "activityTrainingLoad", "calories", "elevationGain")
    out = {k: a.get(k) for k in keys if a.get(k) is not None}
    out["type"] = (a.get("activityType") or {}).get("typeKey")
    for k in ("duration", "movingDuration"):
        if k in out:
            out[k] = f"{round(out[k] / 60)} min"
    if "distance" in out:
        out["distance"] = f"{out['distance'] / 1000:.1f} km"
    return slim(out)


def is_cycling(a: dict[str, Any]) -> bool:
    key = ((a.get("activityType") or {}).get("typeKey") or "").lower()
    return any(h in key for h in CYCLING_HINTS)


def latest_activities(limit: int = 10) -> list[dict[str, Any]]:
    res = _call("get_activities", 0, limit)
    return res if isinstance(res, list) else []


def recent_activities(days: int) -> list[dict[str, Any]]:
    start = (date.today() - timedelta(days=days)).isoformat()
    res = _call("get_activities_by_date", start, date.today().isoformat())
    if not isinstance(res, list):
        return [res]
    return [_compact_activity(a) for a in res]


def current_ftp() -> float | None:
    ftp = find_key(_call("get_cycling_ftp"), "functionalThresholdPower")
    return float(ftp) if isinstance(ftp, (int, float)) and ftp > 0 else None


def fitness() -> dict[str, Any]:
    today = date.today().isoformat()
    return {
        "garmin_ftp": _clip(slim(_call("get_cycling_ftp")), 2000),
        "latest_weight": _clip(slim(_call("get_latest_weight")), 1500),
        "max_metrics_vo2max": _clip(slim(_call("get_max_metrics", today)), 2500),
        "power_zones": _clip(slim(_call("get_power_zones")), 2500),
        "training_status_and_load": _clip(slim(_call("get_training_status", today)), 6000),
    }


def activity_analysis(activity_id: str, ftp: float | None) -> dict[str, Any]:
    summary = _call("get_activity", activity_id)
    summary_dto = summary.get("summaryDTO", {}) if isinstance(summary, dict) else {}
    splits = _call("get_activity_splits", activity_id)
    laps = []
    for lap in (splits.get("lapDTOs") or [])[:40] if isinstance(splits, dict) else []:
        laps.append(slim({
            "lap": lap.get("lapIndex"),
            "min": round((lap.get("duration") or 0) / 60, 1),
            "avg_w": lap.get("averagePower"), "np_w": lap.get("normalizedPower"), "max_w": lap.get("maxPower"),
            "avg_hr": lap.get("averageHR"), "max_hr": lap.get("maxHR"),
            "cad": lap.get("averageBikeCadence"),
        }))
    details = _call("get_activity_details", activity_id, 200_000, 10)
    streams = analyze_streams(parse_activity_detail_metrics(details), ftp) if isinstance(details, dict) and "error" not in details else {"error": str(details)}
    return {
        "activity_id": activity_id,
        "name": summary.get("activityName") if isinstance(summary, dict) else None,
        "type": ((summary.get("activityTypeDTO") or {}).get("typeKey")) if isinstance(summary, dict) else None,
        "start": summary_dto.get("startTimeLocal"),
        "garmin_summary": _clip(slim({k: v for k, v in summary_dto.items() if not isinstance(v, (list, dict))}), 4000),
        "laps": laps,
        "stream_analysis": streams,
    }


def upload_and_schedule(workout: Any, day: str, replace_id: str | None) -> str:
    if replace_id:
        _call("delete_workout", replace_id)
    with _lock:
        res = client().upload_cycling_workout(workout)
    workout_id = str(res.get("workoutId"))
    with _lock:
        client().schedule_workout(workout_id, day)
    return workout_id


def workout_steps(workout_id: str) -> list[dict[str, Any]] | None:
    """Read an uploaded workout back from Garmin as the app's step list (targets in watts), for the plan charts."""
    w = _call("get_workout_by_id", workout_id)
    if not isinstance(w, dict) or "error" in w:
        return None

    def conv(step: dict[str, Any]) -> dict[str, Any]:
        kind = (step.get("stepType") or {}).get("stepTypeKey") or "interval"
        if step.get("type") == "RepeatGroupDTO" or kind == "repeat":
            return {"kind": "repeat", "times": int(step.get("numberOfIterations") or 1),
                    "steps": [conv(c) for c in step.get("workoutSteps") or []]}
        out: dict[str, Any] = {"kind": kind if kind in ("warmup", "cooldown", "interval", "recovery") else "interval",
                               "duration_s": step.get("endConditionValue")}
        if (step.get("targetType") or {}).get("workoutTargetTypeKey") == "power.zone":
            out["low_w"], out["high_w"] = step.get("targetValueOne"), step.get("targetValueTwo")
        if step.get("secondaryTargetValueOne"):
            out["cadence_low"], out["cadence_high"] = step.get("secondaryTargetValueOne"), step.get("secondaryTargetValueTwo")
        if step.get("description"):
            out["note"] = step["description"]
        return {k: v for k, v in out.items() if v is not None}

    steps = []
    for seg in w.get("workoutSegments") or []:
        steps += [conv(s) for s in seg.get("workoutSteps") or []]
    return steps or None


def vo2max_history(start: str, end: str) -> list[dict[str, Any]]:
    """VO2max estimates between two dates (only days on which Garmin updated it); cycling value first."""
    rows = client().connectapi(f"/metrics-service/metrics/maxmet/daily/{start}/{end}") or []
    out = []
    for r in rows:
        cyc, gen = r.get("cycling") or {}, r.get("generic") or {}
        v = cyc.get("vo2MaxPreciseValue") or gen.get("vo2MaxPreciseValue") or cyc.get("vo2MaxValue") or gen.get("vo2MaxValue")
        day = cyc.get("calendarDate") or gen.get("calendarDate")
        if v and day:
            out.append({"date": str(day)[:10], "vo2max": round(float(v), 1)})
    return sorted(out, key=lambda x: x["date"])
