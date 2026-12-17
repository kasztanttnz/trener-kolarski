# Runs the coach and starts it again whenever it stops (e.g. after an automatic update).
# Also keeps Windows from going to sleep while it runs (the screen may still turn off).
$ErrorActionPreference = "Continue"
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $root
New-Item -ItemType Directory -Force -Path "$root\data\logs" | Out-Null
$log = "$root\data\logs\coach.log"

Add-Type -Namespace Win32 -Name Power -MemberDefinition @"
[System.Runtime.InteropServices.DllImport("kernel32.dll")]
public static extern uint SetThreadExecutionState(uint esFlags);
"@
[Win32.Power]::SetThreadExecutionState([uint32]"0x80000001") | Out-Null  # ES_CONTINUOUS | ES_SYSTEM_REQUIRED

$uv = (Get-Command uv -ErrorAction SilentlyContinue).Source
if (-not $uv) { $uv = "$env:USERPROFILE\.local\bin\uv.exe" }
$env:COACH_SUPERVISED = "1"
$env:PYTHONIOENCODING = "utf-8"

while ($true) {
    & $uv run coach serve *>> $log
    Start-Sleep -Seconds 5
}
