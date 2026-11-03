<#
 Installs Fleet Delivery on Windows 10/11 as always-on background tasks (start at boot, restart on failure).
 Run from an ELEVATED PowerShell in the project folder:
     powershell -ExecutionPolicy Bypass -File deploy\windows\install.ps1 -HostName 192.168.1.50
 -HostName  the stable LAN IP address or local name phones will use (see README section 6).
 -CaddyPath optional full path to caddy.exe (default: looks in PATH). Without Caddy only HTTP on localhost works.
 NOTE: written for Windows 10/11 but NOT yet executed on a real Windows PC by the author; review before running.
#>
param([Parameter(Mandatory = $true)][string]$HostName, [string]$CaddyPath = "", [string]$BackupTime = "02:00")
$ErrorActionPreference = "Stop"
if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw "Run this script as Administrator." }
$root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Set-Location $root
$node = (Get-Command node -ErrorAction Stop).Source
Write-Host "Project: $root`nNode: $node"
$nv = [version]((& $node -v).TrimStart('v'))
if ($nv -lt [version]"22.13.0") { throw "Node.js 22.13 or newer is required (found v$nv). The app uses Node's built-in SQLite. Install the Node.js 22 LTS from https://nodejs.org, open a NEW PowerShell window and run this script again." }
if ($nv.Major -ne 22) { Write-Warning "Only Node.js 22 was tested by the author; you are using v$nv." }
if ($root -match '\s') { throw "The project path contains a space ($root). Move the folder to a path without spaces, e.g. C:\FleetDelivery, and run this script again." }

Write-Host "Installing dependencies..."; & npm ci --omit=dev; if ($LASTEXITCODE -ne 0) { throw "npm ci failed. Scroll up: the lines just above show the real npm error. Common causes: Node older than 22.13, a locked or half-deleted node_modules folder (delete it and retry), or no internet access to registry.npmjs.org (see README section 14)." }
New-Item -ItemType Directory -Force -Path "$root\logs", "$root\data", "$root\backups", "$root\caddy-data" | Out-Null

if (-not (Test-Path "$root\.env")) {
  $secret = & $node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
  (Get-Content "$root\.env.example") -replace 'CHANGE_ME_TO_A_LONG_RANDOM_STRING', $secret -replace 'https://CHANGE_ME', "https://$HostName" |
    Set-Content "$root\.env" -Encoding ascii
  Write-Host "Created .env with a freshly generated SNAPSHOT_SECRET. Keep this file private and back it up with the database."
} else { Write-Host ".env already exists - left unchanged. Make sure PUBLIC_BASE_URL is https://$HostName" }

# Restrict .env to Administrators and SYSTEM
icacls "$root\.env" /inheritance:r /grant:r "Administrators:F" "SYSTEM:F" | Out-Null

function Register-FleetTask($name, $exe, $arguments, $trigger) {
  Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
  $action = New-ScheduledTaskAction -Execute $exe -Argument $arguments -WorkingDirectory $root
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
  Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -User "SYSTEM" -RunLevel Highest | Out-Null
}
Register-FleetTask "FleetDelivery-App" "cmd.exe" "/c `"`"$node`" --disable-warning=ExperimentalWarning src\server.js >> logs\app.log 2>&1`"" (New-ScheduledTaskTrigger -AtStartup)
Register-FleetTask "FleetDelivery-Backup" "cmd.exe" "/c `"`"$node`" --disable-warning=ExperimentalWarning scripts\backup.js >> logs\backup.log 2>&1`"" (New-ScheduledTaskTrigger -Daily -At $BackupTime)

if (-not $CaddyPath) { $c = Get-Command caddy -ErrorAction SilentlyContinue; if ($c) { $CaddyPath = $c.Source } }
if ($CaddyPath -and (Test-Path $CaddyPath)) {
  $logdir = ("$root\logs") -replace '\\', '/'
  (Get-Content "$root\deploy\Caddyfile.template" -Raw) -replace '__HOST__', $HostName -replace '__LOGDIR__', $logdir | Set-Content "$root\Caddyfile" -Encoding ascii
  # Keep Caddy's certificate authority inside the project folder so the root certificate location is predictable.
  Register-FleetTask "FleetDelivery-Caddy" "cmd.exe" "/c `"set XDG_DATA_HOME=$root\caddy-data&& set XDG_CONFIG_HOME=$root\caddy-data&& `"$CaddyPath`" run --config `"$root\Caddyfile`" --adapter caddyfile >> logs\caddy-run.log 2>&1`"" (New-ScheduledTaskTrigger -AtStartup)
  # Allow HTTPS (443) from the local network only. The app port (3000) and nothing else is opened.
  Remove-NetFirewallRule -DisplayName "Fleet Delivery HTTPS" -ErrorAction SilentlyContinue
  New-NetFirewallRule -DisplayName "Fleet Delivery HTTPS" -Direction Inbound -Protocol TCP -LocalPort 443 -Action Allow -Profile Private,Domain -RemoteAddress LocalSubnet | Out-Null
  Start-ScheduledTask -TaskName "FleetDelivery-Caddy"
} else { Write-Warning "caddy.exe not found: HTTPS front end NOT installed. Phones cannot use the camera without HTTPS. See README section 7." }

Start-ScheduledTask -TaskName "FleetDelivery-App"
Start-Sleep 4
try { Write-Host ("Health check: " + (Invoke-WebRequest -UseBasicParsing http://127.0.0.1:3000/health).Content) } catch { Write-Warning "Health check failed. See logs\app.log" }
Write-Host "`nNext: create the first administrator:  npm run create-admin"
Write-Host "Then follow README sections 6-8 (fixed IP, trust the certificate on phones)."
