"""Background jobs: morning report (waits for the watch to sync sleep) and new-activity analysis."""

from __future__ import annotations

import logging
from datetime import datetime
from zoneinfo import ZoneInfo

from apscheduler.schedulers.background import BackgroundScheduler

from . import checkin, coach, db, garmin, push, strava, sync, updates
from .config import settings

log = logging.getLogger(__name__)
MORNING_WINDOW_END = "13:00"


def _preview(text: str) -> str:
    lines = [l.strip("#*- ").strip() for l in text.splitlines() if l.strip()]
    return " · ".join(lines[:2])


def deliver(title: str, text: str, tab: str = "chat", category: str = "chat") -> None:
    try:
        push.notify(title, _preview(text), url=f"/#tab={tab}", category=category)
    except Exception:
        log.exception("push notify failed")


def _plan_snapshot() -> dict[str, str]:
    today = datetime.now(ZoneInfo(settings.timezone)).date()
    from datetime import timedelta
    return {p["date"]: p["title"] for p in db.get_plans(str(today), str(today + timedelta(days=13)))}


ACTIVE = 0  # coach tasks running right now; automatic updates wait until this is 0
_active_lock = __import__("threading").Lock()


def busy() -> bool:
    return ACTIVE > 0


def run_and_notify(title: str, fn, *args, tab: str = "chat", category: str = "chat") -> str:
    """Run a coach task, notify with its summary, and send "Nowa propozycja" if it changed upcoming days of the plan."""
    global ACTIVE
    with _active_lock:
        ACTIVE += 1
    try:
        return _run_and_notify(title, fn, *args, tab=tab, category=category)
    finally:
        with _active_lock:
            ACTIVE -= 1


def _run_and_notify(title: str, fn, *args, tab: str = "chat", category: str = "chat") -> str:
    before = _plan_snapshot()
    reply = fn(*args)
    if not reply:  # nothing new, or a newer message took over: that run will notify
        return reply
    deliver(title, reply, tab, category)
    after = _plan_snapshot()
    changed = sorted(d for d in after if before.get(d) != after[d])
    if changed and category != "morning":
        from datetime import date as _d
        first = changed[0]
        day = _d.fromisoformat(first).strftime("%d.%m")
        more = f" (+{len(changed) - 1} dni)" if len(changed) > 1 else ""
        try:
            push.notify("Nowa propozycja treningu", f"{day}: {after[first]}{more}", url="/#tab=plan", category="plan")
        except Exception:
            log.exception("push notify failed")
    return reply


def morning_check(force: bool = False) -> None:
    """Runs every 15 min in the morning window; sends the report once per day, as soon as sleep data is synced."""
    tz = ZoneInfo(settings.timezone)
    now = datetime.now(tz)
    today = now.date().isoformat()
    if not force:
        if db.get_kv("morning_done") == today:
            return
        if not (settings.morning_time <= now.strftime("%H:%M") < MORNING_WINDOW_END):
            return  # outside the morning window (e.g. server started in the evening)
        past_deadline = now.strftime("%H:%M") >= settings.morning_deadline
        if not past_deadline and not garmin.sleep_synced(today):
            log.info("morning: sleep not synced yet, waiting")
            return
    db.set_kv("morning_done", today)
    try:
        run_and_notify("Raport poranny", coach.morning_report, tab="today", category="morning")
    except Exception as exc:
        log.exception("morning report failed")
        msg = f"Nie udało się przygotować porannego raportu ({type(exc).__name__}: {exc}). Napisz do mnie, jak się czujesz, albo użyj przycisku Raport."
        db.add_message("coach", msg, "info")
        deliver("Trener - błąd", msg, "chat", "morning")


def poll_activities() -> None:
    """New rides get analyzed. Garmin is the main source; Strava is used only when Garmin is not connected."""
    if garmin.connected():
        acts, source = garmin.latest_activities(10), "garmin"
        key = lambda a: str(a.get("activityId"))
        cycling = garmin.is_cycling
    elif strava.connected():
        try:
            acts, source = strava.latest_activities(10), "strava"
        except Exception:
            log.exception("Strava poll failed")
            return
        key = lambda a: f"strava:{a.get('id')}"
        cycling = strava.is_cycling
    else:
        return
    if not acts:
        return
    first_run = db.get_kv(f"first_poll_done:{source}") is None
    for a in reversed(acts):  # oldest first
        aid = key(a)
        if db.is_seen(aid):
            continue
        db.mark_seen(aid)
        if first_run or not cycling(a):
            continue  # don't analyze history on first start; only bike rides get a full analysis
        name = a.get("activityName") or a.get("name") or "trening"
        try:
            run_and_notify(f"Podsumowanie treningu: {name}", coach.activity_report, a, source, category="training")
        except Exception:
            log.exception("activity analysis failed for %s", aid)
    db.set_kv(f"first_poll_done:{source}", "1")


SCHED: BackgroundScheduler | None = None


def start() -> BackgroundScheduler:
    global SCHED
    sched = SCHED = BackgroundScheduler(timezone=settings.timezone, job_defaults={"coalesce": True, "max_instances": 1})
    sched.add_job(morning_check, "interval", minutes=15, id="morning", next_run_time=datetime.now(ZoneInfo(settings.timezone)))
    sched.add_job(poll_activities, "interval", minutes=settings.activity_poll_minutes, id="activities",
                  next_run_time=datetime.now(ZoneInfo(settings.timezone)))
    sched.add_job(sync.run, "interval", minutes=30, id="sync", next_run_time=datetime.now(ZoneInfo(settings.timezone)))
    # New versions are picked up within ~20 minutes of being published (installed when the coach is idle).
    sched.add_job(updates.nightly, "interval", minutes=20, id="updates",
                  next_run_time=datetime.now(ZoneInfo(settings.timezone)) + __import__("datetime").timedelta(minutes=2))
    sched.add_job(checkin.send, "interval", hours=3, id="checkin",
                  next_run_time=datetime.now(ZoneInfo(settings.timezone)) + __import__("datetime").timedelta(minutes=3))
    sched.start()
    return sched
