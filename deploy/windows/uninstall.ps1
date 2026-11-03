# Removes the scheduled tasks and firewall rule. Does NOT delete data, backups or .env.
foreach ($t in "FleetDelivery-App", "FleetDelivery-Caddy", "FleetDelivery-Backup") { Stop-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName $t -Confirm:$false -ErrorAction SilentlyContinue }
Remove-NetFirewallRule -DisplayName "Fleet Delivery HTTPS" -ErrorAction SilentlyContinue
Write-Host "Removed. Data in .\data and .\backups was left in place."
