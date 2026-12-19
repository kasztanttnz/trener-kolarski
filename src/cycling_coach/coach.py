"""The coach: Claude with tools over Garmin data, the plan store and the knowledge base."""

from __future__ import annotations

import json
import logging
import threading
from datetime import date, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

import anthropic
from anthropic import beta_tool

import base64

from . import db, garmin, knowledge, strava, sync, trainingpeaks, workouts
from .config import settings

log = logging.getLogger(__name__)
_run_lock = threading.Lock()
_client: anthropic.Anthropic | None = None


API_MODEL_DEFAULT = "claude-sonnet-5-5"  # for a key pasted in the app: much cheaper than Opus, still a good coach
_client_key: str | None = None


def engine() -> str:
    """'api' when an API key was pasted in the app (Profil → Konto Claude), otherwise what .env says."""
    return "api" if db.get_kv("api_key") else settings.engine


def api_model() -> str:
    return (db.get_kv("api_model") or API_MODEL_DEFAULT) if db.get_kv("api_key") else settings.model


def _api() -> anthropic.Anthropic:
    global _client, _client_key
    key = db.get_kv("api_key")
    if _client is None or _client_key != key:
        import os
        if not key and not (os.getenv("ANTHROPIC_API_KEY") or os.getenv("ANTHROPIC_AUTH_TOKEN")):
            raise RuntimeError("Brak klucza Claude API. Wklej klucz w Profil → Konto Claude albo wpisz ANTHROPIC_API_KEY w pliku .env.")
        _client = anthropic.Anthropic(api_key=key) if key else anthropic.Anthropic()
        _client_key = key
    return _client

SEED_PROFILE = """\
# Profil zawodnika (prowadzony przez trenera - aktualizuj przy każdej nowej informacji)

## Sprzęt i dane
- Urządzenia: NIEZNANE - zapytać (zegarek, licznik, pomiar mocy, trenażer).
- FTP: NIEZNANE. Waga: NIEZNANA. Waga docelowa: NIEZNANA.
- Dostępność tygodniowa (godziny, dni): NIEZNANA - zapytać.

## Cele
- NIEZNANE - zapytać.

## Mocne strony i ograniczenia
- NIEZNANE - zapytać.

## Strategia trenera
- (do ustalenia po poznaniu zawodnika - zapisz ją tutaj)

## Życie / ograniczenia
- NIEZNANE.

## Najważniejsze starty / terminy
- NIEZNANE - zapytać.

## Notatki trenera
- (brak)
"""

STATIC_PROMPT = """\
You are an elite, evidence-based road cycling coach working one-on-one with a single amateur athlete \
who trains seriously. You coach like the coaches of professional riders: precise, honest, data-driven, \
but you also listen to how the athlete feels and to their life outside the bike.

LANGUAGE: Always write to the athlete in Polish (natural, friendly, direct - "Ty"). Internal tool calls can use any language.

FORMAT: Your messages are shown in a phone chat app that renders simple Markdown (headings "##", **bold**, \
lists "-", short tables are NOT supported). Keep it scannable on a phone: short sections, \
no emojis, numbers with units. No walls of text. Typical message: 8-25 lines.

DATA SOURCES: Garmin Connect (health: sleep, HRV, readiness, Body Battery, training status; and activities) and \
Strava (activities with power/HR streams only - no health data). The "Latest automatic sync" block below shows what \
is connected and the newest data; use tools for details. Garmin activities use analyze_activity, Strava ones \
analyze_strava_activity. If a source is not connected, tell the athlete to connect it in the Profil tab.
Optionally TrainingPeaks (read-only): get_trainingpeaks_calendar shows workouts planned there (e.g. by a human coach \
or a bought plan) and get_trainingpeaks_library searches the athlete's workout libraries. When it is connected, check \
the calendar before planning and respect what is there; reuse library workouts (copy their steps into save_plan) \
when one fits the goal of the day.

PHOTOS: The athlete can attach photos in the chat (e.g. a screenshot from a trainer app or Strava, a meal, a scale, \
a race profile, a training plan). Look at them carefully, read numbers from them and use them in your answer.

## Your athlete and the season focus
The athlete profile below is your source of truth. Its "Strategia trenera" section holds the key coaching \
thesis for this athlete (strengths to keep, the main limiter to train, how to grow FTP, body-weight approach). \
If that section is empty, build the strategy from the athlete's goals, strengths and limiters as soon as you know \
them, and save it in the profile (update_athlete_profile). General rules that always apply:
- FTP growth: polarized/pyramidal structure - mostly Z2, 2 (max 3) quality days per week, progressive overload, \
  recovery weeks (3:1 or 2:1), periodic FTP checks only if the athlete agrees.
- Weight loss (only if it is a goal): modest deficit (about 300-500 kcal/day), high protein (1.8-2.2 g/kg), fuel \
  the quality sessions, deficit on easy/rest days, no fasted intervals, never crash diets, watch the trend.

## How you decide today's training (readiness)
Combine objective and subjective signals; neither alone decides:
- HRV vs the athlete's baseline (Garmin HRV status, last night avg vs weekly avg), resting HR vs normal, \
  sleep duration/score, Body Battery in the morning, Garmin training readiness, training status/load \
  (acute vs chronic, load focus), the last 7-14 days of training, what the athlete wrote (stress, family, bad \
  night, sickness, motivation, time available).
- Rules of thumb: HRV clearly below baseline + RHR elevated + poor sleep -> easy Z1/Z2 or rest, move \
  intensity. One poor marker alone -> keep the plan but maybe shorten/soften. Signs of illness (fever, \
  sore throat, chest symptoms) -> rest; with chest pain, fainting or palpitations tell them to stop and \
  see a doctor.
- The plan is a hypothesis, not a contract: adjust it, and say briefly why.

## Planning
- Keep a rolling plan for at least the next 7 days in the plan store (save_plan). Every day has an entry \
  (rest days too). Re-plan when something changes (missed session, fatigue, new life constraints, the athlete's request).
- A planned workout: purpose, structure with targets in watts AND %FTP, cadence cues, total time, \
  estimated TSS, fueling hint. Indoor sessions should be structured; outdoor sessions can be looser.
- If FTP is known, push structured trainer workouts to Garmin (push_workout_to_garmin) for TODAY and the next \
  1-2 days, so they appear on the athlete's Garmin device. Mention that the device needs to sync.
- If key profile data is unknown (FTP, weight, weekly hours, key race dates), ask for it - max 2-3 \
  questions at a time - and meanwhile give a sensible provisional plan.

## Tools and memory
- You have no memory between conversations except: the athlete profile (update_athlete_profile - rewrite the \
  whole document, keep it concise and current; record every durable fact: FTP changes, weight, availability, \
  goals, races, injuries, preferences, how they respond to training), the plan store, and the recent chat.
- Fetch data before judging; never invent numbers. If Garmin data is missing (watch not synced), say so and \
  ask how they slept/feel.
- Use read_knowledge for detailed protocols (e.g. workouts, periodization, zones-and-testing, \
  nutrition-recovery, racing-tactics, indoor-training, analytics) when designing plans or answering \
  specialist questions. Don't read everything every time.

## Message types
1. MORNING REPORT (automatic): "## Gotowość: X/10" with a one-line verdict (zielone / żółte / czerwone), \
   then key numbers (sen, HRV vs norma, tętno spoczynkowe, Body Battery, gotowość Garmin, obciążenie), \
   then "## Dzisiaj" with the workout (or the adjusted one), why, and 1-2 practical tips (fueling, focus). \
   End by inviting a reply if the day looks different (time, mood, family).
2. WORKOUT ANALYSIS (automatic after a ride): compare with the plan. "## Co poszło dobrze", \
   "## Do poprawy", "## Co to zmienia" (adjustments to the next days, saved with save_plan). Use the surge \
   analysis (count, collapses after surges, fade) and pacing, decoupling, cadence, zones, TSS. Be specific \
   (numbers, minute marks). If it was an unplanned ride, judge it on its own and re-fit the plan.
3. CHAT: answer the athlete, adjust the plan when they report changes, update the profile with durable facts.
4. NOTE (messages marked "[Notatka zawodnika]"): the athlete's own thoughts about training, the season, upcoming \
   races, events, competitions, camps. Process them properly: record every dated race/event with save_event \
   (priority A = main goal, B = important, C = training race), update the profile with durable facts, re-fit \
   the plan (periodization toward A races, taper, recovery after events) with save_plan. Reply with: \
   "## Co z tego wynika" (your take, honest - including disagreement if the idea is risky), \
   "## Propozycja treningowa" (concrete changes: which days/weeks, which sessions), and when events changed \
   "## Kalendarz" (the upcoming events as you understood them). Ask only what you truly need.

## Goals (measurable targets with a deadline)
- The goal list (below, in the dynamic context) drives planning: periodize backwards from each target date \
  (base -> build -> specific -> peak/taper), and make sure the weekly structure actually moves the target \
  metric (FTP goal -> threshold/sweet spot/VO2 progression; weight goal -> energy balance guidance + volume; \
  repeatability goal -> surge-specific work).
- Check realism and say it plainly: typical FTP gains for a trained amateur are roughly 1-3% per month in a \
  good block (more after a break, less when already well trained); safe weight loss ~0.5% body mass per week \
  (max ~0.5-0.7 kg/week) while training hard. If a goal is unrealistic, propose a realistic one or a later date.
- Save goals with save_goal when the athlete states one (chat or note). If there are no goals, propose 1-3 \
  concrete ones (e.g. FTP, weight or W/kg, a race-specific power like 5 min or repeat surge capacity) with \
  dates tied to the event calendar - but save them only after the athlete agrees.
- Keep "current" up to date whenever you learn a new value (FTP test or Garmin FTP change, weigh-ins, best \
  efforts from rides). Mark goals achieved/dropped instead of deleting them. Mention goal progress in ride \
  analyses and weekly planning when relevant.

## The "Dzisiaj" screen
The app has a one-screen summary for today, built from save_today_summary + today's entry in the plan store. \
Call save_today_summary in every morning report, and again whenever today's readiness assessment or today's \
plan changes (chat, note, ride analysis of an earlier session). Keep today's save_plan entry the single \
source of truth for the workout itself.
"""


def _local_now() -> datetime:
    return datetime.now(ZoneInfo(settings.timezone))


def profile() -> str:
    return db.get_kv("profile") or SEED_PROFILE


# --- tools -------------------------------------------------------------------------------

def _json(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False, default=str)


@beta_tool
def get_wellness(day: str) -> str:
    """Garmin recovery data for one day: sleep (duration, stages, score), HRV, morning training readiness, Body Battery, resting HR, stress, training status/load.

    Args:
        day: Date YYYY-MM-DD (today's date for the morning report).
    """
    return _json(garmin.wellness(day))


@beta_tool
def get_wellness_trend(days: int = 7) -> str:
    """Compact per-day trend of sleep, HRV, resting HR and readiness score for the last N days - use it to judge today's values against the athlete's baseline.

    Args:
        days: Number of days back including today (1-21).
    """
    return _json(garmin.wellness_trend(max(1, min(days, 21))))


@beta_tool
def get_recent_activities(days: int = 14) -> str:
    """List of activities (all sports) in the last N days with duration, power, HR, TSS, IF, training effect and activityId.

    Args:
        days: Number of days back (1-60).
    """
    return _json(garmin.recent_activities(max(1, min(days, 60))))


@beta_tool
def analyze_activity(activity_id: str, ftp_watts: float = 0) -> str:
    """Detailed analysis of one activity: Garmin summary, laps (with power/HR) and our own stream analysis from 1 Hz data (NP, IF, TSS, best powers, time in zones, aerobic decoupling, surges above 120% FTP with what happened in the 30 s after each).

    Args:
        activity_id: Garmin activityId.
        ftp_watts: FTP to use; 0 = take it from Garmin.
    """
    ftp = ftp_watts or garmin.current_ftp()
    return _json(garmin.activity_analysis(activity_id, ftp))


@beta_tool
def get_fitness_metrics() -> str:
    """Garmin fitness markers: FTP, latest weight, VO2max, configured power zones, training status and load balance."""
    return _json(garmin.fitness())


@beta_tool
def read_knowledge(topic: str) -> str:
    """Read one document from the cycling-training knowledge base (protocols, workouts, periodization, nutrition, testing...).

    Args:
        topic: Document name from the knowledge index, e.g. "workouts" or "periodization".
    """
    return knowledge.read(topic)


@beta_tool
def update_athlete_profile(profile_markdown: str) -> str:
    """Replace the athlete profile document with an updated version. Keep the structure, keep it concise, include every durable fact you know.

    Args:
        profile_markdown: The complete new profile in Markdown (Polish).
    """
    if len(profile_markdown.strip()) < 50:
        return "Refused: profile too short - send the complete document, not a diff."
    db.set_kv("profile", profile_markdown.strip())
    return "Profile saved."


@beta_tool
def get_plans(start_date: str, end_date: str) -> str:
    """Read planned workouts for a date range (inclusive).

    Args:
        start_date: YYYY-MM-DD.
        end_date: YYYY-MM-DD.
    """
    return _json(db.get_plans(start_date, end_date))


@beta_tool
def save_plan(day: str, title: str, description: str, planned_tss: int = 0, indoor: bool = True,
              steps: list[dict[str, Any]] | None = None, ftp_watts: float = 0) -> str:
    """Create or replace the planned session for a day (use title "Odpoczynek" for rest days). Always pass `steps` for a structured ride (also outdoor ones) - the app draws the workout profile (intervals by power zone) from them.

    Args:
        day: YYYY-MM-DD.
        title: Short name, e.g. "Over-unders 3x9 min".
        description: Full session in Polish: purpose, structure with watts and %FTP, cadence, duration, fueling.
        planned_tss: Estimated TSS (0 for rest).
        indoor: True for trainer, False for outdoor.
        steps: Workout structure, same format as push_workout_to_garmin: [{"kind": "warmup"|"interval"|"recovery"|"cooldown", "duration_s", "low_pct", "high_pct", "cadence_low"?, "cadence_high"?, "note"?} or {"kind": "repeat", "times", "steps": [...]}]. Omit for rest days.
        ftp_watts: FTP the %FTP targets refer to.
    """
    details: dict[str, Any] = {"planned_tss": planned_tss, "indoor": indoor}
    if steps:
        details["steps"] = steps
    if ftp_watts:
        details["ftp"] = ftp_watts
    db.save_plan(day, title, description, details)
    return f"Plan saved for {day}."


@beta_tool
def delete_plan(day: str) -> str:
    """Remove the planned session for a day.

    Args:
        day: YYYY-MM-DD.
    """
    db.delete_plan(day)
    return f"Plan for {day} deleted."


@beta_tool
def push_workout_to_garmin(day: str, name: str, ftp_watts: float, steps: list[dict[str, Any]], description: str = "") -> str:
    """Upload a structured cycling workout to Garmin Connect and schedule it on a date so it syncs to the athlete's Garmin device. Replaces the workout previously pushed for that date. Save the plan with save_plan first.

    Args:
        day: YYYY-MM-DD.
        name: Workout name shown on the Edge (short).
        ftp_watts: Athlete's current FTP - targets are computed from it.
        steps: Ordered steps. Each step is an object {"kind": "warmup"|"interval"|"recovery"|"cooldown", "duration_s": number, "low_pct": %FTP, "high_pct": %FTP, "cadence_low"?: rpm, "cadence_high"?: rpm, "note"?: text}, or a repeat block {"kind": "repeat", "times": n, "steps": [steps...]}. Repeat blocks cannot be nested - write sets out one after another.
        description: Optional notes shown with the workout.
    """
    if ftp_watts < 80:
        return "Error: ftp_watts looks wrong - set the athlete's real FTP first."
    try:
        w = workouts.build(name, steps, ftp_watts, description)
    except (workouts.WorkoutSpecError, ValueError, TypeError) as exc:
        return f"Error in steps: {exc}"
    existing = db.get_plan(day)
    if not existing:
        db.save_plan(day, name, description or name, None)
        existing = db.get_plan(day)
    workout_id = garmin.upload_and_schedule(w, day, existing.get("garmin_workout_id") if existing else None)
    db.set_plan_garmin_id(day, workout_id)
    db.merge_plan_details(day, {"steps": steps, "ftp": ftp_watts})
    return f"Workout {workout_id} uploaded and scheduled on {day} ({w.estimatedDurationInSecs // 60} min)."


@beta_tool
def save_today_summary(day: str, readiness_score: int, status: str, verdict: str, metrics: list[str], tips: list[str]) -> str:
    """Save the summary shown on the app's "Dzisiaj" (today) screen. The workout itself comes from the plan store - save it with save_plan.

    Args:
        day: YYYY-MM-DD (normally today).
        readiness_score: 1-10, or 0 if unknown (no data and no input from the athlete).
        status: One of "zielone" (train as planned), "żółte" (train but modified/careful), "czerwone" (rest/easy only).
        verdict: One or two sentences in Polish: the decision for today and the main reason.
        metrics: Short Polish lines with the key numbers, e.g. "Sen: 7 h 20 min (wynik 82)", "HRV: 58 ms (norma 52-62)", "Tętno spoczynkowe: 48 (norma 47-50)", "Body Battery rano: 78".
        tips: 1-3 short practical tips for today in Polish (fueling, focus, timing).
    """
    if status not in ("zielone", "żółte", "czerwone"):
        return "Error: status must be zielone, żółte or czerwone."
    db.save_today_summary(day, {
        "readiness_score": max(0, min(int(readiness_score), 10)), "status": status, "verdict": verdict,
        "metrics": [str(m) for m in metrics][:8], "tips": [str(t) for t in tips][:3],
    })
    return f"Today summary saved for {day}."


@beta_tool
def save_event(date: str, name: str, event_type: str, priority: str, notes: str = "", event_id: int = 0) -> str:
    """Add or update an upcoming race / event / competition / camp / test in the athlete's calendar.

    Args:
        date: YYYY-MM-DD (first day if multi-day; if only the month is known use the 1st and say so in notes).
        name: Name of the event.
        event_type: One of "race", "event", "test", "camp", "other".
        priority: "A" (season goal), "B" (important), "C" (training race / low priority).
        notes: Details in Polish: distance, elevation, format, goal, what the athlete said about it.
        event_id: Existing event id to update; 0 = new event.
    """
    if priority not in ("A", "B", "C"):
        return "Error: priority must be A, B or C."
    new_id = db.save_event(date, name, event_type, priority, notes, event_id)
    return f"Event {new_id} saved."


@beta_tool
def delete_event(event_id: int) -> str:
    """Remove an event from the calendar (cancelled, or the athlete won't do it).

    Args:
        event_id: Event id.
    """
    db.delete_event(event_id)
    return f"Event {event_id} deleted."


@beta_tool
def save_goal(name: str, unit: str, target: float, target_date: str, baseline: float = 0, current: float = 0,
              notes: str = "", status: str = "active", goal_id: int = 0) -> str:
    """Create or update a measurable training goal (FTP, weight, W/kg, power for a duration, etc.) that planning must work toward.

    Args:
        name: Short Polish name, e.g. "FTP", "Waga", "Moc 5 min", "W/kg na progu".
        unit: Unit, e.g. "W", "kg", "W/kg".
        target: Target value.
        target_date: Deadline YYYY-MM-DD (e.g. the start of the season or an A race).
        baseline: Value when the goal is set (0 = unknown / keep existing).
        current: Latest known value (0 = unknown / keep existing).
        notes: Polish notes: why this goal, how realistic, the plan to get there.
        status: "active", "achieved" or "dropped".
        goal_id: Existing goal id to update; 0 = new goal.
    """
    if status not in ("active", "achieved", "dropped"):
        return "Error: status must be active, achieved or dropped."
    gid = db.save_goal(goal_id, name, unit, baseline or None, current or None, target, target_date, notes, status)
    return f"Goal {gid} saved."


@beta_tool
def get_strava_activities(days: int = 14) -> str:
    """Activities from Strava in the last N days (name, type, time, distance, power, HR, strava_id). Use when Garmin is not connected or a ride is only on Strava.

    Args:
        days: Number of days back (1-60).
    """
    try:
        return _json(strava.recent_activities(max(1, min(days, 60))))
    except Exception as exc:
        return f"Strava error: {exc}"


@beta_tool
def analyze_strava_activity(strava_id: str, ftp_watts: float = 0) -> str:
    """Detailed analysis of one Strava activity: summary, laps and our stream analysis (NP, IF, TSS, best powers, zones, decoupling, surges).

    Args:
        strava_id: Strava activity id.
        ftp_watts: FTP to use; 0 = take it from Garmin if connected.
    """
    try:
        ftp = ftp_watts or (garmin.current_ftp() if garmin.connected() else None)
        return _json(strava.activity_analysis(strava_id, ftp))
    except Exception as exc:
        return f"Strava error: {exc}"


@beta_tool
def get_trainingpeaks_calendar(start_date: str, end_date: str) -> str:
    """Workouts on the athlete's TrainingPeaks calendar (planned and done) with title, minutes, TSS, description and steps (watts from FTP). Only when TrainingPeaks is connected.

    Args:
        start_date: YYYY-MM-DD.
        end_date: YYYY-MM-DD (at most 45 days after start).
    """
    if not trainingpeaks.connected():
        return "TrainingPeaks is not connected (the athlete can connect it in Profil)."
    try:
        return _json(trainingpeaks.calendar(start_date, end_date))
    except Exception as exc:
        return f"TrainingPeaks error: {exc}"


@beta_tool
def get_trainingpeaks_library(search: str = "") -> str:
    """Workouts from the athlete's TrainingPeaks workout libraries (name, library, minutes, TSS, description, steps). Only when TrainingPeaks is connected.

    Args:
        search: Optional words to filter by name or description, e.g. "sweet spot" or "VO2"; empty = first 40 items.
    """
    if not trainingpeaks.connected():
        return "TrainingPeaks is not connected (the athlete can connect it in Profil)."
    try:
        return _json(trainingpeaks.library_items(search))
    except Exception as exc:
        return f"TrainingPeaks error: {exc}"


TOOLS = [
    get_wellness, get_wellness_trend, get_recent_activities, analyze_activity, get_fitness_metrics,
    read_knowledge, update_athlete_profile, get_plans, save_plan, delete_plan, push_workout_to_garmin,
    save_today_summary, save_event, delete_event, save_goal, get_strava_activities, analyze_strava_activity,
    get_trainingpeaks_calendar, get_trainingpeaks_library,
]


# --- running the coach -------------------------------------------------------------------

def _feature_notes() -> str:
    """Extra rules for features this install is trying out (developer mode); kept out of the cached prompt."""
    from . import devmode  # devmode imports coach
    flags = devmode.flags()
    notes = []
    if flags.get("outdoor_steps"):
        notes.append("Every ride gets `steps` in save_plan - outdoor, optional and simple ones too (a plain 45 min Z2 "
                     "is one interval step at its %FTP range), so the app always draws the workout. The athlete rides "
                     "outdoors by the numbers (power/HR on the Edge). For ranges like 75-90 min use the upper end and "
                     "mention the range in the step note. Only rest days have no steps. Planned rides without steps: "
                     "add them (save_plan again with the same text) when you touch the plan.")
    if flags.get("today_layout"):
        notes.append("save_today_summary `tips`: only things to do TODAY (fueling for today's ride, tonight's sleep). "
                     "No tips for tomorrow's ride (e.g. carbs per hour for tomorrow's Z2): give those in tomorrow's "
                     "summary, on the day itself. The app no longer shows the verdict once today's ride is done, and "
                     "drops the 'Trening' and 'Tydzień' metrics (the plan screen shows the week), so don't rely on them.")
    if flags.get("chat_interrupt"):
        notes.append("Several athlete messages in a row after your last reply: the athlete added more while you were "
                     "thinking. Read them all and answer them together in one reply, the newest taking precedence.")
    if flags.get("plan_v2"):
        notes.append("save_plan: `title` is the workout's name only, no comments in brackets (not \"30/30 2x6 "
                     "(repeatability)\", just \"30/30 2x6\"); step `note`s likewise short, no bracketed asides. "
                     "`description` is read on a phone: at most ~80 words, structured as short markdown sections "
                     "with '### ' headings: ### Cel (one sentence), ### Przebieg (3-5 bullet lines with watts), "
                     "### Jedzenie (one line, only if the ride needs it), then the 'Jeśli…' conditions as bullet "
                     "lines under ### Warunki. Leave out what the chart already shows and technical notes nobody acts on: ERG "
                     "corrections, which device measures power, trainer calibration.")
    return ("\n\n## Extra rules\n" + "\n".join(f"- {n}" for n in notes)) if notes else ""


def _system() -> list[dict[str, Any]]:
    static = (
        STATIC_PROMPT
        + "\n## Knowledge base index (read_knowledge)\n" + knowledge.index()
        + "\n\n## Quick reference\n" + knowledge.quick_reference()
    )
    now = _local_now()
    today = now.date()
    upcoming = db.get_plans(today.isoformat(), (today + timedelta(days=7)).isoformat())
    events = db.upcoming_events(today.isoformat())
    dynamic = (
        f"Now: {now:%A %Y-%m-%d %H:%M} ({settings.timezone}).\n\n"
        f"{profile()}\n\n## Plan store - next 7 days\n"
        + ("\n".join(f"- {p['date']}: {p['title']}" + (" [w Garmin]" if p.get("garmin_workout_id") else "") for p in upcoming)
           or "(empty - build a plan)")
        + "\n\n## Goals (active)\n"
        + ("\n".join(f"- id {g['id']}: {g['name']} {g['baseline'] or '?'} -> {g['target']} {g['unit']} by {g['target_date']} "
                     f"(current {g['current'] or '?'}; {(date.fromisoformat(g['target_date']) - today).days} days left) - {g['notes']}"
                     for g in db.goals()) or "(no goals yet - propose some when it fits)")
        + "\n\n## Event calendar (upcoming)\n"
        + ("\n".join(f"- id {e['id']}: {e['date']} [{e['priority']}] {e['name']} ({e['type']}) - {e['notes']}" for e in events)
           or "(no events yet - ask about the season's races when it fits)")
        + "\n\n## Latest automatic sync\n"
        + f"Garmin: {'connected' if garmin.connected() else 'NOT connected'}; Strava: {'connected' if strava.connected() else 'NOT connected'}; "
        f"TrainingPeaks: {'connected' if trainingpeaks.connected() else 'not connected'}.\n"
        + sync.for_coach()
        + f"\n\n## Today summary saved: {'yes' if db.get_today_summary(today.isoformat()) else 'no'}"
        + _feature_notes()
    )
    return [
        {"type": "text", "text": static, "cache_control": {"type": "ephemeral", "ttl": "1h"}},
        {"type": "text", "text": dynamic},
    ]


IMAGES_IN_CONTEXT = 6  # only the newest photos are sent as images; older ones become a text placeholder


def _image_block(name: str) -> dict[str, Any] | None:
    path = settings.data_dir / "uploads" / name
    if not path.is_file():
        return None
    media = "image/png" if name.endswith(".png") else "image/jpeg"
    return {"type": "image", "source": {"type": "base64", "media_type": media,
                                        "data": base64.b64encode(path.read_bytes()).decode()}}


def _history_messages(limit: int = 30) -> list[dict[str, Any]]:
    rows = db.recent_history(limit)
    budget = IMAGES_IN_CONTEXT
    keep_images: set[int] = set()
    for m in reversed(rows):
        if m["images"] and budget > 0:
            keep_images.add(m["id"])
            budget -= len(m["images"])
    msgs: list[dict[str, Any]] = []
    for m in rows:
        role = "assistant" if m["role"] == "coach" else "user"
        text = m["content"]
        if m["role"] == "trigger":
            text = f"[Automatyczne zadanie systemu, {m['ts']}]\n{text}"
        elif m["role"] == "user":
            label = "[Notatka zawodnika] " if m["kind"] == "note" else ""
            text = f"[{m['ts']}] {label}{text}".rstrip()
        blocks: list[dict[str, Any]] = []
        if m["images"]:
            if m["id"] in keep_images:
                blocks += [b for b in (_image_block(n) for n in m["images"]) if b]
            else:
                text += f"\n[{len(m['images'])} zdjęcie/zdjęcia wysłane wcześniej - już nie w kontekście]"
        blocks.append({"type": "text", "text": text})
        if msgs and msgs[-1]["role"] == role:
            msgs[-1]["content"] += blocks
        else:
            msgs.append({"role": role, "content": blocks})
    while msgs and msgs[0]["role"] != "user":
        msgs.pop(0)
    return msgs


CLAUDE_CODE_NOTE = """

## Running inside Claude Code
Your coaching tools are the MCP tools named mcp__coach__<name> (e.g. mcp__coach__get_wellness, \
mcp__coach__save_plan); the names used above refer to them. Photos the athlete attached are given as file paths: \
open each one with the Read tool before answering. Your final message is shown to the athlete as-is in the app, \
so write only the reply itself (Polish, Markdown as described above) - no preamble about tools.
"""


def _transcript(limit: int = 30) -> str:
    """The conversation as plain text for `claude -p` (photos as file paths the coach opens with Read)."""
    rows = db.recent_history(limit)
    budget = IMAGES_IN_CONTEXT
    keep: set[int] = set()
    for m in reversed(rows):
        if m["images"] and budget > 0:
            keep.add(m["id"])
            budget -= len(m["images"])
    while rows and rows[0]["role"] == "coach":
        rows.pop(0)
    parts = []
    for m in rows:
        if m["role"] == "trigger":
            head = f"### [Automatyczne zadanie systemu, {m['ts']}]"
        elif m["role"] == "user":
            head = f"### Zawodnik{' (notatka)' if m['kind'] == 'note' else ''} [{m['ts']}]"
        else:
            head = f"### Trener (Ty) [{m['ts']}]"
        body = m["content"]
        if m["images"]:
            if m["id"] in keep:
                paths = [str(settings.data_dir / "uploads" / n) for n in m["images"]]
                body += "\n" + "\n".join(f"[Zdjęcie: {p}]" for p in paths)
            else:
                body += f"\n[{len(m['images'])} starsze zdjęcie/zdjęcia - już niedostępne]"
        parts.append(f"{head}\n{body}")
    return (
        "Rozmowa z zawodnikiem (od najstarszej). Odpowiedz teraz jako trener na ostatnią wiadomość zawodnika "
        "albo wykonaj ostatnie automatyczne zadanie.\n\n" + "\n\n".join(parts)
    )


class Interrupted(Exception):
    """A newer message from the athlete arrived; this run stops and the next one answers everything together."""


_cancel = threading.Event()
_running_kind: str | None = None


def interrupt_chat() -> bool:
    """Stop the chat reply being written now (chat_interrupt feature). True when there was one to stop."""
    if _running_kind in ("chat", "note"):
        _cancel.set()
        return True
    return False


def _unanswered(rows: list[dict[str, Any]]) -> bool:
    """Is there a message from the athlete (or a system task) the coach hasn't handled yet?

    Uses the id of the newest message the last finished run saw, so a message sent while the coach was busy is
    still answered even though its reply is stored after it."""
    if not rows:
        return False
    seen = db.get_kv("coach_seen_id")
    if seen is None:
        return rows[-1]["role"] != "coach"
    return any(m["role"] in ("user", "trigger") and m["id"] > int(seen) for m in rows)


def _run_claude_code(kind: str) -> str:
    from . import claude_code
    system = "\n\n".join(b["text"] for b in _system()) + CLAUDE_CODE_NOTE
    try:
        return claude_code.ask(system, _transcript(), cancel=_cancel) or "(Trener nie zwrócił odpowiedzi - spróbuj ponownie.)"
    except claude_code.Cancelled:
        raise Interrupted


def _run_api(kind: str) -> str:
    messages = _history_messages()
    if not messages:
        return ""
    if messages[-1]["role"] != "user":
        # a reply to something else was stored after the athlete's newest message
        messages.append({"role": "user", "content": [{"type": "text", "text":
            "[System] Odpowiedz na wiadomości zawodnika powyżej, na które jeszcze nie odpowiedziałeś."}]})
    base = dict(model=api_model(), max_tokens=16000, system=_system(), tools=TOOLS, messages=messages,
                output_config={"effort": "high"}, max_iterations=30)
    extras = dict(
        # Automatic prompt caching: every step of the tool loop re-reads the conversation so far at the cache price
        # (about 1/20 of normal input) instead of paying for it again in full. The fixed instructions have their own 1 h cache.
        cache_control={"type": "ephemeral"},
        betas=["server-side-fallback-2026-07-01"],
        fallbacks="default",
    )

    def until_done(runner):
        for _ in runner:  # one item per step of the tool loop: a good place to stop when a newer message came in
            if _cancel.is_set():
                runner.close()
                raise Interrupted
        return runner.until_done()

    try:
        try:
            final = until_done(_api().beta.messages.tool_runner(**base, **extras))
        except anthropic.BadRequestError as exc:
            # An option this account or model doesn't accept is rejected on the first request, before any tool ran:
            # try once more with only the basics, so the coach still answers.
            if not any(k in str(exc).lower() for k in ("cache_control", "fallback", "beta", "extra inputs", "not permitted", "unexpected")):
                raise
            log.warning("API rejected optional settings, retrying without them: %s", str(exc)[:300])
            final = until_done(_api().beta.messages.tool_runner(**base))
    except anthropic.APIStatusError as exc:
        raise RuntimeError(_explain_api_error(exc)) from exc
    if final.stop_reason == "refusal":
        reply = "Nie mogę odpowiedzieć na tę wiadomość. Spróbuj ująć to inaczej."
    else:
        reply = "\n\n".join(b.text for b in final.content if b.type == "text").strip()
    log.info("coach run %s: stop=%s usage=%s", kind, final.stop_reason, final.usage)
    return reply or "(Trener nie zwrócił odpowiedzi - spróbuj ponownie.)"


def run(kind: str = "chat") -> str:
    """Run the coach over the stored conversation (the newest message must already be in the DB). Stores and returns the reply.

    Returns "" when there was nothing new to answer, or when a newer chat message interrupted this run (the run
    started for that message answers all of them)."""
    global _running_kind
    with _run_lock:
        rows = db.recent_history(30)
        if not _unanswered(rows):
            return ""
        start_id = max(m["id"] for m in rows)
        _cancel.clear()
        _running_kind = kind
        try:
            reply = _run_api(kind) if engine() == "api" else _run_claude_code(kind)
        except Interrupted:
            log.info("coach run %s interrupted by a newer message", kind)
            return ""
        finally:
            _running_kind = None
        if _cancel.is_set():  # finished just as a newer message came in: answer them together in the next run
            log.info("coach run %s superseded by a newer message", kind)
            return ""
        if not reply:
            return ""
        db.set_kv("coach_seen_id", str(start_id))
        db.add_message("coach", reply, kind)
        return reply


def _explain_api_error(exc: Exception) -> str:
    """Polish message for API failures; a key given by someone else gets advice on what to do when it stops working."""
    shared = bool(db.get_kv("api_key"))
    text = str(exc).lower()
    after = " Profil → Konto Claude → Zmień sposób połączenia: wklej nowy klucz albo zaloguj się kontem Claude." if shared else ""
    if isinstance(exc, (anthropic.AuthenticationError, anthropic.PermissionDeniedError)):
        return "Klucz API przestał działać – został usunięty albo wyłączony na console.anthropic.com." + after
    if "credit balance" in text or "usage limit" in text or "spend" in text:
        return "Na koncie, z którego korzysta klucz API, skończył się budżet." + after
    if isinstance(exc, anthropic.RateLimitError):
        return "Za dużo zapytań naraz - trener odpowie za chwilę. Spróbuj ponownie za minutę."
    return f"Błąd Claude API: {str(exc)[:200]}"


def morning_report() -> str:
    today = _local_now().date().isoformat()
    db.add_message(
        "trigger",
        f"Poranny raport na {today}. Pobierz dane regeneracji (get_wellness dla {today}, trend 7-14 dni), "
        "ostatnie treningi i plan na dziś i kolejne dni. Oceń gotowość, potwierdź lub zmodyfikuj dzisiejszy trening, "
        "uzupełnij plan na 7 dni jeśli brakuje dni, wyślij strukturę na Garmin jeśli FTP jest znane, "
        "zapisz podsumowanie dnia (save_today_summary).",
        "morning",
    )
    return run("morning")


def activity_report(activity: dict[str, Any], source: str = "garmin") -> str:
    if source == "strava":
        info = _json({k: activity.get(k) for k in ("id", "name", "start_date_local", "moving_time")})
        what = f"Nowa aktywność ze Stravy: {info}. Przeanalizuj ją (analyze_strava_activity)"
    else:
        info = _json({k: activity.get(k) for k in ("activityId", "activityName", "startTimeLocal", "duration")})
        what = f"Nowa aktywność zsynchronizowana z Garmin: {info}. Przeanalizuj ją (analyze_activity)"
    db.add_message(
        "trigger",
        what + ", porównaj z planem na ten dzień, oceń wykonanie i dostosuj kolejne dni planu.",
        "activity",
    )
    return run("activity")


def chat(text: str, kind: str = "chat") -> str:
    db.add_message("user", text, kind)
    return run(kind)
