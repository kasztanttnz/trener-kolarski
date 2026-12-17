"""Settings loaded from environment / .env."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

PROJECT_ROOT = Path(__file__).resolve().parents[2]
load_dotenv(PROJECT_ROOT / ".env")


def _path(name: str, default: Path) -> Path:
    value = os.getenv(name)
    return Path(value).expanduser() if value else default


@dataclass(frozen=True)
class Settings:
    data_dir: Path
    knowledge_dir: Path
    timezone: str
    morning_time: str        # "HH:MM" - earliest time the morning report may go out
    morning_deadline: str    # "HH:MM" - send even if sleep data has not synced yet
    activity_poll_minutes: int
    model: str
    app_token: str
    vapid_subject: str
    host: str
    port: int
    engine: str              # "claude-code" (your Claude plan via the claude CLI) or "api" (ANTHROPIC_API_KEY)
    claude_bin: str
    claude_code_model: str
    claude_code_fallback: str
    auto_update: bool        # install new versions from the shared repository automatically at night

    @property
    def db_path(self) -> Path:
        return self.data_dir / "coach.sqlite3"

    @property
    def garmin_tokens(self) -> Path:
        return self.data_dir / "garmin_tokens"

    @property
    def vapid_key_path(self) -> Path:
        return self.data_dir / "vapid_private.pem"


def load() -> Settings:
    data_dir = _path("COACH_DATA_DIR", PROJECT_ROOT / "data")
    data_dir.mkdir(parents=True, exist_ok=True)
    return Settings(
        data_dir=data_dir,
        knowledge_dir=_path(
            "COACH_KNOWLEDGE_DIR", PROJECT_ROOT / ".agents" / "skills" / "cycling-training"
        ),
        timezone=os.getenv("COACH_TZ", "Europe/Warsaw"),
        morning_time=os.getenv("COACH_MORNING_TIME", "06:30"),
        morning_deadline=os.getenv("COACH_MORNING_DEADLINE", "09:30"),
        activity_poll_minutes=int(os.getenv("COACH_ACTIVITY_POLL_MINUTES", "15")),
        model=os.getenv("COACH_MODEL", "claude-opus-5-5"),
        app_token=os.getenv("COACH_APP_TOKEN", ""),
        vapid_subject=os.getenv("COACH_VAPID_SUBJECT", "mailto:coach@example.com"),
        host=os.getenv("COACH_HOST", "0.0.0.0"),
        port=int(os.getenv("COACH_PORT", "8787")),
        engine=os.getenv("COACH_ENGINE", "claude-code").strip().lower(),
        claude_bin=os.getenv("COACH_CLAUDE_BIN", ""),
        claude_code_model=os.getenv("COACH_CLAUDE_CODE_MODEL", "opus"),
        claude_code_fallback=os.getenv("COACH_CLAUDE_CODE_FALLBACK", "sonnet"),
        auto_update=os.getenv("COACH_AUTO_UPDATE", "false").strip().lower() in ("1", "true", "yes", "tak"),
    )


settings = load()
