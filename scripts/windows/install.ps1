# One-step installer for Windows 10/11: installs what's missing, prepares the app, starts it in the background,
# turns on the Tailscale address for the iPhone, and opens the app. Safe to run again (skips what's done).
$ErrorActionPreference = "Continue"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

# Filled in once the shared repository exists; then a zip copy becomes an auto-updating git copy in %USERPROFILE%\trener.
$RepoUrl = "https://github.com/kasztanttnz/trener-kolarski.git"

$App = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)

function Bold($t) { Write-Host ""; Write-Host $t -ForegroundColor White }
function Ok($t) { Write-Host "  ✓ $t" -ForegroundColor Green }
function Info($t) { Write-Host "  $t" }
function Fail($t) { Write-Host ""; Write-Host "✗ $t" -ForegroundColor Red; Read-Host "`nNaciśnij Enter, żeby zamknąć"; exit 1 }
function WaitEnter($t) { Read-Host "  → $t Potem naciśnij Enter" | Out-Null }
function RefreshPath {
    $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User") + ";$env:USERPROFILE\.local\bin"
}
function Has($cmd) { [bool](Get-Command $cmd -ErrorAction SilentlyContinue) }
function WingetInstall($id) {
    if (-not (Has "winget")) { return $false }
    winget install --id $id -e --silent --accept-source-agreements --accept-package-agreements | Out-Null
    RefreshPath
    return $true
}

RefreshPath
Bold "Trener kolarski – instalacja"
Info "Zajmie to kilka minut. Nie zamykaj tego okna."

# 1. Tailscale
Bold "1/7 Tailscale"
$TS = "C:\Program Files\Tailscale\tailscale.exe"
if (-not (Test-Path $TS)) {
    Info "Instaluję Tailscale…"
    if (-not (WingetInstall "Tailscale.Tailscale") -or -not (Test-Path $TS)) {
        Start-Process "https://tailscale.com/download/windows"
        while (-not (Test-Path $TS)) { WaitEnter "Zainstaluj Tailscale ze strony, która się otworzyła." }
    }
}
function TsRunning { (& $TS status --json 2>$null | Out-String) -match '"BackendState":\s*"Running"' }
while (-not (TsRunning)) {
    Start-Process "C:\Program Files\Tailscale\tailscale-ipn.exe" -ErrorAction SilentlyContinue
    WaitEnter "Zaloguj się w Tailscale (ikona przy zegarze, może być pod strzałką ^ → Log in)."
}
Ok "Tailscale działa"

# 2. git
Bold "2/7 git"
if (-not (Has "git")) {
    Info "Instaluję git…"
    WingetInstall "Git.Git" | Out-Null
    if (-not (Has "git")) { Start-Process "https://git-scm.com/download/win"; WaitEnter "Zainstaluj Git ze strony, która się otworzyła."; RefreshPath }
}
if (-not (Has "git")) { Fail "Nie znaleziono git." }
Ok "git jest gotowy"

# 3. uv
Bold "3/7 uv"
if (-not (Has "uv")) {
    powershell -NoProfile -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex" | Out-Null
    RefreshPath
}
if (-not (Has "uv")) { Fail "Nie udało się zainstalować uv." }
Ok "uv jest gotowy"

# 4. Claude Code
Bold "4/7 Claude Code"
if (-not (Has "claude")) {
    powershell -NoProfile -ExecutionPolicy ByPass -c "irm https://claude.ai/install.ps1 | iex" | Out-Null
    RefreshPath
}
if (-not (Has "claude")) { Fail "Nie udało się zainstalować Claude Code." }
Ok "Claude Code jest gotowy (konto podłączysz w aplikacji)"

# 5. The app
Bold "5/7 Aplikacja"
$Src = $App  # where the installer was started from (e.g. the unzipped package, which may contain klucz-api.txt)
$ApiReady = $false
if ($RepoUrl -and -not (Test-Path "$App\.git")) {
    $target = "$env:USERPROFILE\trener"
    if (-not (Test-Path "$target\.git")) {
        git clone --quiet $RepoUrl $target
        if ($LASTEXITCODE -ne 0) { Fail "Nie udało się pobrać aplikacji z $RepoUrl." }
    }
    $App = $target
} elseif (-not (Test-Path "$App\.git") -and $App -ne "$env:USERPROFILE\trener") {
    # From a zip (e.g. in Downloads): keep the app in a fixed place, %USERPROFILE%\trener.
    if (-not (Test-Path "$env:USERPROFILE\trener")) { Copy-Item -Recurse $App "$env:USERPROFILE\trener" }
    $App = "$env:USERPROFILE\trener"
}
Set-Location $App
uv run --quiet coach setup | Out-Null
if ($LASTEXITCODE -ne 0) { Fail "Przygotowanie aplikacji się nie udało." }
powershell -NoProfile -ExecutionPolicy Bypass -File "$App\scripts\windows\install-service.ps1" | Out-Null
Ok "Aplikacja działa w tle (folder: $App)"
# A private package from the organiser may contain an API key: connect it, then remove the file.
if (Test-Path "$Src\klucz-api.txt") {
    uv run --quiet coach set-api-key "$Src\klucz-api.txt" *> $null
    if ($LASTEXITCODE -eq 0) { Ok "Trener podłączony (dostęp od osoby, która udostępniła Ci aplikację)"; $ApiReady = $true }
    else { Info "Klucz API z paczki nie działa – zaloguj się swoim kontem w Profil → Konto Claude." }
    Remove-Item -Force "$Src\klucz-api.txt", "$App\klucz-api.txt" -ErrorAction SilentlyContinue
}

# 6. Public HTTPS address for the iPhone
Bold "6/7 Adres dla iPhone'a"
$out = New-TemporaryFile
$p = Start-Process -FilePath $TS -ArgumentList "funnel", "--bg", "8787" -RedirectStandardOutput $out -RedirectStandardError "$out.err" -NoNewWindow -PassThru
$opened = $false
for ($i = 0; $i -lt 600 -and -not $p.HasExited; $i++) {
    $text = (Get-Content $out, "$out.err" -Raw -ErrorAction SilentlyContinue) -join ""
    if (-not $opened -and $text -match "(https://login\.tailscale\.com\S+)") {
        Info "Tailscale prosi o włączenie Funnel. Otwieram stronę – kliknij tam „Enable”."
        Start-Process $Matches[1]; $opened = $true
    }
    Start-Sleep -Seconds 1
}
$dns = ((& $TS status --json | Out-String) | ConvertFrom-Json).Self.DNSName.TrimEnd(".")
if (-not $dns) { Fail "Nie udało się odczytać adresu z Tailscale. Uruchom instalator ponownie." }
$url = "https://$dns"
$envFile = Join-Path $App ".env"
$lines = Get-Content $envFile
if ($lines -match "^COACH_VAPID_SUBJECT=") { $lines = $lines -replace "^COACH_VAPID_SUBJECT=.*", "COACH_VAPID_SUBJECT=$url" }
else { $lines += "COACH_VAPID_SUBJECT=$url" }
[IO.File]::WriteAllLines($envFile, $lines)
powershell -NoProfile -ExecutionPolicy Bypass -File "$App\scripts\windows\restart.ps1" | Out-Null
Ok "Adres aplikacji: $url"

# 7. Open the app
Bold "7/7 Otwieram aplikację"
$token = ((Get-Content $envFile) -match "^COACH_APP_TOKEN=") -replace "^COACH_APP_TOKEN=", ""
for ($i = 0; $i -lt 90; $i++) {
    try { Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:8787/" -TimeoutSec 2 | Out-Null; break } catch { Start-Sleep -Seconds 1 }
}
Start-Process "http://localhost:8787/#token=$token"
Ok "Gotowe"

Bold "Co dalej (w aplikacji, która właśnie się otworzyła):"
Info "1. Profil → Hasło i urządzenia: ustaw hasło."
if ($ApiReady) { Info "2. Konto Claude jest już podłączone – nic nie musisz robić." }
else { Info "2. Profil → Konto Claude: wklej klucz API, jeśli go dostałeś, albo otwórz PowerShell, wpisz claude setup-token i wklej token." }
Info "3. Profil: połącz Garmin i/lub Stravę."
Info "4. Na iPhonie otwórz w Safari: $url"
Info "   → zaloguj się hasłem → Udostępnij → Do ekranu początkowego."
Read-Host "`nMożesz zamknąć to okno (Enter)" | Out-Null
