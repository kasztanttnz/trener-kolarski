"""Power profile of a finished ride for the charts: 30 s smoothed power, downsampled, plus time in power zones."""

from __future__ import annotations

import json
from typing import Any

from . import db, garmin, strava
from .analysis import normalized_power, resample_1hz

ZONES = (55, 75, 90, 105, 120, 150)  # upper edges in % FTP for Z1..Z6; above = Z7


def _series(source: str, activity_id: str) -> dict[str, list]:
    if source == "strava":
        streams = strava._get(f"/activities/{activity_id}/streams", keys="time,watts,heartrate", key_by_type="true")
        t = (streams.get("time") or {}).get("data") or []
        w = (streams.get("watts") or {}).get("data") or []
        hr = (streams.get("heartrate") or {}).get("data") or []
        samples = [{"sumDuration": ts, "directPower": w[i] if i < len(w) else None,
                    "directHeartRate": hr[i] if i < len(hr) else None} for i, ts in enumerate(t)]
    else:
        from garminconnect.activity_details import parse_activity_detail_metrics
        details = garmin._call("get_activity_details", activity_id, 200_000, 10)
        if not isinstance(details, dict) or "error" in details:
            raise RuntimeError("Garmin nie zwrócił danych tej jazdy.")
        samples = parse_activity_detail_metrics(details)
    r = resample_1hz(samples)
    return {"power": [p or 0.0 for p in r["power"]], "hr": r["hr"]}


def _downsample_hr(hr: list) -> dict[str, Any]:
    """Heart rate for the chart: about 240 points (mean of each slice, gaps skipped) and the ride's max."""
    vals = [h for h in hr if h]
    if not vals:
        return {"hr_points": []}
    step = max(1, len(hr) // 240)
    pts = []
    for i in range(0, len(hr), step):
        chunk = [h for h in hr[i:i + step] if h]
        pts.append(round(sum(chunk) / len(chunk)) if chunk else None)
    return {"hr_points": pts, "hr_step_s": step, "hr_max": round(max(vals)), "hr_avg": round(sum(vals) / len(vals))}


def profile(source: str, activity_id: str) -> dict[str, Any]:
    key = f"ride2:{source}:{activity_id}"  # ride2: with heart rate
    cached = db.get_kv(key)
    if cached:
        return json.loads(cached)
    series = _series(source, activity_id)
    power, hr_raw = series["power"], series["hr"]
    hr_pts = _downsample_hr(hr_raw)
    if not any(power):
        out: dict[str, Any] = {"points": [], "note": "Brak danych mocy w tej jeździe.", **hr_pts}
    else:
        ftp = float(db.get_kv("ftp") or 0) or garmin.current_ftp() or 0
        win = 30  # smoothing, like a 30 s power average on a bike computer
        smooth, acc = [], 0.0
        for i, p in enumerate(power):
            acc += p
            if i >= win:
                acc -= power[i - win]
            smooth.append(acc / min(i + 1, win))
        step = max(1, len(smooth) // 240)
        points = [round(sum(smooth[i:i + step]) / len(smooth[i:i + step])) for i in range(0, len(smooth), step)]
        zones = [0] * 7
        if ftp:
            for p in power:
                pct = p / ftp * 100
                zones[next((i for i, edge in enumerate(ZONES) if pct <= edge), 6)] += 1
        np_ = normalized_power(power)
        out = {"points": points, "step_s": step, "duration_s": len(power), "ftp": ftp,
               "avg_w": round(sum(power) / len(power)), "np_w": round(np_) if np_ else None, "zones_s": zones, **hr_pts}
    db.set_kv(key, json.dumps(out))
    return out
