# Starts the coach automatically when you sign in to Windows, hidden in the background.
# Remove with:  powershell -ExecutionPolicy Bypass -File scripts\windows\install-service.ps1 remove
param([string]$action = "install")
$name = "Trener kolarski"
if ($action -eq "remove") {
    Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
    Write-Host "Usługa usunięta."
    exit 0
}
$script = Join-Path $PSScriptRoot "run-coach.ps1"
$act = New-ScheduledTaskAction -Execute "powershell.exe" `
    -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
Register-ScheduledTask -TaskName $name -Action $act -Trigger $trigger -Settings $settings | Out-Null
Start-ScheduledTask -TaskName $name
Write-Host "Usługa działa: trener startuje sam po zalogowaniu do Windows. Log: data\logs\coach.log"
