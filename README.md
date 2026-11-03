# Fleet Delivery – QR delivery verification

A small, separate web application for confirming truck deliveries by scanning a QR code on the truck.
Site users scan with their phone browser (no app to install), see the truck, material and **full-load quantity**, and confirm.
It works **offline** (queues confirmations on the phone and syncs later) and runs on **one Windows PC** on your network.

> **Status:** developed and tested on Linux. The Windows installer scripts and the HTTPS/phone-certificate steps
> have **not been run on a real Windows PC or real phones** by the author. Section 15 lists exactly what was and was not verified.

## 1. Scope
Included: trucks, material types/units, locations, site users, QR codes, online + offline confirmation, sync, duplicate warning,
multi-stop trips with entry/exit scans and time limits, drivers and shifts, admin corrections/deletion with audit trail, dashboard, totals, CSV export. Excluded (not requested): GPS/tracking, routing,
dispatch, billing/inventory, integrations, native apps, public sign-up.

## 2. Architecture
| Part | Choice | Why |
|---|---|---|
| App + API | One Node.js process (Express) | simplest to run and maintain |
| Database | SQLite (WAL mode) via Node's **built-in** `node:sqlite`, one file `data/fleet.db` | no database server, **no database port exists**, no native library to compile; fine for a few phones |
| Front end | Plain JavaScript PWA (no build step) | service worker + IndexedDB for offline |
| QR scan | Phone camera via browser; `BarcodeDetector` when available, bundled `jsQR` otherwise | works without installing an app |
| HTTPS | Caddy reverse proxy with its local CA | camera + service workers need HTTPS |
| Auto-start | Windows Task Scheduler (at boot, restart on failure) | nothing extra to install |
Passwords: scrypt hashes. Sessions: random IDs in HttpOnly, SameSite=Strict, Secure cookies + CSRF token. Quantities are stored as integer thousandths (no floating point).

## 3. Prerequisites (Windows 10/11 PC)
1. **Node.js 22 LTS, version 22.13 or newer** (https://nodejs.org). Check with `node -v`. The app uses Node's built-in SQLite, so **nothing is compiled and Visual Studio is not needed**. Only Node 22 was tested; newer versions should work but are untested. Do not run on Node 20 or older. If you use nvm, do not switch versions after installing the always-on tasks (the task keeps using whatever `node` it found at install time).
2. **Caddy** for Windows (https://caddyserver.com/download) – download `caddy.exe`, put it e.g. in `C:\Caddy\`.
3. This project folder in a path **without spaces**, e.g. `C:\FleetDelivery` (the installer rejects paths with spaces to keep scheduled-task quoting simple).
4. The PC must stay on, awake (Power options: *Sleep = Never*) and connected to the site network.

## 4. Install (about 10 minutes)
Open **PowerShell as Administrator** in the project folder:
```powershell
powershell -ExecutionPolicy Bypass -File deploy\windows\install.ps1 -HostName 192.168.1.50 -CaddyPath C:\Caddy\caddy.exe
npm run create-admin
```
`-HostName` is the fixed address phones will use (section 6). The script: installs dependencies (`npm ci --omit=dev`), creates `.env` with a freshly
generated secret (locked to Administrators), registers three tasks (`FleetDelivery-App`, `FleetDelivery-Caddy`, `FleetDelivery-Backup`),
opens **only TCP 443** in Windows Firewall for the local subnet, starts everything and prints a health check.
`npm run create-admin` asks for name, username and password (hidden, min. 10 chars). **There are no default credentials.**

Manual alternative (development): `copy .env.example .env`, edit it, `npm ci`, `npm run create-admin`, `npm start`
(use `COOKIE_SECURE=false` and open `http://localhost:3000`).

## 5. Configuration (`.env`)
See `.env.example` (placeholders only). Key items: `SNAPSHOT_SECRET` (required, ≥32 random chars, **back it up with the database**),
`PUBLIC_BASE_URL` (what phones open; it is printed inside QR codes), `TIMEZONE` (default `Asia/Kuwait`), `DB_FILE`, `BACKUP_DIR`.
Changing `PUBLIC_BASE_URL` later means reprinting QR labels.

## 6. Local address that phones use
1. On the PC run `ipconfig` and note the **IPv4 Address** of the active adapter (e.g. `192.168.1.50`).
2. Make it permanent: in the router, create a **DHCP reservation** for the PC's MAC address (preferred), or set a static IP in Windows.
3. Optional friendly name (e.g. `fleet.lan`) only if your router supports local DNS names; otherwise use the IP.
4. Use that same value for `-HostName` / `PUBLIC_BASE_URL`. Users open `https://192.168.1.50`.
If the IP changes, QR codes and the HTTPS certificate must be redone – hence the reservation.

## 7. HTTPS and phone setup (required for camera and offline mode)
Browsers block the camera and service workers on plain `http://<ip>`; Caddy provides HTTPS using its own local certificate authority, so each phone must trust that CA **once**:
1. The CA certificate is at `<project>\caddy-data\caddy\pki\authorities\local\root.crt` (created after Caddy's first start).
2. Set `CA_CERT_FILE` in `.env` to that full path and restart `FleetDelivery-App`. Phones can then download it from `https://<host>/ca.crt`
   (the browser will show a certificate warning for this first download – proceed), or you can send the file by USB/e-mail/chat.
3. **Android:** Settings → Security → (Encryption & credentials) → Install a certificate → *CA certificate* → pick the file. Menu names vary by brand.
4. **iPhone/iPad:** open the file → *Install Profile* in Settings → then Settings → General → About → **Certificate Trust Settings** → enable full trust.
5. Open `https://<host>` in Chrome (Android) / Safari (iOS), sign in, allow the camera when asked, then use *Add to Home screen* / *Install app* for quick access.
Camera permission is requested only when you press **Scan Truck QR Code**. If denied, the app explains how to re-enable it in the browser's site settings.
Alternative without per-phone certificates: a real domain name with a publicly trusted certificate (needs DNS-based issuance); ask before pursuing – not set up here.

## 8. Daily operation
- **Stop / start:** `Stop-ScheduledTask FleetDelivery-App` / `Start-ScheduledTask FleetDelivery-App` (same for `-Caddy`). After stopping, confirm with `Get-Process node` that no stray process remains.
- **Auto-start after reboot:** automatic (tasks run at boot as SYSTEM; failed processes are restarted every minute).
- **Health:** `https://<host>/health` or `http://127.0.0.1:3000/health` → `{"ok":true}`. `deploy\windows\status.ps1` shows tasks, health, last log lines and newest backup.
- **Logs:** `logs\app.log` (startup + errors only; no QR tokens or passwords), `logs\caddy.log` (rotated), `logs\backup.log`. `app.log` has no automatic rotation – it is small, but trim it occasionally.
- **Windows Update restarts / power cuts:** the PC comes back, tasks start at boot. Phones keep queued deliveries and sync when the server is reachable again.
- **Uninstall:** `deploy\windows\uninstall.ps1` (keeps data).

## 9. Using the system
**Admin** (`https://<host>`): *Materials* (name, code, unit – nothing is pre-loaded) → *Locations* → *Drivers* (name, optional employee number, shift) → *Trucks* (material, max capacity, optional morning and night driver; **QR** button shows/downloads/prints the label) → *Users* (site users, each with exactly one location).
Administrators are created only with `npm run create-admin` (prevents privilege escalation).
**Site user:** sign in → **Scan Truck QR Code** → check truck/material/quantity/location → **Confirm Delivery**. The quantity is always the truck's configured maximum load and cannot be edited.
Opening a QR link with the phone's normal camera app also works (it opens the confirm screen after sign-in).

### Drivers and shifts
- Each **driver** has a fixed shift: **Morning (06:00–17:59)** or **Night (18:00–05:59)**, judged in the configured `TIMEZONE`. Drivers can be deactivated but not deleted.
- Each **truck** can have **one morning driver and one night driver** (Trucks page → Edit). A driver may be assigned to more than one truck. A driver cannot change shift while assigned to a truck (remove them from the trucks first).
- When a delivery is confirmed the system works out the shift from the confirmation time and records the truck's driver for that shift. The **driver's name and the shift are saved on the delivery**, so later renames or reassignments never change history.
- If the truck has no active driver for that shift, the delivery is still recorded with the driver blank (a missing driver never blocks a delivery).
- Site users see the shift and driver on the confirm screen before confirming (preview only; the server decides). Offline, the driver comes from the signed offline data and the server decides the shift from the recorded time, not from the phone's clock setting.
- Admin corrections: changing a delivery's time recalculates its shift; the admin can also set or clear the driver. Both are audited with before/after values.
- Deliveries (admin table, dashboard, details, site users' recent list) show **Date** and **Time** in separate columns, plus **Driver** and **Shift** in the admin views. The CSV has the columns Date, Time, Time zone, Confirmed (UTC), …, Driver, Shift, ….

### Routes and trips (multi-stop trucks)
Use this when a load passes through several stops (for example asphalt: plant → checkpoints → site), each with a different person waiting.
- **Routes page:** a route is an ordered list of **stops**. Each stop is one of your locations (the site user assigned to that location confirms there). For each stop choose **entry + exit**, **entry only** or **exit only**, and optionally a **maximum number of minutes since the previous scan**. The first stop has no limit (nothing precedes it).
- **Trucks page:** assign a truck to a route (*Trip route*). Trucks without a route keep working as before: one scan = one delivery.
- **Strict order:** the system derives the next expected scan itself. Users just press **Confirm Entry** / **Confirm Exit**; a user at the wrong stop, or out of turn, is refused with a message naming the step that is expected.
- **Timing:** the time between every two consecutive scans is stored. If a stop has a limit and more minutes passed since the previous scan, the scan is still recorded but the **trip is flagged "Over limit"**; the stop user is warned on screen beforehand. There is no overall trip limit.
- **Minimum time between entry and exit (optional, per stop):** for a stop with both scans you can require that many minutes between the entry and the exit scan (for example 5, so nobody can scan entry and exit in the same minute). An exit scanned too early is **refused** ("Too soon … 3 min 20 s left") and nothing is recorded; exactly the minimum is allowed. The phone enforces it offline too, using its own scans of that truck at that stop; the server enforces it again on every upload (a too-early exit that reaches the server is rejected and listed for admins; a later valid exit can still be saved).
- **Load counted once:** the full load is recorded as **one delivery at the first scan of the last stop** (arrival), with that stop's location. Later scans (exit) only confirm. A trip that never reaches the last stop is **not** counted as delivered; it appears as *Incomplete*. The delivery shows a *Trip #* chip and a *Trip #* CSV column.
- **Runs:** the first scan at the first stop starts a trip; the last required scan completes it. If the truck is scanned at the first stop again while its previous trip is unfinished (a scan was missed), that trip is closed as *Incomplete* and a new one starts. Administrators can also close an open trip (*Trips* page → *Close*).
- **Trips page:** all trips with status, progress, total time and flags; *Details* shows each step with date, time, who scanned, time since the previous scan, limit and result; *Export trip scans CSV* gives one row per scan. Scans are immutable evidence (database triggers block edits and deletes).
- **Snapshots:** a running trip keeps the route steps and the load it started with; changing the route or the truck's capacity later affects only new trips.
- **Offline:** a phone can save a trip scan offline (it needs offline data downloaded after the truck was put on a route). The server later decides whether it is an entry or exit and checks the order. If it arrives **before** earlier steps from other phones it is **held** safely and placed automatically once the earlier scans arrive (*Trips page → held scans*; admins can dismiss one). Offline scan times come from the **phone's clock** (shown as "Offline (device clock)"); a time earlier than the previous scan is rejected as a clock problem. Scans are uploaded **oldest first**, and the server also sorts each upload by recorded time, so an entry and an exit scanned offline always register as entry then exit even if a phone uploads them in the wrong order (this was a bug in an earlier version).

## 10. Offline and server-availability behaviour
Three different situations are handled the same safe way – records stay on the phone until the server is reachable:
1. *No internet but local server reachable* – works normally (nothing needs the internet).
2. *Phone lost the site Wi-Fi* – confirmations are queued on the phone (**"Pending synchronization"**, never shown as server-confirmed).
3. *Server PC off/unreachable* – same as 2. **A switched-off PC cannot accept deliveries**; records wait on each phone.
The phone must have opened the app online at least once (and received the "offline data" – shown on the home screen). Sync is automatic on reconnect/sign-in and via *Synchronization → Sync now*; a closed browser does not sync in the background.
**Tamper resistance:** while online the server gives each phone a signed snapshot per truck (capacity, unit, material, user, location). An offline record must carry that signature; the server rejects modified or unsigned records, other users' records, future/implausible times, and repeats (unique `client_record_id`).
**Policies (as you confirmed):** an offline record stays valid even if the truck was later deactivated or its capacity/material changed – the historical values are kept. If the user was *reassigned* to another location before syncing, the delivery keeps the **original** location and is flagged **needs review**. A *deactivated* user cannot sign in, so their records stay on the phone and sync after the account is reactivated. Rejected records stay visible on the phone until dismissed and are listed for administrators (*Settings → Rejected synchronization records*).
**Duplicate warning:** 5 minutes (admin-editable in *Settings*). Online it checks the server plus this phone's queue; offline it only knows this device's queue and the data from its last sync – it cannot see other phones' offline records. It is a warning only; a second legitimate trip is always possible.

## 11. Reports, exports, time zone
Dashboard and totals group by date/location/material/truck **and unit** – different units are never added together. Dates/"today" use `TIMEZONE` (default Asia/Kuwait; filters cover whole local days). CSV exports (UTF-8 with BOM, opens correctly in Excel) respect the active filters, include deleted marker columns, and neutralise spreadsheet formulas. A native `.xlsx` export was not implemented.
Admin corrections edit any business field; deletion is a soft delete. Both write immutable audit entries (database triggers block changes to the audit table); a reason is optional.

## 12. Backup and restore
- **Automatic:** daily at 02:00 (`FleetDelivery-Backup`) → `backups\fleet-<timestamp>.db`, newest 30 kept (`BACKUP_KEEP`). Set `BACKUP_DIR` to a **second drive/network share** and also copy backups off the PC regularly – a backup on the same disk does not protect against disk failure.
- **Manual:** `npm run backup` (safe while running).
- **Restore:** stop `FleetDelivery-App`, run `node scripts\restore.js backups\fleet-....db` (the old file is kept as `*.before-restore`), start the app. Also keep a copy of `.env` (contains `SNAPSHOT_SECRET`).
Backups use SQLite `VACUUM INTO` (consistent snapshot, safe while running). Backup/restore were exercised on Linux with a real database file; they have not been run on Windows.

## 13. Tests
```
npm test            # 108 unit/integration tests (no browser needed)
npm run test:e2e    # 14 real-browser tests (Chromium via playwright-core; set PLAYWRIGHT_BROWSERS_PATH or run `npx playwright-core install chromium`; needs ffmpeg for the fake camera video)
```

## 14. Troubleshooting
| Symptom | Likely cause / fix |
|---|---|
| Phone says certificate not trusted / camera unavailable | CA not installed or not trusted (section 7); or opened with `http://` |
| "Cannot reach the server" | PC off/asleep, phone on mobile data instead of site Wi-Fi, firewall rule missing (`Get-NetFirewallRule "Fleet Delivery HTTPS"`), IP changed |
| `npm ci` fails | Run `npm ci --omit=dev` by hand and read the first error. Check `node -v` is 22.13+. `EPERM ... rmdir ... node_modules` means a locked half-deleted folder: close editors/terminals/antivirus scanning, run `Remove-Item -Recurse -Force node_modules`, retry. Network errors: the PC must reach registry.npmjs.org |
| App won't start, log says SNAPSHOT_SECRET | `.env` missing/short secret |
| "Offline data not ready" on a phone | open the app once while connected and wait for the home screen to show "Offline data last updated" |
| Scanned QR "not a truck label" | QR from another system, or `PUBLIC_BASE_URL` changed after printing |
| Truck "not in the offline data" | truck added/activated after that phone last synced – connect and retry |
| Forgot admin password | stop the app and run `npm run create-admin` to add another admin, then reset the old one from *Users* |

## 15. Verification report (actual results)
**Automated – passed:** 108/108 unit+integration (including driver/shift rules, the 06:00/18:00 boundaries, offline driver snapshots, upgrading an existing database, and trips: strict order, per-scan timing, over-limit flagging, load counted once, restart/close rules, route/capacity snapshots, offline scans signed/held/placed/rejected, entry+exit uploaded in any order, minimum entry-exit time, CSV exports), 14/14 browser tests (including building a route in the editor, two users scanning a route truck, the admin Trips page, and an offline trip scan) (Chromium, headless, fake camera streaming a real QR video):
authentication/authorization (site user blocked from every admin API, CSRF, deactivated-user session killed), capacity/unique/positive constraints, QR uniqueness and rotation, server-derived quantity (client quantity/location ignored), idempotent retry and 8 simultaneous identical submissions → one record, 5-minute warning and repeat-trip allowed, inactive truck/material/location refusal, historical quantities unchanged after truck edits, offline sync (accepted, repeated sync → duplicates ignored, tampered/forged/foreign/future records rejected, truck deactivated+capacity changed → still accepted with historical values, reassigned user → original location + needs-review, deactivated user blocked then accepted after reactivation), admin edit/delete + audit immutability, per-unit totals, time-zone date filtering, CSV filters/BOM/formula-injection/authorization, camera scanning → online confirmation, offline capture → page reload offline → automatic sync, shared-device isolation between two users, camera-permission-denied message, mobile layout (no horizontal scroll at 390 px), admin screens, no console/CSP errors.
The database layer was switched from a native library to Node's built-in SQLite after the first Windows install failed to compile it; the full suites were re-run afterwards. Also run for real on Linux: `create-admin` (piped and interactive terminal with hidden password), server start from a file database, backup, restore.
**Not verified:** anything on a real Windows machine (install.ps1, Task Scheduler auto-start, firewall rule, Caddy CA path); HTTPS with Caddy's CA on real Android/iOS phones; real phone cameras (only Chromium's fake camera was used); Safari/iOS behaviour (PWA install, storage eviction); Firefox; multi-process concurrent writes (race tests ran in one process – the UNIQUE constraint is the cross-process guard); load/performance; accessibility audit beyond basic semantics (labels, focus styles, contrast by inspection); restore on Windows.

## 16. Business decisions made as defaults (change on request)
- Offline-record acceptance, 5-minute duplicate window, soft-delete, optional reasons: **as you specified**.
- *Defaults I chose:* reassigned-user records keep original location and are flagged "needs review"; deactivated users' records wait on the phone; session lifetime 14 days; password minimum 10 characters; no automatic age limit on offline records (only: not in the future, not earlier than the reference data they used); no admin UI to create other administrators; no `.xlsx`, CSV only.
- *Drivers/shifts (as you confirmed):* one morning and one night driver per truck; shift decided by time of day. *Defaults I chose:* a driver may be on several trucks; no driver for the shift → delivery recorded with blank driver; inactive drivers are not recorded; night-shift deliveries after midnight are labelled simply "Night" (no separate shift date); no new filters or reports by driver/shift yet.
- *Trips (as you confirmed):* reusable routes, strict order, quantity counted once, per-stop optional limit that flags the trip, entry/exit/both chosen per stop. *Defaults I chose:* the delivery is counted at the **first scan of the last stop** with that stop's location (not at the start/end); an unfinished trip is never counted as delivered; scanning the first stop again closes the previous unfinished trip as incomplete; a limit is measured from the previous scan to the **first** scan at that stop; no overall trip time limit; no notifications when a limit is exceeded (flag + on-screen warning only); a driver/shift on the trip's delivery is taken from the delivery time as for any other delivery.
- *Still open:* initial materials/units, locations, trucks and capacities (you enter them in the admin screens); the real LAN address/host name; where backups should be copied; whether remote (outside-site) access is needed – **not configured and not exposed**.

## 17. Known limitations
- Trips: offline scan times are the phone's clock (only as accurate as that phone); the server cannot verify them beyond plausibility checks (not in the future, not before the previous scan). Online scans use the server clock.
- Trips: the offline minimum-time check on a phone only knows that phone's own scans (another phone's scan of the same truck at the same stop is not visible to it); the server is authoritative when records arrive.
- Trips: a scan held because earlier steps have not arrived stays held until they do; if they never arrive an admin must dismiss it or close the trip. Admin edits to the delivery created by a trip do not change the trip record.
- Trips: the person who confirms a stop is any active site user assigned to that location; there is no per-person stop assignment.
- Deliveries recorded **before** drivers were introduced get a shift (calculated from their time) but **no driver** – it was never recorded. An admin can set it with *Edit* on the delivery.
- Offline data cached on a phone before the upgrade has no driver information; such deliveries sync with a blank driver until the phone refreshes its offline data (automatic when online).
- A genuine user could replay a valid reference snapshot to fabricate offline deliveries; signing prevents *tampering*, not misuse by an authorised, signed-in user (all such records are attributable and auditable).
- Offline duplicate detection cannot see other phones' unsynced records.
- Browsers may evict local storage under pressure (especially iOS Safari if the app is unused for weeks); unsynced records on such a device could be lost. Sync promptly; install to the home screen.
- Signing out keeps *unsynced* records on the phone on purpose (so they are not lost); they stay hidden from, and are never sent by, other users. Cached reference data and synced copies are removed at sign-out.
- Printed QR codes contain the PUBLIC_BASE_URL; changing it requires reprinting. Replacing a truck's QR invalidates the old label immediately.
- iOS home-screen icon uses SVG (iOS may show a generic icon); PNG icons were not generated.

## 18. Upgrading an existing installation (e.g. adding drivers/shifts or trips)
1. **Back up first:** `npm run backup` (and keep a copy of `.env`).
2. Stop the app (`Stop-ScheduledTask FleetDelivery-App` if installed as tasks, or Ctrl+C).
3. Copy the new project files over the old folder, **keeping** your `.env`, `data\`, `backups\` and `logs\` folders. Run `npm ci --omit=dev`.
4. Start the app. The database upgrades itself automatically on start (new tables and columns are added, existing deliveries keep their data and get a shift). Starting twice is safe.
5. Phones pick up the new screens on their next visit while online; no reinstall is needed. Unsynced offline records captured before the upgrade still sync.
6. Trips add new tables and columns automatically (existing deliveries and trucks are untouched; trucks start with no route). After a truck is put on a route, each phone must go online once to download the new offline data before it can save trip scans offline.
