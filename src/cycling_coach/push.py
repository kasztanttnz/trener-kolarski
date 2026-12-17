"""Web Push (VAPID) notifications to the installed PWA."""

from __future__ import annotations

import base64
import json
import logging

from cryptography.hazmat.primitives import serialization
from py_vapid import Vapid
from pywebpush import WebPushException, webpush

from . import db
from .config import settings

log = logging.getLogger(__name__)


def _vapid() -> Vapid:
    if not settings.vapid_key_path.exists():
        v = Vapid()
        v.generate_keys()
        v.save_key(str(settings.vapid_key_path))
        settings.vapid_key_path.chmod(0o600)
    return Vapid.from_file(str(settings.vapid_key_path))


def public_key() -> str:
    raw = _vapid().public_key.public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
    )
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


# Notification types the athlete can switch on/off in Profil -> Powiadomienia.
CATEGORIES = {
    "morning": "Raport poranny i trening na dziś",
    "plan": "Nowa propozycja treningu (zmiana planu)",
    "training": "Podsumowanie treningu po jeździe",
    "sleep": "Podsumowanie snu",
    "chat": "Odpowiedź trenera na czacie",
}


def prefs() -> dict[str, bool]:
    raw = db.get_kv("push_prefs")
    saved = json.loads(raw) if raw else {}
    return {k: bool(saved.get(k, True)) for k in CATEGORIES}


def set_prefs(values: dict[str, bool]) -> dict[str, bool]:
    merged = {**prefs(), **{k: bool(v) for k, v in values.items() if k in CATEGORIES}}
    db.set_kv("push_prefs", json.dumps(merged))
    return merged


def notify(title: str, body: str, url: str = "/", category: str = "") -> int:
    if category and not prefs().get(category, True):
        return 0
    subs = db.push_subs()
    if not subs:
        return 0
    payload = json.dumps({"title": title, "body": body[:180], "url": url, "tag": category or "coach"})
    vapid = _vapid()
    sent = 0
    for sub in subs:
        try:
            webpush(sub, payload, vapid_private_key=vapid, vapid_claims={"sub": settings.vapid_subject}, ttl=12 * 3600)
            sent += 1
        except WebPushException as exc:
            status = getattr(exc.response, "status_code", None)
            if status in (404, 410):  # subscription expired / app removed
                db.remove_push_sub(sub["endpoint"])
            log.warning("push failed (%s): %s", status, exc)
    return sent
