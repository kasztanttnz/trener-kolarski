"""Unread dots on the tab bar: each tab has a "stamp" of its newest content; a dot shows while it differs from the seen one.

Seen stamps are stored on the server, so opening a tab on the phone also clears the dot on the computer.
"""
from __future__ import annotations

import hashlib
import json
from datetime import timedelta

from . import coach, db, sync

TABS = ("today", "chat", "notes", "plan", "profile")


def _hash(value: object) -> str:
    return hashlib.sha1(json.dumps(value, ensure_ascii=False, sort_keys=True, default=str).encode()).hexdigest()[:12]


def _max_id(where: str) -> int:
    row = db._query(f"SELECT MAX(id) AS m FROM messages WHERE role = 'coach' AND {where}")
    return int(row[0]["m"] or 0)


def stamps() -> dict[str, str]:
    today = coach._local_now().date()
    summary = db.get_today_summary(today.isoformat()) or {}
    snap = sync.latest() or {}
    acts = snap.get("garmin_activities") or snap.get("strava_activities") or []
    plans = db.get_plans(today.isoformat(), (today + timedelta(days=13)).isoformat())
    return {
        "today": _hash([today.isoformat(), summary.get("updated")]),
        "chat": str(_max_id("kind != 'note'")),
        "notes": _hash([_max_id("kind = 'note'"), db.upcoming_events(today.isoformat()), db.goals()]),
        "plan": _hash([[p["date"], p["title"], p.get("updated")] for p in plans]),
        "profile": _hash([a.get("id") for a in acts[:5]]),
    }


def _seen() -> dict[str, str]:
    raw = db.get_kv("badges_seen")
    return json.loads(raw) if raw else {}


def unread() -> dict[str, bool]:
    now, seen = stamps(), _seen()
    if not seen:  # first run: nothing counts as unread yet
        db.set_kv("badges_seen", json.dumps(now))
        seen = now
    return {tab: now[tab] != seen.get(tab, now[tab]) for tab in TABS}


def mark_seen(tab: str) -> dict[str, bool]:
    if tab in TABS:
        seen = _seen() or stamps()
        seen[tab] = stamps()[tab]
        db.set_kv("badges_seen", json.dumps(seen))
    return unread()
