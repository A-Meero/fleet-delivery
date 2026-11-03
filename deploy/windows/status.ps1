# Quick health overview: tasks, health endpoint, recent log lines, newest backup.
Get-ScheduledTask -TaskName "FleetDelivery-*" | Select-Object TaskName, State | Format-Table -AutoSize
try { "Health: " + (Invoke-WebRequest -UseBasicParsing http://127.0.0.1:3000/health).Content } catch { "Health check FAILED" }
$root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
"`n--- last 15 lines of logs\app.log ---"; if (Test-Path "$root\logs\app.log") { Get-Content "$root\logs\app.log" -Tail 15 }
"`n--- newest backup ---"; Get-ChildItem "$root\backups\fleet-*.db" -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1 Name, LastWriteTime
