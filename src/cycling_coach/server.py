"""FastAPI server: the PWA (chat UI) + JSON API + background jobs."""

from __future__ import annotations

import base64
import json
import logging
import re
import secrets
import uuid
from urllib.parse import quote
import threading
import time
from contextlib import asynccontextmanager
from datetime import date, timedelta
from pathlib import Path
from typing import Any

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from garminconnect import GarminConnectAuthenticationError, GarminConnectTooManyRequestsError

from . import auth, badges, checkin, claude_code, coach, db, devmode, garmin, jobs, push, rides, strava, sync, trainingpeaks, updates, voice, wahoo
from .config import settings

log = logging.getLogger(__name__)
WEB = Path(__file__).parent / "web"
_busy_count = 0
_busy_lock = threading.Lock()


def _token_ok(token: str) -> bool:
    return bool(settings.app_token) and bool(token) and secrets.compare_digest(token, settings.app_token)


def require_token(request: Request) -> None:
    """Logged in = a device session cookie (password login) or the app token (spare key) as Bearer."""
    if auth.valid_session(request.cookies.get(auth.SESSION_COOKIE)):
        return
    if _token_ok(request.headers.get("authorization", "").removeprefix("Bearer ").strip()):
        return
    raise HTTPException(status_code=401, detail="unauthorized")


def _background(title: str, fn, *args: Any, tab: str = "chat", category: str = "chat") -> None:
    def work() -> None:
        global _busy_count
        with _busy_lock:
            _busy_count += 1
        try:
            jobs.run_and_notify(title, fn, *args, tab=tab, category=category)
        except Exception as exc:
            log.exception("background coach task failed")
            detail = str(exc) if isinstance(exc, RuntimeError) else f"{type(exc).__name__}: {exc}"
            db.add_message("coach", f"Błąd: {detail}", "info")
        finally:
            with _busy_lock:
                _busy_count -= 1

    threading.Thread(target=work, daemon=True).start()


@asynccontextmanager
async def lifespan(_: FastAPI):
    if not settings.app_token:
        raise RuntimeError("COACH_APP_TOKEN is not set - run: uv run coach setup")
    sched = jobs.start()
    yield
    sched.shutdown(wait=False)


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
app.mount("/static", StaticFiles(directory=WEB), name="static")


@app.middleware("http")
async def revalidate_static(request: Request, call_next):
    """Make browsers check app.js / app.css for a new version on every load (cheap: ETag -> 304)."""
    response = await call_next(request)
    if request.url.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-cache"
    elif request.url.path.startswith("/api/"):
        response.headers["X-App-Version"] = _asset_version()  # an open app reloads itself when this changes
    return response


def _asset_version() -> str:
    return str(int(max((WEB / f).stat().st_mtime for f in ("app.js", "app.css", "index.html"))))


@app.get("/")
def index() -> HTMLResponse:
    # The version in the URLs makes phones and browsers fetch the new code right after an update.
    html = (WEB / "index.html").read_text(encoding="utf-8")
    v = _asset_version()
    html = html.replace("/static/app.js", f"/static/app.js?v={v}").replace("/static/app.css", f"/static/app.css?v={v}")
    return HTMLResponse(html, headers={"Cache-Control": "no-cache"})


@app.get("/sw.js")
def service_worker() -> FileResponse:
    return FileResponse(WEB / "sw.js", media_type="application/javascript", headers={"Cache-Control": "no-cache"})


@app.get("/manifest.webmanifest")
def manifest() -> FileResponse:
    return FileResponse(WEB / "manifest.webmanifest", media_type="application/manifest+json")


class ChatIn(BaseModel):
    text: str = ""
    kind: str = "chat"  # chat | note
    images: list[str] = []  # data URLs (the app shrinks photos before sending)


UPLOADS = settings.data_dir / "uploads"
MAX_IMAGES = 4
MAX_IMAGE_BYTES = 8 * 1024 * 1024
UPLOAD_NAME = re.compile(r"^[0-9a-f]{32}\.(jpg|png)$")


def _save_image(data_url: str) -> str:
    head, _, b64 = data_url.partition(",")
    try:
        raw = base64.b64decode(b64, validate=True)
    except Exception:
        raise HTTPException(400, "Nieprawidłowe zdjęcie.")
    if len(raw) > MAX_IMAGE_BYTES:
        raise HTTPException(413, "Zdjęcie jest za duże (max 8 MB).")
    if raw[:3] == b"\xff\xd8\xff":
        ext = "jpg"
    elif raw[:8] == b"\x89PNG\r\n\x1a\n":
        ext = "png"
    else:
        raise HTTPException(400, "Obsługiwane są tylko zdjęcia JPG i PNG.")
    UPLOADS.mkdir(parents=True, exist_ok=True)
    name = f"{uuid.uuid4().hex}.{ext}"
    (UPLOADS / name).write_bytes(raw)
    return name


@app.get("/api/messages", dependencies=[Depends(require_token)])
def messages(after: int = 0) -> dict[str, Any]:
    return {"messages": db.visible_messages(after), "busy": _busy_count > 0}


class CodeIn(BaseModel):
    code: str


@app.get("/api/claude", dependencies=[Depends(require_token)])
def claude_status(refresh: bool = False) -> dict[str, Any]:
    return claude_code.status(refresh)


@app.post("/api/claude/login", dependencies=[Depends(require_token)])
def claude_login() -> dict[str, str]:
    try:
        return {"url": claude_code.start_login()}
    except RuntimeError as exc:
        raise HTTPException(502, str(exc))


@app.post("/api/claude/token", dependencies=[Depends(require_token)])
def claude_token_submit(body: CodeIn) -> dict[str, Any]:
    try:
        return claude_code.save_token(body.code[:2000])
    except ValueError as exc:
        raise HTTPException(400, str(exc))


@app.post("/api/claude/code", dependencies=[Depends(require_token)])
def claude_code_submit(body: CodeIn) -> dict[str, Any]:
    try:
        return claude_code.finish_login(body.code)
    except ValueError as exc:
        raise HTTPException(400, str(exc))


@app.post("/api/claude/apikey", dependencies=[Depends(require_token)])
def claude_api_key(body: CodeIn) -> dict[str, Any]:
    try:
        return claude_code.save_api_key(body.code[:500])
    except ValueError as exc:
        raise HTTPException(400, str(exc))


@app.delete("/api/claude/apikey", dependencies=[Depends(require_token)])
def claude_api_key_remove() -> dict[str, Any]:
    return claude_code.remove_api_key()


@app.post("/api/claude/logout", dependencies=[Depends(require_token)])
def claude_logout() -> dict[str, Any]:
    return claude_code.logout()


class CookieIn(BaseModel):
    cookie: str


@app.get("/api/trainingpeaks", dependencies=[Depends(require_token)])
def tp_status() -> dict[str, Any]:
    return trainingpeaks.status()


@app.post("/api/trainingpeaks", dependencies=[Depends(require_token)])
def tp_connect(body: CookieIn) -> dict[str, Any]:
    try:
        return trainingpeaks.connect(body.cookie[:8000])
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(502, f"TrainingPeaks nie przyjął ciasteczka: {exc}")


@app.delete("/api/trainingpeaks", dependencies=[Depends(require_token)])
def tp_disconnect() -> dict[str, Any]:
    trainingpeaks.disconnect()
    return trainingpeaks.status()


@app.get("/api/badges", dependencies=[Depends(require_token)])
def get_badges() -> dict[str, bool]:
    return badges.unread()


@app.post("/api/badges/{tab}/seen", dependencies=[Depends(require_token)])
def badges_seen(tab: str) -> dict[str, bool]:
    return badges.mark_seen(tab)


@app.post("/api/messages", dependencies=[Depends(require_token)])
def post_message(body: ChatIn) -> dict[str, Any]:
    text = body.text.strip()
    if not text and not body.images:
        raise HTTPException(400, "empty")
    if len(body.images) > MAX_IMAGES:
        raise HTTPException(400, f"Maksymalnie {MAX_IMAGES} zdjęcia naraz.")
    images = [_save_image(d) for d in body.images]
    kind = body.kind if body.kind in ("chat", "note") else "chat"
    msg_id = db.add_message("user", text[:6000], kind, images)
    if devmode.flags().get("chat_interrupt"):
        coach.interrupt_chat()  # the reply in progress stops; the run started below answers all new messages at once
    _background("Trener odpowiedział na notatkę" if kind == "note" else "Trener odpowiedział", coach.run, kind,
                tab="notes" if kind == "note" else "chat")
    return {"id": msg_id}


class VoiceIn(BaseModel):
    audio: str  # data URL from the phone's recorder (audio/mp4 on iPhone)


@app.post("/api/transcribe", dependencies=[Depends(require_token)])
def transcribe(body: VoiceIn) -> dict[str, str]:
    """Mic button in the chat: turn a short recording into text (Whisper on this Mac)."""
    if not devmode.flags().get("voice_input"):
        raise HTTPException(404, "not found")
    try:
        raw = base64.b64decode(body.audio.partition(",")[2], validate=True)
    except Exception:
        raise HTTPException(400, "Nieprawidłowe nagranie.")
    if len(raw) > 15 * 1024 * 1024:
        raise HTTPException(413, "Nagranie jest za długie.")
    try:
        return {"text": voice.transcribe(raw)}
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    except Exception as exc:
        log.exception("transcription failed")
        raise HTTPException(500, f"Nie udało się rozpoznać mowy: {exc}")


@app.post("/api/actions/{action}", dependencies=[Depends(require_token)])
def action(action: str) -> dict[str, str]:
    if action == "morning":
        _background("Raport poranny", coach.morning_report, tab="today", category="morning")
    elif action == "analyze-latest":
        if garmin.connected():
            acts = [a for a in garmin.latest_activities(10) if garmin.is_cycling(a)]
            if not acts:
                raise HTTPException(404, "Brak jazd na Garmin")
            db.mark_seen(str(acts[0].get("activityId")))
            _background("Podsumowanie treningu", coach.activity_report, acts[0], "garmin", category="training")
        elif strava.connected():
            acts = [a for a in strava.latest_activities(10) if strava.is_cycling(a)]
            if not acts:
                raise HTTPException(404, "Brak jazd na Stravie")
            db.mark_seen(f"strava:{acts[0].get('id')}")
            _background("Podsumowanie treningu", coach.activity_report, acts[0], "strava", category="training")
        else:
            raise HTTPException(400, "Najpierw połącz Garmin albo Stravę (zakładka Profil).")
    elif action == "reset":
        db.clear_history()
    else:
        raise HTTPException(404, "unknown action")
    return {"ok": "started"}


@app.get("/api/plans", dependencies=[Depends(require_token)])
def plans() -> list[dict[str, Any]]:
    today = date.today()
    ftp = db.get_kv("ftp")
    if not devmode.flags().get("plan_done"):
        return [{**p, "ftp": float(ftp) if ftp else None} for p in db.get_plans(today.isoformat(), (today + timedelta(days=13)).isoformat())]
    start = today - timedelta(days=today.weekday())  # this week's Monday, so finished days show with a ✓
    return [{**p, "ftp": float(ftp) if ftp else None, "done": _ride_on(p["date"]) if p["date"] <= today.isoformat() else None}
            for p in db.get_plans(start.isoformat(), (today + timedelta(days=13)).isoformat())]


@app.get("/api/week", dependencies=[Depends(require_token)])
def week_score() -> dict[str, Any]:
    """Plan → this week at a glance (plan_v2 feature): TSS ridden vs planned, rides, hours. Monday to Sunday."""
    if not devmode.flags().get("plan_v2"):
        raise HTTPException(404, "not found")
    today = date.today()
    start, end = today - timedelta(days=today.weekday()), today + timedelta(days=6 - today.weekday())
    snap = sync.latest() or {}
    acts = snap.get("garmin_activities") or snap.get("strava_activities") or snap.get("wahoo_activities") or []
    rides = [a for a in acts if start.isoformat() <= str(a.get("start") or "")[:10] <= end.isoformat()
             and any(k in str(a.get("type") or "").lower() for k in ("cycl", "ride", "bik"))]
    planned_tss, planned_days, days = 0, 0, []
    ride_days = {str(a.get("start") or "")[:10] for a in rides}
    for p in db.get_plans(start.isoformat(), end.isoformat()):
        tss = int((json.loads(p["details"]) if p.get("details") else {}).get("planned_tss") or 0)
        planned_tss += tss
        planned_days += tss > 0
        if tss > 0:  # each planned ride in date order: ridden, missed, today or still ahead
            d = p["date"]
            days.append({"date": d, "title": p["title"], "tss": tss,
                         "state": "done" if d in ride_days else "missed" if d < today.isoformat() else "today" if d == today.isoformat() else "ahead"})
    planned = {d["date"] for d in days}
    for d in sorted(ride_days - planned):  # rides on days without a planned ride
        days.append({"date": d, "title": "", "tss": 0, "state": "extra"})
    days.sort(key=lambda d: d["date"])
    return {"start": start.isoformat(), "end": end.isoformat(),
            "tss": round(sum(a.get("tss") or 0 for a in rides)), "rides": len(rides),
            "min": round(sum(a.get("min") or 0 for a in rides)),
            "planned_tss": planned_tss, "planned_rides": planned_days, "days": days}


@app.get("/api/today", dependencies=[Depends(require_token)])
def today_view() -> dict[str, Any]:
    today = coach._local_now().date().isoformat()
    return {
        "date": today,
        "summary": db.get_today_summary(today),
        "plan": db.get_plan(today),
        "events": db.upcoming_events(today, 3),
        "goals": db.goals(),
        "sync": sync.latest(),
        "history": sync.recent_history(10),
        "ftp": float(db.get_kv("ftp")) if db.get_kv("ftp") else None,
        "done": _ride_done_today(today),
        "onboarded": db.get_kv("profile") is not None,
    }


@app.get("/api/goals", dependencies=[Depends(require_token)])
def goals() -> list[dict[str, Any]]:
    return db.goals()


@app.get("/api/events", dependencies=[Depends(require_token)])
def events() -> list[dict[str, Any]]:
    return db.upcoming_events(coach._local_now().date().isoformat())


@app.get("/api/profile", dependencies=[Depends(require_token)])
def get_profile() -> dict[str, str]:
    return {"profile": coach.profile()}


@app.get("/api/push/key", dependencies=[Depends(require_token)])
def push_key() -> dict[str, str]:
    return {"key": push.public_key()}


@app.post("/api/push/subscribe", dependencies=[Depends(require_token)])
async def push_subscribe(request: Request) -> dict[str, str]:
    sub = await request.json()
    if not isinstance(sub, dict) or "endpoint" not in sub or "keys" not in sub:
        raise HTTPException(400, "bad subscription")
    db.add_push_sub(sub)
    return {"ok": "subscribed"}


@app.get("/api/push/prefs", dependencies=[Depends(require_token)])
def push_prefs() -> dict[str, Any]:
    return {"prefs": push.prefs(), "labels": push.CATEGORIES}


@app.post("/api/push/prefs", dependencies=[Depends(require_token)])
async def push_prefs_save(request: Request) -> dict[str, Any]:
    body = await request.json()
    return {"prefs": push.set_prefs(body if isinstance(body, dict) else {}), "labels": push.CATEGORIES}


@app.post("/api/push/test", dependencies=[Depends(require_token)])
def push_test() -> dict[str, int]:
    return {"sent": push.notify("Trener", "Powiadomienia działają.")}


@app.get("/api/uploads/{name}", dependencies=[Depends(require_token)])
def upload(name: str) -> FileResponse:
    if not UPLOAD_NAME.match(name) or not (UPLOADS / name).is_file():
        raise HTTPException(404, "not found")
    return FileResponse(UPLOADS / name, headers={"Cache-Control": "private, max-age=31536000, immutable"})


# --- connections: Garmin Connect + Strava, then automatic sync ---------------------------------

def _strava_redirect_uri(request: Request) -> str:
    return str(request.base_url).rstrip("/") + "/strava/callback"


@app.get("/api/connections", dependencies=[Depends(require_token)])
def connections(request: Request) -> dict[str, Any]:
    cid, _ = strava.credentials()
    return {
        "garmin": {"connected": garmin.connected(), "name": db.get_kv("garmin_name", "")},
        "strava": {"configured": strava.configured(), "connected": strava.connected(), "name": strava.account_name(),
                   "client_id": cid, "callback_domain": request.url.hostname},
        "wahoo": {"configured": wahoo.configured(), "connected": wahoo.connected(), "name": wahoo.account_name(),
                  "client_id": wahoo.credentials()[0], "redirect_uri": _wahoo_redirect_uri(request)},
        "sync": sync.latest(),
        "history": sync.recent_history(10),
    }


class GarminLoginIn(BaseModel):
    email: str
    password: str


class CodeIn(BaseModel):
    code: str


def _garmin_error(exc: Exception) -> HTTPException:
    if isinstance(exc, GarminConnectTooManyRequestsError):
        return HTTPException(429, "Garmin blokuje zbyt wiele prób logowania. Odczekaj kilka minut.")
    if isinstance(exc, GarminConnectAuthenticationError):
        return HTTPException(401 if "401" in str(exc) else 400, "Garmin odrzucił logowanie: zły e-mail, hasło albo kod.")
    log.warning("Garmin login failed: %s", exc)
    return HTTPException(502, f"Nie udało się połączyć z Garmin: {exc}")


def _garmin_connected(res: dict[str, str]) -> dict[str, str]:
    if res.get("status") == "connected":
        db.set_kv("garmin_name", res.get("name", ""))
        sync.run_in_background()
    return res


@app.post("/api/garmin/login", dependencies=[Depends(require_token)])
def garmin_login(body: GarminLoginIn) -> dict[str, str]:
    try:
        return _garmin_connected(garmin.start_web_login(body.email, body.password))
    except Exception as exc:
        raise _garmin_error(exc)


@app.post("/api/garmin/mfa", dependencies=[Depends(require_token)])
def garmin_mfa(body: CodeIn) -> dict[str, str]:
    try:
        return _garmin_connected(garmin.finish_web_login(body.code))
    except RuntimeError as exc:
        raise HTTPException(400, str(exc))
    except Exception as exc:
        raise _garmin_error(exc)


@app.post("/api/garmin/disconnect", dependencies=[Depends(require_token)])
def garmin_disconnect() -> dict[str, str]:
    garmin.disconnect()
    db.delete_kv("garmin_name")
    sync.run_in_background()
    return {"ok": "disconnected"}


class StravaAppIn(BaseModel):
    client_id: str
    client_secret: str


@app.post("/api/strava/app", dependencies=[Depends(require_token)])
def strava_app(body: StravaAppIn) -> dict[str, str]:
    if not body.client_id.strip().isdigit() or len(body.client_secret.strip()) < 20:
        raise HTTPException(400, "Sprawdź Client ID (same cyfry) i Client Secret (długi ciąg znaków).")
    strava.save_credentials(body.client_id, body.client_secret)
    return {"ok": "saved"}


@app.get("/api/strava/authorize", dependencies=[Depends(require_token)])
def strava_authorize(request: Request) -> dict[str, str]:
    if not strava.configured():
        raise HTTPException(400, "Najpierw wpisz Client ID i Client Secret aplikacji Strava.")
    return {"url": strava.authorize_url(_strava_redirect_uri(request))}


@app.get("/strava/callback")
def strava_callback(state: str = "", code: str = "", scope: str = "", error: str = "") -> RedirectResponse:
    """Strava sends the browser back here. Not token-protected (it's a browser redirect); the one-time state guards it."""
    if not strava.check_state(state):
        return RedirectResponse("/#tab=profile&strava=error&msg=" + quote("Link logowania wygasł - spróbuj jeszcze raz."))
    if error or not code:
        return RedirectResponse("/#tab=profile&strava=error&msg=" + quote("Anulowano połączenie ze Stravą."))
    try:
        strava.exchange_code(code, scope)
    except Exception as exc:
        return RedirectResponse("/#tab=profile&strava=error&msg=" + quote(str(exc)[:200]))
    sync.run_in_background()
    return RedirectResponse("/#tab=profile&strava=ok")


@app.post("/api/strava/disconnect", dependencies=[Depends(require_token)])
def strava_disconnect() -> dict[str, str]:
    strava.disconnect()
    sync.run_in_background()
    return {"ok": "disconnected"}


# --- Wahoo (wahoo feature, developer mode) ---------------------------------------------------------

def _wahoo_redirect_uri(request: Request) -> str:
    base = str(request.base_url).rstrip("/")
    if request.url.hostname not in ("localhost", "127.0.0.1"):  # behind Tailscale Funnel the app is reached over https
        base = base.replace("http://", "https://", 1)
    return base + "/wahoo/callback"


def _wahoo_on() -> None:
    if not devmode.flags().get("wahoo"):
        raise HTTPException(404, "not found")


@app.post("/api/wahoo/app", dependencies=[Depends(require_token)])
def wahoo_app(body: StravaAppIn) -> dict[str, str]:
    _wahoo_on()
    if len(body.client_id.strip()) < 10 or len(body.client_secret.strip()) < 10:
        raise HTTPException(400, "Sprawdź Client ID i Client Secret (oba to długie ciągi znaków).")
    wahoo.save_credentials(body.client_id, body.client_secret)
    return {"ok": "saved"}


@app.get("/api/wahoo/authorize", dependencies=[Depends(require_token)])
def wahoo_authorize(request: Request) -> dict[str, str]:
    _wahoo_on()
    if not wahoo.configured():
        raise HTTPException(400, "Najpierw wpisz Client ID i Client Secret aplikacji Wahoo.")
    return {"url": wahoo.authorize_url(_wahoo_redirect_uri(request))}


@app.get("/wahoo/callback")
def wahoo_callback(state: str = "", code: str = "", error: str = "") -> RedirectResponse:
    """Wahoo sends the browser back here; the one-time state guards it."""
    redirect_uri = wahoo.check_state(state)
    if not redirect_uri:
        return RedirectResponse("/#tab=profile&wahoo=error&msg=" + quote("Link logowania wygasł - spróbuj jeszcze raz."))
    if error or not code:
        return RedirectResponse("/#tab=profile&wahoo=error&msg=" + quote("Anulowano połączenie z Wahoo."))
    try:
        wahoo.exchange_code(code, redirect_uri)
    except Exception as exc:
        return RedirectResponse("/#tab=profile&wahoo=error&msg=" + quote(str(exc)[:200]))
    sync.run_in_background()
    return RedirectResponse("/#tab=profile&wahoo=ok")


@app.post("/api/wahoo/disconnect", dependencies=[Depends(require_token)])
def wahoo_disconnect() -> dict[str, str]:
    wahoo.disconnect()
    sync.run_in_background()
    return {"ok": "disconnected"}


@app.post("/api/sync", dependencies=[Depends(require_token)])
def sync_now() -> dict[str, Any]:
    return sync.run()


# --- first launch: a short questionnaire becomes the athlete profile -----------------------------

class OnboardingIn(BaseModel):
    name: str = ""
    ftp: str = ""
    weight: str = ""
    hours: str = ""
    devices: str = ""
    goals: str = ""
    strengths: str = ""
    limiters: str = ""
    races: str = ""
    life: str = ""


@app.post("/api/onboarding", dependencies=[Depends(require_token)])
def onboarding(body: OnboardingIn) -> dict[str, str]:
    f = {k: v.strip()[:1500] for k, v in body.model_dump().items()}
    if not f["goals"]:
        raise HTTPException(400, "Napisz przynajmniej, jaki masz cel.")
    unknown = "NIEZNANE - zapytać"
    profile = f"""# Profil zawodnika (prowadzony przez trenera - aktualizuj przy każdej nowej informacji)

## Sprzęt i dane
- Imię: {f["name"] or "NIEZNANE"}
- Urządzenia i sprzęt: {f["devices"] or unknown}
- FTP: {f["ftp"] or unknown}. Waga: {f["weight"] or unknown}.
- Dostępność tygodniowa: {f["hours"] or unknown}

## Cele
- {f["goals"]}

## Mocne strony i ograniczenia
- Mocne strony: {f["strengths"] or unknown}
- Słabości / ograniczenia: {f["limiters"] or unknown}

## Strategia trenera
- (do ustalenia - zapisz ją tutaj po analizie ankiety i danych)

## Życie / ograniczenia
- {f["life"] or "NIEZNANE"}

## Najważniejsze starty / terminy
- {f["races"] or unknown}

## Notatki trenera
- Profil utworzony z ankiety powitalnej.
"""
    db.set_kv("profile", profile)
    db.add_message(
        "trigger",
        "Nowy zawodnik wypełnił właśnie ankietę powitalną (jest już w profilu). Przywitaj się po imieniu, krótko. "
        "Uzupełnij w profilu sekcję 'Strategia trenera' (update_athlete_profile), zapisz cele (save_goal) i starty "
        "(save_event) z ankiety, jeśli podał daty. Sprawdź dane z Garmin/Strava, jeśli są połączone. Ułóż plan na 7 dni "
        "(save_plan) i zadaj maksymalnie 3 najważniejsze pytania. Jeśli Garmin lub Strava nie są połączone, przypomnij, "
        "że można je połączyć w zakładce Profil.",
        "chat",
    )
    _background("Trener - witaj!", coach.run, "chat")
    return {"ok": "started"}


# --- developer mode (password-protected diagnostics) ---------------------------------------------

@app.get("/api/dev", dependencies=[Depends(require_token)])
def dev_info() -> dict[str, Any]:
    return devmode.info()


@app.post("/api/dev/unlock", dependencies=[Depends(require_token)])
def dev_unlock(body: dict[str, Any]) -> dict[str, Any]:
    try:
        devmode.unlock(str(body.get("password") or ""))
    except PermissionError as exc:
        raise HTTPException(403, str(exc))
    return devmode.info()


@app.post("/api/dev/lock", dependencies=[Depends(require_token)])
def dev_lock() -> dict[str, Any]:
    devmode.lock()
    return {"enabled": False}


@app.post("/api/dev/run/{action}", dependencies=[Depends(require_token)])
def dev_run(action: str) -> dict[str, Any]:
    if not devmode.enabled():
        raise HTTPException(403, "Tryb deweloperski jest wyłączony.")
    if action not in devmode.ACTIONS:
        raise HTTPException(404, "Nieznana akcja.")
    title, fn = devmode.ACTIONS[action]

    def work() -> None:
        try:
            fn()
        except Exception:
            log.exception("dev action %s failed", action)
    threading.Thread(target=work, daemon=True).start()
    log.info("dev action started: %s", action)
    return {"ok": f"Uruchomiono: {title}"}


@app.get("/api/features", dependencies=[Depends(require_token)])
def features() -> dict[str, bool]:
    return devmode.flags()


@app.post("/api/dev/features", dependencies=[Depends(require_token)])
def dev_feature(body: dict[str, Any]) -> dict[str, Any]:
    if not devmode.enabled():
        raise HTTPException(403, "Tryb deweloperski jest wyłączony.")
    try:
        devmode.set_feature(str(body.get("key")), bool(body.get("on")))
    except KeyError:
        raise HTTPException(404, "Nieznana funkcja.")
    return devmode.info()


@app.delete("/api/dev/users/{iid}", dependencies=[Depends(require_token)])
def dev_forget_user(iid: str) -> dict[str, Any]:
    if not devmode.enabled():
        raise HTTPException(403, "Tryb deweloperski jest wyłączony.")
    checkin.forget(iid)
    return devmode.info()


# --- check-ins: other installs report who uses the coach (no app token: they come from other computers) ---

@app.post("/api/checkin")
def checkin_receive(body: dict[str, Any]) -> dict[str, str]:
    if not checkin.is_home():
        raise HTTPException(404, "Not found")
    try:
        checkin.receive(body)
    except (ValueError, TypeError) as exc:
        raise HTTPException(400, str(exc))
    return {"ok": "1"}


@app.get("/api/checkin/settings", dependencies=[Depends(require_token)])
def checkin_settings() -> dict[str, Any]:
    return {"enabled": checkin.enabled(), "home": checkin.is_home(), "active": bool(checkin.REPORT_URL), "sends": checkin.stats()}


@app.post("/api/checkin/settings", dependencies=[Depends(require_token)])
def checkin_set(body: dict[str, Any]) -> dict[str, Any]:
    checkin.set_enabled(bool(body.get("enabled")))
    if checkin.enabled():
        threading.Thread(target=checkin.send, kwargs={"force": True}, daemon=True).start()
    return checkin_settings()


# --- updates (new versions from the shared repository) -------------------------------------------

@app.get("/api/update", dependencies=[Depends(require_token)])
def update_status() -> dict[str, Any]:
    return updates.last_check()


@app.post("/api/update/check", dependencies=[Depends(require_token)])
def update_check() -> dict[str, Any]:
    return updates.check()


@app.post("/api/update/apply", dependencies=[Depends(require_token)])
def update_apply() -> dict[str, Any]:
    try:
        return updates.apply()
    except RuntimeError as exc:
        raise HTTPException(409, str(exc))


# --- login: password + a device session (cookie) that lasts a year -----------------------------

def _client_ip(request: Request) -> str:
    """Behind our own Caddy proxy (Docker) the real address is the last X-Forwarded-For entry; otherwise never trust it."""
    import os
    fwd = request.headers.get("x-forwarded-for", "")
    if os.getenv("COACH_IN_DOCKER") and fwd:
        return fwd.split(",")[-1].strip()
    return request.client.host if request.client else "?"


def _with_session(request: Request, body: dict[str, Any]) -> JSONResponse:
    res = JSONResponse(body)
    token = auth.new_session(request.headers.get("user-agent", ""))
    secure = request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https"
    res.set_cookie(auth.SESSION_COOKIE, token, max_age=auth.SESSION_DAYS * 86400, httponly=True,
                   secure=secure, samesite="lax", path="/")
    return res


@app.get("/api/session")
def session_status(request: Request) -> dict[str, Any]:
    ok = auth.valid_session(request.cookies.get(auth.SESSION_COOKIE)) or _token_ok(
        request.headers.get("authorization", "").removeprefix("Bearer ").strip())
    return {"authenticated": ok, "password_set": auth.password_set()}


class PasswordIn(BaseModel):
    password: str


@app.post("/api/session/login")
def login(body: PasswordIn, request: Request) -> JSONResponse:
    ip = _client_ip(request)
    if auth.blocked(ip):
        raise HTTPException(429, "Za dużo błędnych prób. Spróbuj za 10 minut.")
    if not auth.password_set():
        raise HTTPException(400, "Hasło nie jest jeszcze ustawione. Otwórz link z tokenem (z polecenia setup) i ustaw hasło.")
    if not auth.check_password(body.password):
        auth.record_fail(ip)
        raise HTTPException(401, "Nieprawidłowe hasło.")
    auth.clear_fails(ip)
    return _with_session(request, {"ok": True})


class TokenIn(BaseModel):
    token: str


@app.post("/api/session/token")
def token_login(body: TokenIn, request: Request) -> JSONResponse:
    """The spare key: log this device in with the app token (setup link / recovery)."""
    ip = _client_ip(request)
    if auth.blocked(ip):
        raise HTTPException(429, "Za dużo błędnych prób. Spróbuj za 10 minut.")
    if not _token_ok(body.token.strip()):
        auth.record_fail(ip)
        raise HTTPException(401, "Nieprawidłowy token.")
    auth.clear_fails(ip)
    return _with_session(request, {"ok": True, "password_set": auth.password_set()})


@app.post("/api/session/password", dependencies=[Depends(require_token)])
def change_password(body: PasswordIn) -> dict[str, str]:
    try:
        auth.set_password(body.password)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    return {"ok": "saved"}


@app.post("/api/session/logout")
def logout(request: Request) -> JSONResponse:
    auth.end_session(request.cookies.get(auth.SESSION_COOKIE))
    res = JSONResponse({"ok": True})
    res.delete_cookie(auth.SESSION_COOKIE, path="/")
    return res


@app.post("/api/session/logout-all", dependencies=[Depends(require_token)])
def logout_all() -> JSONResponse:
    auth.end_all_sessions()
    res = JSONResponse({"ok": True})
    res.delete_cookie(auth.SESSION_COOKIE, path="/")
    return res


@app.get("/api/session/devices", dependencies=[Depends(require_token)])
def devices() -> dict[str, int]:
    return {"count": auth.device_count()}


# --- finished rides: power chart + "all done for today" -------------------------------------------

def _ride_done_today(today: str) -> dict[str, Any] | None:
    return _ride_on(today)


def _ride_on(day: str) -> dict[str, Any] | None:
    """The bike ride of a day from the synced activities (Garmin first, Strava only without Garmin)."""
    snap = sync.latest() or {}
    acts = snap.get("garmin_activities") or snap.get("strava_activities") or snap.get("wahoo_activities") or []
    for a in acts:
        start = str(a.get("start") or "")
        kind = str(a.get("type") or "").lower()
        if start.startswith(day) and any(k in kind for k in ("cycl", "ride", "bik")):
            return a
    return None


_history_cache: dict[str, Any] = {"t": 0.0, "rides": []}


def _coach_summaries() -> dict[str, str]:
    """Activity id -> the coach's analysis from the chat (the reply that follows each "new activity" trigger)."""
    out, pending = {}, None
    for m in db._query("SELECT role, content FROM messages WHERE kind = 'activity' ORDER BY id"):
        if m["role"] == "trigger":
            hit = re.search(r'"(?:activityId|id)": (\d+)', m["content"])
            pending = hit.group(1) if hit else None
        elif m["role"] == "coach" and pending:
            out[pending], pending = m["content"], None
    return out


@app.get("/api/history", dependencies=[Depends(require_token)])
def ride_history() -> list[dict[str, Any]]:
    """Recent bike rides (Garmin first, Strava without Garmin) with the coach's summary of each one."""
    if not devmode.flags().get("plan_history"):
        raise HTTPException(404, "not found")
    if time.time() - _history_cache["t"] > 600:
        try:
            rides_ = (sync._garmin_activities(30) if garmin.connected() else sync._strava_activities(30) if strava.connected()
                      else wahoo.latest_activities(15) if wahoo.connected() else [])
            _history_cache.update(t=time.time(), rides=rides_)
        except Exception:
            log.exception("ride history fetch failed")
            snap = sync.latest() or {}
            _history_cache["rides"] = snap.get("garmin_activities") or snap.get("strava_activities") or []
    bike = [a for a in _history_cache["rides"] if any(k in str(a.get("type") or "").lower() for k in ("cycl", "ride", "bik"))]
    summaries = _coach_summaries()
    return [{**a, "summary": summaries.get(str(a.get("id")))} for a in sorted(bike, key=lambda a: str(a.get("start")), reverse=True)]


_vo2_cache: dict[str, Any] = {"t": 0.0, "rows": []}


@app.get("/api/vo2max", dependencies=[Depends(require_token)])
def vo2max_trend() -> dict[str, Any]:
    """VO2max over the last ~3 months (Garmin); the app picks 2 weeks / a month / 3 months from it."""
    if not devmode.flags().get("vo2max_detail"):
        raise HTTPException(404, "not found")
    if not garmin.connected():
        return {"rows": [], "error": "Połącz Garmin, żeby zobaczyć historię VO2max."}
    if time.time() - _vo2_cache["t"] > 3600:
        end = date.today()
        try:
            # one point from before the window too, so the line starts at the left edge
            _vo2_cache.update(t=time.time(), rows=garmin.vo2max_history((end - timedelta(days=150)).isoformat(), end.isoformat()))
        except Exception as exc:
            log.exception("VO2max history failed")
            return {"rows": _vo2_cache["rows"], "error": f"Garmin nie odpowiedział: {exc}"}
    return {"rows": _vo2_cache["rows"]}


@app.get("/api/ride/{source}/{activity_id}", dependencies=[Depends(require_token)])
def ride_profile(source: str, activity_id: str) -> dict[str, Any]:
    if source not in ("garmin", "strava") or not activity_id.isdigit():
        raise HTTPException(404, "not found")
    try:
        return rides.profile(source, activity_id)
    except Exception as exc:
        raise HTTPException(502, f"Nie udało się pobrać danych jazdy: {exc}")
