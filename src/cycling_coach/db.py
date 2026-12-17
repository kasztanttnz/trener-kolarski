"""SQLite storage: chat history, athlete profile, plans, push subscriptions."""

from __future__ import annotations

import json
import sqlite3
import threading
from datetime import datetime
from typing import Any

from .config import settings

_lock = threading.Lock()
_conn = sqlite3.connect(settings.db_path, check_same_thread=False)
_conn.row_factory = sqlite3.Row
_conn.executescript(
    """
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        role TEXT NOT NULL,      -- user | coach | trigger (hidden instruction to the coach)
        kind TEXT NOT NULL,      -- chat | morning | activity | info
        content TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS plans (
        date TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        details TEXT,
        garmin_workout_id TEXT,
        updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS seen_activities (id TEXT PRIMARY KEY, ts TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, sub TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS goals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,          -- e.g. "FTP", "Waga", "Moc 5 min"
        unit TEXT NOT NULL,          -- W, kg, W/kg, min, ...
        baseline REAL,               -- value when the goal was set
        current REAL,                -- latest known value
        target REAL NOT NULL,
        target_date TEXT NOT NULL,   -- YYYY-MM-DD
        notes TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',  -- active | achieved | dropped
        updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT NOT NULL,
        name TEXT NOT NULL,
        type TEXT NOT NULL,      -- race | event | test | camp | other
        priority TEXT NOT NULL,  -- A | B | C
        notes TEXT NOT NULL DEFAULT ''
    );
    """
)
if "images" not in {r[1] for r in _conn.execute("PRAGMA table_info(messages)")}:
    _conn.execute("ALTER TABLE messages ADD COLUMN images TEXT")  # JSON list of upload file names
    _conn.commit()


def _now() -> str:
    return datetime.now().isoformat(timespec="seconds")


def _exec(sql: str, params: tuple = ()) -> sqlite3.Cursor:
    with _lock:
        cur = _conn.execute(sql, params)
        _conn.commit()
        return cur


def _query(sql: str, params: tuple = ()) -> list[sqlite3.Row]:
    with _lock:
        return _conn.execute(sql, params).fetchall()


# --- messages -------------------------------------------------------------

def add_message(role: str, content: str, kind: str = "chat", images: list[str] | None = None) -> int:
    return _exec(
        "INSERT INTO messages (ts, role, kind, content, images) VALUES (?, ?, ?, ?, ?)",
        (_now(), role, kind, content, json.dumps(images) if images else None),
    ).lastrowid


def _with_images(r: sqlite3.Row) -> dict[str, Any]:
    d = dict(r)
    d["images"] = json.loads(d["images"]) if d.get("images") else []
    return d


def visible_messages(after_id: int = 0, limit: int = 200) -> list[dict[str, Any]]:
    rows = _query(
        "SELECT * FROM messages WHERE role != 'trigger' AND id > ? ORDER BY id DESC LIMIT ?",
        (after_id, limit),
    )
    return [_with_images(r) for r in reversed(rows)]


def recent_history(limit: int = 30) -> list[dict[str, Any]]:
    rows = _query("SELECT * FROM messages ORDER BY id DESC LIMIT ?", (limit,))
    return [_with_images(r) for r in reversed(rows)]


def clear_history() -> None:
    _exec("DELETE FROM messages")
    uploads = settings.data_dir / "uploads"
    if uploads.exists():
        for f in uploads.iterdir():
            f.unlink(missing_ok=True)


# --- key/value --------------------------------------------------------------

def get_kv(key: str, default: str | None = None) -> str | None:
    rows = _query("SELECT value FROM kv WHERE key = ?", (key,))
    return rows[0]["value"] if rows else default


def set_kv(key: str, value: str) -> None:
    _exec("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", (key, value))


def delete_kv(key: str) -> None:
    _exec("DELETE FROM kv WHERE key = ?", (key,))


# --- plans ------------------------------------------------------------------

def save_plan(date: str, title: str, description: str, details: Any = None) -> None:
    _exec(
        """INSERT INTO plans (date, title, description, details, updated) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(date) DO UPDATE SET title = excluded.title, description = excluded.description,
           details = excluded.details, updated = excluded.updated""",
        (date, title, description, json.dumps(details, ensure_ascii=False) if details is not None else None, _now()),
    )


def merge_plan_details(date: str, extra: dict[str, Any]) -> None:
    plan = get_plan(date)
    if not plan:
        return
    details = json.loads(plan["details"]) if plan.get("details") else {}
    details.update(extra)
    _exec("UPDATE plans SET details = ? WHERE date = ?", (json.dumps(details, ensure_ascii=False), date))


def set_plan_garmin_id(date: str, workout_id: str | None) -> None:
    _exec("UPDATE plans SET garmin_workout_id = ? WHERE date = ?", (workout_id, date))


def get_plan(date: str) -> dict[str, Any] | None:
    rows = _query("SELECT * FROM plans WHERE date = ?", (date,))
    return dict(rows[0]) if rows else None


def get_plans(start: str, end: str) -> list[dict[str, Any]]:
    rows = _query("SELECT * FROM plans WHERE date BETWEEN ? AND ? ORDER BY date", (start, end))
    return [dict(r) for r in rows]


def delete_plan(date: str) -> None:
    _exec("DELETE FROM plans WHERE date = ?", (date,))


# --- activities ---------------------------------------------------------------

def is_seen(activity_id: str) -> bool:
    return bool(_query("SELECT 1 FROM seen_activities WHERE id = ?", (activity_id,)))


def mark_seen(activity_id: str) -> None:
    _exec("INSERT OR IGNORE INTO seen_activities (id, ts) VALUES (?, ?)", (activity_id, _now()))


def seen_count() -> int:
    return _query("SELECT COUNT(*) AS n FROM seen_activities")[0]["n"]


# --- push subscriptions --------------------------------------------------------

def add_push_sub(sub: dict[str, Any]) -> None:
    _exec(
        "INSERT INTO push_subs (endpoint, sub) VALUES (?, ?) ON CONFLICT(endpoint) DO UPDATE SET sub = excluded.sub",
        (sub["endpoint"], json.dumps(sub)),
    )


def push_subs() -> list[dict[str, Any]]:
    return [json.loads(r["sub"]) for r in _query("SELECT sub FROM push_subs")]


def remove_push_sub(endpoint: str) -> None:
    _exec("DELETE FROM push_subs WHERE endpoint = ?", (endpoint,))


# --- events (races, competitions, camps) ------------------------------------------

def save_event(date: str, name: str, type_: str, priority: str, notes: str, event_id: int = 0) -> int:
    if event_id:
        _exec("UPDATE events SET date = ?, name = ?, type = ?, priority = ?, notes = ? WHERE id = ?",
              (date, name, type_, priority, notes, event_id))
        return event_id
    return _exec("INSERT INTO events (date, name, type, priority, notes) VALUES (?, ?, ?, ?, ?)",
                 (date, name, type_, priority, notes)).lastrowid


def delete_event(event_id: int) -> None:
    _exec("DELETE FROM events WHERE id = ?", (event_id,))


def upcoming_events(from_date: str, limit: int = 50) -> list[dict[str, Any]]:
    rows = _query("SELECT * FROM events WHERE date >= ? ORDER BY date LIMIT ?", (from_date, limit))
    return [dict(r) for r in rows]


# --- today summary (written by the coach with the morning report) ---------------------

def save_today_summary(day: str, summary: dict[str, Any]) -> None:
    set_kv(f"today:{day}", json.dumps({**summary, "updated": _now()}, ensure_ascii=False))


def get_today_summary(day: str) -> dict[str, Any] | None:
    raw = get_kv(f"today:{day}")
    return json.loads(raw) if raw else None


# --- goals -----------------------------------------------------------------------------

def save_goal(goal_id: int, name: str, unit: str, baseline: float | None, current: float | None,
              target: float, target_date: str, notes: str, status: str) -> int:
    if goal_id:
        _exec("""UPDATE goals SET name = ?, unit = ?, baseline = COALESCE(?, baseline), current = COALESCE(?, current),
                 target = ?, target_date = ?, notes = ?, status = ?, updated = ? WHERE id = ?""",
              (name, unit, baseline, current, target, target_date, notes, status, _now(), goal_id))
        return goal_id
    return _exec("""INSERT INTO goals (name, unit, baseline, current, target, target_date, notes, status, updated)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                 (name, unit, baseline, current if current is not None else baseline, target, target_date, notes, status, _now())).lastrowid


def goals(include_closed: bool = False) -> list[dict[str, Any]]:
    sql = "SELECT * FROM goals" + ("" if include_closed else " WHERE status = 'active'") + " ORDER BY target_date"
    return [dict(r) for r in _query(sql)]
