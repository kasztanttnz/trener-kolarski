"""Ride analytics from per-sample power/HR/cadence streams (pure Python, no Garmin calls).

The surge section is the important one for this athlete: it measures how many
efforts went well above FTP, how hard each one was, and whether power collapsed
in the minute after (the "the surges kill me" pattern).
"""

from __future__ import annotations

from typing import Any

POWER_KEYS = ("directPower",)
HR_KEYS = ("directHeartRate",)
CADENCE_KEYS = ("directBikeCadence", "directCadence")

COGGAN_ZONES = [  # (name, lower %FTP inclusive, upper %FTP exclusive)
    ("Z1 regeneracja", 0, 55),
    ("Z2 wytrzymałość", 55, 76),
    ("Z3 tempo", 76, 91),
    ("Z4 próg", 91, 106),
    ("Z5 VO2max", 106, 121),
    ("Z6 beztlenowa", 121, 151),
    ("Z7 neuromięśniowa", 151, 10_000),
]


def _first(sample: dict[str, Any], keys: tuple[str, ...]) -> float | None:
    for k in keys:
        v = sample.get(k)
        if isinstance(v, (int, float)):
            return float(v)
    return None


def resample_1hz(samples: list[dict[str, Any]]) -> dict[str, list[float | None]]:
    """Turn irregular samples into 1 Hz series. Gaps > 5 s are treated as stopped (power 0)."""
    points: list[tuple[float, dict[str, Any]]] = []
    for s in samples:
        if isinstance(s.get("directTimestamp"), (int, float)):
            t = s["directTimestamp"] / 1000.0
        elif isinstance(s.get("sumDuration"), (int, float)):
            t = float(s["sumDuration"])
        else:
            continue
        points.append((t, s))
    points.sort(key=lambda p: p[0])
    out: dict[str, list[float | None]] = {"power": [], "hr": [], "cadence": []}
    if not points:
        return out
    t0 = points[0][0]
    for i, (t, s) in enumerate(points):
        nxt = points[i + 1][0] if i + 1 < len(points) else t + 1
        span = max(1, int(round(nxt - t0)) - len(out["power"]))
        p, h, c = _first(s, POWER_KEYS), _first(s, HR_KEYS), _first(s, CADENCE_KEYS)
        for j in range(span):
            stopped = j >= 5
            out["power"].append(0.0 if stopped else p)
            out["hr"].append(None if stopped else h)
            out["cadence"].append(0.0 if stopped else c)
    return out


def _rolling_mean(values: list[float], window: int) -> list[float]:
    if len(values) < window:
        return []
    acc = sum(values[:window])
    res = [acc / window]
    for i in range(window, len(values)):
        acc += values[i] - values[i - window]
        res.append(acc / window)
    return res


def best_power(power: list[float], window: int) -> float | None:
    r = _rolling_mean(power, window)
    return round(max(r)) if r else None


def normalized_power(power: list[float]) -> float | None:
    r = _rolling_mean(power, 30)
    if not r:
        return None
    return (sum(x**4 for x in r) / len(r)) ** 0.25


def surge_analysis(power: list[float], ftp: float) -> dict[str, Any]:
    """Detect efforts where 5 s power > 120% FTP; describe each and what happened after."""
    p5 = _rolling_mean(power, 5)
    threshold = 1.2 * ftp
    surges: list[dict[str, Any]] = []
    i = 0
    while i < len(p5):
        if p5[i] > threshold:
            start = i
            while i < len(p5) and p5[i] > 1.05 * ftp:
                i += 1
            end = i  # exclusive, in rolling-window index space
            above = [k for k in range(start, min(end + 4, len(power))) if power[k] > 1.05 * ftp]
            a_start, a_end = (above[0], above[-1]) if above else (start, end)
            peak5 = max(p5[start:end])
            after = power[a_end + 1 : a_end + 31]  # the 30 s right after the effort
            after_avg = sum(after) / len(after) if after else None
            surges.append(
                {
                    "t_min": round(a_start / 60, 1),
                    "duration_s": a_end - a_start + 1,
                    "peak_5s_w": round(peak5),
                    "peak_pct_ftp": round(100 * peak5 / ftp),
                    "next_30s_avg_w": round(after_avg) if after_avg is not None else None,
                    "next_30s_pct_ftp": round(100 * after_avg / ftp) if after_avg is not None else None,
                }
            )
            i += 10  # a new surge needs at least ~10 s of separation
        else:
            i += 1
    collapsed = [s for s in surges if s["next_30s_pct_ftp"] is not None and s["next_30s_pct_ftp"] < 60]
    fade = None
    if len(surges) >= 6:
        third = len(surges) // 3
        first = sum(s["peak_5s_w"] for s in surges[:third]) / third
        last = sum(s["peak_5s_w"] for s in surges[-third:]) / third
        fade = round(100 * (last - first) / first, 1)
    return {
        "count": len(surges),
        "collapsed_after_count": len(collapsed),
        "peak_fade_first_vs_last_third_pct": fade,
        "surges": surges[:40],
    }


def decoupling(power: list[float | None], hr: list[float | None]) -> float | None:
    """Aerobic decoupling (Pw:HR), first half vs second half, riding time only."""
    pairs = [(p, h) for p, h in zip(power, hr) if p and h and p > 0]
    if len(pairs) < 1200:  # need at least 20 min
        return None
    half = len(pairs) // 2

    def ratio(chunk: list[tuple[float, float]]) -> float:
        return (sum(p for p, _ in chunk) / len(chunk)) / (sum(h for _, h in chunk) / len(chunk))

    r1, r2 = ratio(pairs[:half]), ratio(pairs[half:])
    return round(100 * (r1 - r2) / r1, 1)


def analyze_streams(samples: list[dict[str, Any]], ftp: float | None) -> dict[str, Any]:
    series = resample_1hz(samples)
    power_raw = series["power"]
    if not any(p for p in power_raw if p):
        return {"note": "Brak danych mocy w tej aktywności (sprawdź miernik mocy / trenażer)."}
    power = [p or 0.0 for p in power_raw]
    hr = series["hr"]
    cad = [c for c in series["cadence"] if c and c > 0]
    hr_vals = [h for h in hr if h]
    np_ = normalized_power(power)
    avg = sum(power) / len(power)
    out: dict[str, Any] = {
        "duration_min": round(len(power) / 60, 1),
        "avg_power_w": round(avg),
        "normalized_power_w": round(np_) if np_ else None,
        "variability_index": round(np_ / avg, 2) if np_ and avg else None,
        "avg_hr": round(sum(hr_vals) / len(hr_vals)) if hr_vals else None,
        "max_hr": round(max(hr_vals)) if hr_vals else None,
        "avg_cadence": round(sum(cad) / len(cad)) if cad else None,
        "best_power_w": {
            label: best_power(power, w)
            for label, w in [("5s", 5), ("15s", 15), ("30s", 30), ("1min", 60), ("3min", 180),
                             ("5min", 300), ("8min", 480), ("20min", 1200), ("45min", 2700)]
        },
        "aerobic_decoupling_pct": decoupling(power_raw, hr),
        "zero_power_pct": round(100 * sum(1 for p in power if p == 0) / len(power), 1),
    }
    if ftp:
        intensity = np_ / ftp if np_ else None
        out["ftp_used_w"] = round(ftp)
        out["intensity_factor"] = round(intensity, 2) if intensity else None
        out["tss"] = round(len(power) * (np_ or 0) * (intensity or 0) / (ftp * 3600) * 100) if intensity else None
        zones: dict[str, float] = {}
        for name, lo, hi in COGGAN_ZONES:
            secs = sum(1 for p in power if lo <= 100 * p / ftp < hi)
            zones[name] = round(secs / 60, 1)
        out["time_in_power_zones_min"] = zones
        out["surges_above_120pct_ftp"] = surge_analysis(power, ftp)
    return out
