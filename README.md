# Cycling Coach

Personal AI cycling coach. Reads Garmin (sleep, HRV, readiness, Body Battery, training load, rides),
writes a morning readiness report + today's workout, analyzes every ride (incl. surge/repeatability
analysis), keeps a rolling 7-day plan, pushes structured workouts to Garmin devices, and chats
with you in Polish through a phone web app (PWA) with push notifications.

## First run (local)

```bash
uv run coach setup          # creates .env (with your app token) + push keys
# the coach runs on your Claude plan through Claude Code (COACH_ENGINE=claude-code, default):
#   install Claude Code and log in once with `claude` -> /login. No API key needed.
#   To use the paid API instead: COACH_ENGINE=api and ANTHROPIC_API_KEY=... in .env
uv run coach serve          # then connect Garmin and Strava in the app: Profil tab
uv run coach chat           # optional: talk to the coach in the terminal
uv run coach serve          # web app + scheduler on http://localhost:8787
```

Garmin can also be connected from the terminal: `uv run coach garmin-login`, then `uv run coach garmin-test`.

Open http://localhost:8787 on the computer and log in with `COACH_APP_TOKEN` from `.env`.

## On the phone

Push notifications and "Add to Home Screen" need **HTTPS**. For local testing use a tunnel:

```bash
brew install cloudflared
cloudflared tunnel --url http://localhost:8787   # prints https://<random>.trycloudflare.com
```

Open that URL on the phone → iPhone: Share → *Add to Home Screen* (Android: menu → *Install app*) →
open the app from the icon → log in → Profil → *Włącz powiadomienia*.
The quick-tunnel URL changes on every restart, so for daily use move to a server (below).

## The app

- **Dzisiaj** (opens first): readiness score + verdict, last night's key numbers, today's workout, tips,
  next races, goal progress.
- **Czat**: talk to the coach; quick buttons for the morning report and analyzing the latest ride.
- **Notatki**: your thoughts on training, the season, races and goals; the coach answers under each note,
  records races (priority A/B/C) and goals (target + deadline) and re-plans toward them.
- **Plan**: next 14 days. **Profil**: notifications and what the coach knows about you.

Tip: open `https://<your-host>/#token=<COACH_APP_TOKEN>` once on the phone to log in without typing the token.

## What runs automatically

- **Morning report**: from `COACH_MORNING_TIME`, checks every 15 min whether last night's sleep has synced
  from the watch; sends as soon as it has (or at `COACH_MORNING_DEADLINE` regardless). Window ends 13:00.
- **Ride analysis**: polls Garmin every `COACH_ACTIVITY_POLL_MINUTES`; each new bike ride gets an analysis.
  Rides already on Garmin when you first start the app are skipped.

## Moving to a server later

Any Linux VPS with Docker: copy the project folder (including `.env` and `data/`), then
`docker compose up -d --build`, and put an HTTPS reverse proxy in front (e.g. Caddy:
`coach.yourdomain.com { reverse_proxy 127.0.0.1:8787 }`). Re-add the app on the phone from the new URL.

## Notes

- Garmin access uses the unofficial `garminconnect` library (Garmin has no public API for individuals).
  Tokens live in `data/garmin_tokens`; if Garmin breaks login, update the library: `uv lock --upgrade-package garminconnect`.
- Model: `claude-opus-5-5` (override with `COACH_MODEL`), server-side refusal fallback enabled.
- Coaching knowledge comes from the `cycling-training` skill in `.agents/skills/cycling-training`.
- Data (chat, profile, plans) is in `data/coach.sqlite3`.
