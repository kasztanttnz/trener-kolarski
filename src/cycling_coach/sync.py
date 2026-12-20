"""Automatic data sync: a compact snapshot of the newest Garmin health data and activities from Garmin and Strava.

Runs right after a successful connection and then every 30 minutes. The snapshot is shown in the app and given to the coach.
"""

from __future__ import annotations

import json
import logging
import threading
from datetime import datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

from . import wahoo, db, garmin, strava
from .config import settings

log = logging.getLogger(__name__)
_lock = threading.Lock()


def _num(v: Any, nd: int = 0) -> Any:
    return round(v, nd) if isinstance(v, (int, float)) and nd else (round(v) if isinstance(v, (int, float)) else v)


def _garmin_health(day: str) -> dict[str, Any]:
    f = garmin.find_key
    sleep = garmin._call("get_sleep_data", day)
    hrv = garmin._call("get_hrv_data", day)
    ready = garmin._call("get_morning_training_readiness", day)
    stats = garmin._call("get_stats", day)
    status = garmin._call("get_training_status", day)
    sleep_s = f(sleep, "sleepTimeSeconds")
    scores = f(sleep, "sleepScores")
    out = {
        "sleep_h": round(sleep_s / 3600, 1) if isinstance(sleep_s, (int, float)) else None,
        "sleep_score": f(scores, "value") if scores else None,
        "hrv_ms": f(hrv, "lastNightAvg"),
        "hrv_weekly_ms": f(hrv, "weeklyAvg"),
        "hrv_status": f(hrv, "status"),
        "resting_hr": f(stats, "restingHeartRate") or f(sleep, "restingHeartRate"),
        "body_battery": f(stats, "bodyBatteryMostRecentValue"),
        "body_battery_high": f(stats, "bodyBatteryHighestValue"),
        "stress_avg": f(stats, "averageStressLevel"),
        "readiness_score": f(ready, "score"),
        "readiness_level": f(ready, "level"),
        "training_status": f(status, "trainingStatusFeedbackPhrase"),
        "acute_load": _num(f(status, "dailyTrainingLoadAcute")),
        "chronic_load": _num(f(status, "dailyTrainingLoadChronic")),
        "acwr": f(status, "dailyAcuteChronicWorkloadRatio"),
        "acwr_status": f(status, "acwrStatus"),
        "acute_opt_min": _num(f(status, "minTrainingLoadChronic")),
        "acute_opt_max": _num(f(status, "maxTrainingLoadChronic")),
        # Training load focus, last 4 weeks (Garmin: low aerobic / high aerobic / anaerobic, with target ranges)
        "load_low": _num(f(status, "monthlyLoadAerobicLow")),
        "load_low_min": f(status, "monthlyLoadAerobicLowTargetMin"), "load_low_max": f(status, "monthlyLoadAerobicLowTargetMax"),
        "load_high": _num(f(status, "monthlyLoadAerobicHigh")),
        "load_high_min": f(status, "monthlyLoadAerobicHighTargetMin"), "load_high_max": f(status, "monthlyLoadAerobicHighTargetMax"),
        "load_anaer": _num(f(status, "monthlyLoadAnaerobic")),
        "load_anaer_min": f(status, "monthlyLoadAnaerobicTargetMin"), "load_anaer_max": f(status, "monthlyLoadAnaerobicTargetMax"),
        "load_balance": f(status, "trainingBalanceFeedbackPhrase"),
        "vo2max": f(status, "vo2MaxPreciseValue") or f(status, "vo2MaxValue"),
        "steps": f(stats, "totalSteps"),
        "body_battery_low": f(stats, "bodyBatteryLowestValue"),
        # last night in detail, for the sleep chart
        "deep_s": f(sleep, "deepSleepSeconds"), "light_s": f(sleep, "lightSleepSeconds"),
        "rem_s": f(sleep, "remSleepSeconds"), "awake_s": f(sleep, "awakeSleepSeconds"),
        "sleep_start": _clock(f(sleep, "sleepStartTimestampLocal")), "sleep_end": _clock(f(sleep, "sleepEndTimestampLocal")),
        "hrv_low": (f(hrv, "baseline") or {}).get("balancedLow") if isinstance(f(hrv, "baseline"), dict) else None,
        "hrv_high": (f(hrv, "baseline") or {}).get("balancedUpper") if isinstance(f(hrv, "baseline"), dict) else None,
    }
    out.update(_recovery(day))
    keep_zero = {"recovery_min", "load_low", "load_high", "load_anaer", "load_low_min", "load_high_min", "load_anaer_min"}
    return {k: v for k, v in out.items() if v not in (None, "") and (v != 0 or k in keep_zero)}


def _recovery(day: str) -> dict[str, Any]:
    """Garmin's recovery time (what the watch counts down), from the newest training-readiness update of the day."""
    rows = garmin._call("get_training_readiness", day)
    rows = [r for r in (rows if isinstance(rows, list) else [rows]) if isinstance(r, dict) and isinstance(r.get("recoveryTime"), (int, float))]
    if not rows:
        return {}
    last = max(rows, key=lambda r: str(r.get("timestampLocal") or ""))
    return {"recovery_min": round(last["recoveryTime"]), "recovery_at": str(last.get("timestampLocal") or "")[:19]}


def _clock(ms: Any) -> str | None:
    """Garmin 'local' timestamps are milliseconds with the local time written as if it were UTC."""
    if not isinstance(ms, (int, float)):
        return None
    from datetime import timezone
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).strftime("%H:%M")


# --- daily history for the trend charts (kept in the database, last 30 days) ---------------------

HISTORY_KEYS = ("sleep_h", "sleep_score", "hrv_ms", "resting_hr", "readiness_score", "body_battery_high",
                "deep_s", "light_s", "rem_s", "awake_s", "sleep_start", "sleep_end", "hrv_low", "hrv_high")
# Nights the app can show in detail when a past day is tapped on the chart.
_NIGHT_KEYS = ("deep_s", "light_s", "rem_s", "awake_s", "sleep_start", "sleep_end", "hrv_low", "hrv_high")


def history() -> dict[str, dict[str, Any]]:
    raw = db.get_kv("health_history")
    return json.loads(raw) if raw else {}


def _save_history(hist: dict[str, dict[str, Any]]) -> None:
    keep = dict(sorted(hist.items())[-30:])
    db.set_kv("health_history", json.dumps(keep))


def _update_history(day: str, health: dict[str, Any]) -> None:
    hist = history()
    row = {k: health.get(k) for k in HISTORY_KEYS if health.get(k) is not None}
    if row:
        hist[day] = {**hist.get(day, {}), **row}
    # Once a day, fill in missing recent days from Garmin (first sync after connecting, or after gaps).
    today = datetime.now(ZoneInfo(settings.timezone)).date()
    missing = [d for d in (str(today - timedelta(days=i)) for i in range(1, 10))
               if d not in hist or (hist[d].get("sleep_h") and "sleep_start" not in hist[d])]
    if missing and db.get_kv("history_backfill") != str(today):
        db.set_kv("history_backfill", str(today))
        for r in garmin.wellness_trend(10):
            if r["date"] in hist and r["date"] == str(today):
                continue
            hist.setdefault(r["date"], {}).update({k: v for k, v in {
                "sleep_h": r.get("sleep_h"), "sleep_score": r.get("sleep_score"), "hrv_ms": r.get("hrv_last_night_avg"),
                "resting_hr": r.get("resting_hr"), "readiness_score": r.get("readiness_score"),
                **{k: r.get(k) for k in _NIGHT_KEYS},
            }.items() if v is not None})
    _save_history(hist)


def _sleep_summary(day: str, h: dict[str, Any]) -> None:
    """Push "Podsumowanie snu" once a day, as soon as the watch has synced last night."""
    if not h.get("sleep_h") or db.get_kv("sleep_push_done") == day:
        return
    db.set_kv("sleep_push_done", day)
    mins = round(h["sleep_h"] * 60)
    parts = [f"{mins // 60} h {mins % 60} min" + (f", wynik {h['sleep_score']}" if h.get("sleep_score") else "")]
    if h.get("hrv_ms"):
        state = ""
        if h.get("hrv_low") and h["hrv_ms"] < h["hrv_low"]:
            state = " (poniżej normy)"
        elif h.get("hrv_high") and h["hrv_ms"] > h["hrv_high"]:
            state = " (powyżej normy)"
        parts.append(f"HRV {h['hrv_ms']} ms{state}")
    if h.get("resting_hr"):
        parts.append(f"tętno spocz. {h['resting_hr']}")
    if h.get("body_battery"):
        parts.append(f"Body Battery {h['body_battery']}")
    from . import push
    try:
        push.notify("Podsumowanie snu", " · ".join(parts), url="/#tab=today", category="sleep")
    except Exception:
        log.exception("sleep push failed")


def _fill_workout_steps(today) -> None:
    """Plans already uploaded to Garmin but without a stored structure: read it back so the app can draw it."""
    for p in db.get_plans(str(today), str(today + timedelta(days=13))):
        details = json.loads(p["details"]) if p.get("details") else {}
        if p.get("garmin_workout_id") and not details.get("steps"):
            steps = garmin.workout_steps(p["garmin_workout_id"])
            if steps:
                db.merge_plan_details(p["date"], {"steps": steps})


def recent_history(days: int = 10) -> list[dict[str, Any]]:
    today = datetime.now(ZoneInfo(settings.timezone)).date()
    hist = history()
    return [{"date": d, **hist.get(d, {})} for d in (str(today - timedelta(days=i)) for i in range(days - 1, -1, -1))]


def _garmin_activities(limit: int = 14) -> list[dict[str, Any]]:
    out = []
    for a in garmin.latest_activities(limit):
        out.append({k: v for k, v in {
            "source": "garmin", "id": a.get("activityId"), "name": a.get("activityName"),
            "start": a.get("startTimeLocal"), "type": (a.get("activityType") or {}).get("typeKey"),
            "min": round((a.get("duration") or 0) / 60),
            "km": round((a.get("distance") or 0) / 1000, 1),
            "avg_w": _num(a.get("averagePower")), "np_w": _num(a.get("normPower")),
            "avg_hr": _num(a.get("averageHR")), "tss": _num(a.get("trainingStressScore")),
        }.items() if v not in (None, "", 0)})
    return out


def _strava_activities(limit: int = 14) -> list[dict[str, Any]]:
    out = []
    for a in strava.latest_activities(limit):
        out.append({k: v for k, v in {
            "source": "strava", "id": a.get("id"), "name": a.get("name"),
            "start": (a.get("start_date_local") or "").replace("Z", ""),
            "type": a.get("sport_type") or a.get("type"),
            "min": round((a.get("moving_time") or 0) / 60),
            "km": round((a.get("distance") or 0) / 1000, 1),
            "avg_w": _num(a.get("average_watts")), "np_w": _num(a.get("weighted_average_watts")),
            "avg_hr": _num(a.get("average_heartrate")),
        }.items() if v not in (None, "", 0)})
    return out


def run() -> dict[str, Any]:
    """Fetch everything that is connected and store the snapshot. Never raises; errors are kept per source."""
    with _lock:
        now = datetime.now(ZoneInfo(settings.timezone))
        snap: dict[str, Any] = {"synced": now.isoformat(timespec="seconds"), "errors": {}}
        if garmin.connected():
            try:
                snap["health"] = _garmin_health(now.date().isoformat())
                _update_history(now.date().isoformat(), snap["health"])
                _sleep_summary(now.date().isoformat(), snap["health"])
                _fill_workout_steps(now.date())
                ftp = garmin.current_ftp()
                if ftp:
                    db.set_kv("ftp", str(round(ftp)))
                snap["garmin_activities"] = _garmin_activities()
            except Exception as exc:
                log.warning("Garmin sync failed: %s", exc)
                snap["errors"]["garmin"] = str(exc)[:300]
        if strava.connected():
            try:
                snap["strava_activities"] = _strava_activities()
            except Exception as exc:
                log.warning("Strava sync failed: %s", exc)
                snap["errors"]["strava"] = str(exc)[:300]
        if wahoo.connected():
            try:
                snap["wahoo_activities"] = wahoo.latest_activities()
            except Exception as exc:
                log.warning("Wahoo sync failed: %s", exc)
                snap["errors"]["wahoo"] = str(exc)[:300]
        db.set_kv("sync", json.dumps(snap, ensure_ascii=False, default=str))
        return snap


def run_in_background() -> None:
    threading.Thread(target=run, daemon=True).start()


def latest() -> dict[str, Any] | None:
    raw = db.get_kv("sync")
    return json.loads(raw) if raw else None


def for_coach() -> str:
    """Short text version for the coach's system prompt."""
    s = latest()
    if not s:
        return "(no sync yet)"
    lines = [f"Synced {s['synced']}."]
    if s.get("health"):
        lines.append("Garmin health today: " + json.dumps(s["health"], ensure_ascii=False))
    acts = (s.get("garmin_activities") or []) + (s.get("strava_activities") or []) + (s.get("wahoo_activities") or [])
    for a in acts[:8]:
        lines.append("- " + json.dumps(a, ensure_ascii=False))
    for src, err in (s.get("errors") or {}).items():
        lines.append(f"{src} sync error: {err}")
    return "\n".join(lines)
