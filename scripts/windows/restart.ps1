# Restart the coach running in the background.
$name = "Trener kolarski"
Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name='python.exe' OR Name='uv.exe'" |
    Where-Object { $_.CommandLine -match "coach" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 2
Start-ScheduledTask -TaskName $name
Write-Host "Trener uruchomiony ponownie."
