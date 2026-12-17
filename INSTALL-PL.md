# Trener kolarski – instalacja

Osobisty trener kolarski. Czyta dane z Garmin Connect i Stravy, co rano ocenia gotowość i proponuje trening,
analizuje każdą jazdę i rozmawia z Tobą w aplikacji na telefonie.

Twoje dane, czat i plan są zapisane tylko w Twojej instalacji, w folderze `data`. Nikt inny (także osoba,
która Ci to udostępniła) nie ma do nich dostępu. Trener działa na Twoim własnym planie Claude.

## Czego potrzebujesz

- Plan **Claude Pro albo Max**.
- Konto Garmin Connect i/lub Strava.
- Komputer (Mac/Linux) **albo** serwer w chmurze – wtedy trener działa także przy wyłączonym komputerze.

---

## Wariant A: serwer w chmurze (zalecany – działa 24/7)

Potrzebujesz serwera VPS z Dockerem (np. Hetzner, OVH, DigitalOcean, ok. 5 €/mies.) i domeny lub subdomeny
(np. `trener.twojadomena.pl`) wskazującej rekordem A na adres IP serwera.

1. **Token Claude** – na swoim komputerze (z zainstalowanym Claude Code):
   ```
   claude setup-token
   ```
   Zaloguj się kontem z planem Pro/Max i skopiuj wyświetlony token. To Twój prywatny token – nie udostępniaj go.
2. **Na serwerze**:
   ```
   git clone <adres-repozytorium> trener && cd trener
   curl -LsSf https://astral.sh/uv/install.sh | sh
   uv run coach setup
   ```
3. Uzupełnij `.env` (np. `nano .env`):
   ```
   COACH_DOMAIN=trener.twojadomena.pl
   CLAUDE_CODE_OAUTH_TOKEN=<token z kroku 1>
   ```
4. Uruchom:
   ```
   docker compose up -d --build
   ```
   Caddy sam pobierze certyfikat HTTPS. Aplikacja będzie pod `https://trener.twojadomena.pl`.
5. Token do logowania w aplikacji: `grep COACH_APP_TOKEN .env`.

**Aktualizacje na serwerze:** `scripts/update.sh` (robi kopię bazy, pobiera nową wersję, przebudowuje).
Automatycznie co noc – dodaj do crona (`crontab -e`):
```
30 3 * * * cd ~/trener && scripts/update.sh >> data/update.log 2>&1
```

**Przeniesienie z komputera na serwer:** skopiuj folder `data` i plik `.env` na serwer (np. `scp -r data .env serwer:~/trener/`),
potem dopisz w `.env` `COACH_DOMAIN` i `CLAUDE_CODE_OAUTH_TOKEN`. Czat, plan i połączenia zostają.

---

## Wariant B: na własnym komputerze

1. Zainstaluj **uv** i **Claude Code**:
   ```
   curl -LsSf https://astral.sh/uv/install.sh | sh
   curl -fsSL https://claude.ai/install.sh | bash
   ```
   Swoje konto Claude podłączysz potem w aplikacji (Profil → Konto Claude).
2. Pobierz aplikację i przygotuj ją:
   ```
   git clone <adres-repozytorium> ~/trener && cd ~/trener
   uv run coach setup
   uv run coach serve
   ```
3. Otwórz link wypisany przez `setup` (http://localhost:8787/#token=…).

Trener działa tylko, gdy komputer jest włączony i `uv run coach serve` jest uruchomione.

**Windows 10/11:** te same kroki w PowerShell. uv: `powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"`,
git: `winget install --id Git.Git -e`, Claude Code: `irm https://claude.ai/install.ps1 | iex`. Usługa w tle:
`powershell -ExecutionPolicy Bypass -File scripts\windows\install-service.ps1`. Konto Claude podłączasz tokenem z
`claude setup-token` (Profil → Konto Claude). Pełna instrukcja krok po kroku jest w PDF.

**Aktualizacje:** same – aplikacja co 20 minut sprawdza, czy jest nowa wersja, i instaluje ją, gdy trener nic akurat
nie pisze (`COACH_AUTO_UPDATE=true` w `.env`). Otwarta aplikacja na telefonie odświeża się sama. Można też ręcznie:
Profil → Wersja aplikacji, albo w terminalu `uv run coach update`. Twoje dane nie są zmieniane, a przed każdą aktualizacją
aplikacja robi kopię bazy w `data/backups`.

**Statystyki dla autora:** raz dziennie aplikacja wysyła autorowi imię z profilu, ostatni dzień korzystania, liczbę
odpowiedzi trenera w tygodniu, sposób połączenia z Claude i wersję (bez lokalizacji, e-maila i danych treningowych).
Wyłączysz to w Profil → Statystyki dla autora.

---

## Pierwsze uruchomienie

1. Otwórz link z tokenem (z `uv run coach setup`) i w Profilu **ustaw hasło**. Od tej pory logujesz się hasłem,
   a każde urządzenie pamięta logowanie przez rok. Token zostaje jako zapasowy klucz
   (hasło można też zresetować w terminalu: `uv run coach set-password`).
2. Wypełnij krótką ankietę – trener się przywita i ułoży pierwszy tydzień.
3. Profil → **Konto Claude** – wybierz w okienku:
   - **Zaloguj się kontem Claude** (plan Pro lub Max): otwórz link, zaloguj się **swoim** kontem i wklej kod
     (Windows: token z `claude setup-token`),
   - **Użyj klucza API** (płatność za użycie): klucz z console.anthropic.com albo od osoby, która udostępniła Ci aplikację.
   Bez tego trener nie odpowiada.
4. Profil → połącz **Garmin** (e-mail, hasło, kod) i **Stravę** (instrukcja na ekranie; w polu
   „Authorization Callback Domain” wpisz adres swojej aplikacji, np. `trener.twojadomena.pl`).
5. Opcjonalnie: Profil → **TrainingPeaks** – trener zobaczy kalendarz i bibliotekę treningów (instrukcja na ekranie).

## iPhone: aplikacja z ikoną i powiadomieniami (bez App Store)

1. Otwórz adres aplikacji (HTTPS) w **Safari** i zaloguj się tokenem.
2. **Udostępnij → Do ekranu początkowego**.
3. Otwórz aplikację **z ikony** (nie z Safari), wejdź w Profil → **Włącz powiadomienia** i wybierz, o czym chcesz
   dostawać powiadomienia: raport poranny, nowa propozycja treningu, podsumowanie treningu, podsumowanie snu, odpowiedzi trenera.

Powiadomienia na iPhonie wymagają iOS 16.4+ i działają tylko w aplikacji dodanej do ekranu głównego.

## Prywatność

- Folder `data` (baza, logowanie Garmin, zdjęcia) i plik `.env` (tokeny) są tylko Twoje – nie wysyłaj ich nikomu.
- Kopia zapasowa: skopiuj folder `data` i plik `.env`.
