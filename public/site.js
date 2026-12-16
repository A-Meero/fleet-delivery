'use strict';
// Site-user application: QR scanning, online/offline confirmation, local queue, synchronization.
const Site = { reachable: null, syncing: false, lastSyncAt: null, lastError: null, timers: [] };
const fmtMilli = (m) => { const i = Math.floor(m / 1000), f = String(m % 1000).padStart(3, '0').replace(/0+$/, ''); return f ? `${i}.${f}` : String(i); };
const uid = () => FD.me.id;

Site.ping = async () => {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 4000);
  try { const r = await fetch('/health', { cache: 'no-store', signal: ctl.signal }); Site.reachable = r.ok; } catch { Site.reachable = false; } finally { clearTimeout(t); }
  return Site.reachable;
};
Site.getRef = () => FD.idb.get('ref:' + uid());
Site.refreshReference = async () => {
  const ref = await FD.api('GET', '/api/reference');
  ref.fetched_at = new Date().toISOString();
  await FD.idb.set('ref:' + uid(), ref);
  FD.settings.duplicate_window_minutes = ref.duplicate_window_minutes;
  if (Array.isArray(ref.locations) && FD.me) { FD.me.locations = ref.locations; await FD.idb.set('me', { user: FD.me, settings: FD.settings }).catch(() => {}); }   // keep the user's locations current
  if (Site.current === 'home' && FD.me) Site.go('home');   // refresh the 'offline data' line
  return ref;
};
Site.queue = async () => (await FD.idb.forUser(uid())).sort((a, b) => b.client_recorded_at.localeCompare(a.client_recorded_at));
Site.prune = async () => { const cut = Date.now() - 3 * 86400000; for (const r of await Site.queue()) if (r.status === 'synced' && Date.parse(r.synced_at || 0) < cut) await FD.idb.remove(r.client_record_id); };

Site.ensureSession = async () => { if (FD.csrf) return true; const me = await FD.api('GET', '/api/me'); FD.csrf = me.csrf; return true; };
Site.sync = async () => {
  if (Site.syncing || !FD.me || FD.me.role !== 'site_user') return;
  Site.syncing = true; Site.lastError = null;
  try {
    const pending = (await Site.queue()).filter((r) => r.status === 'pending').sort((a, b) => a.client_recorded_at.localeCompare(b.client_recorded_at));   // upload oldest first: an entry must reach the server before its exit
    if (pending.length) {
      await Site.ensureSession();
      for (let i = 0; i < pending.length; i += 50) {
        const chunk = pending.slice(i, i + 50);
        const { results } = await FD.api('POST', '/api/sync', { records: chunk.map((r) => ({ type: r.type, client_record_id: r.client_record_id, snapshot: r.snapshot, sig: r.sig, client_recorded_at: r.client_recorded_at })) }, { timeoutMs: 30000 });
        for (const res of results) {
          const rec = chunk.find((c) => c.client_record_id === res.client_record_id); if (!rec) continue;
          if (res.status === 'accepted' || res.status === 'duplicate') { rec.status = 'synced'; rec.synced_at = new Date().toISOString(); rec.review = res.sync_status === 'needs_review'; rec.held = res.placement === 'held'; await FD.idb.put(rec); }
          else if (res.status === 'rejected') { rec.status = 'rejected'; rec.reason = res.reason; await FD.idb.put(rec); }
          /* status 'error' -> stays pending, retried later */
        }
      }
      Site.lastSyncAt = new Date().toISOString();
      await Site.refreshReference().catch(() => {});
    }
    await Site.prune();
  } catch (e) { if (!e.network && e.status !== 401) Site.lastError = e.message; }
  finally { Site.syncing = false; await Site.renderStatus(); }
};

// ---------- status bar ----------
Site.statusEl = h('div', { class: 'statusbar', 'aria-live': 'polite' });
Site.renderStatus = async () => {
  if (!FD.me || FD.me.role !== 'site_user') return;
  const q = await Site.queue(); const n = (s) => q.filter((r) => r.status === s).length;
  const ref = await Site.getRef();
  FD.clear(Site.statusEl).append(
    FD.chip(Site.reachable === false ? 'Server unreachable – working offline' : Site.reachable ? 'Connected to server' : 'Checking connection…', Site.reachable === false ? 'warn' : Site.reachable ? 'ok' : ''),
    n('pending') ? FD.chip(`${n('pending')} pending sync`, 'warn') : null, n('rejected') ? FD.chip(`${n('rejected')} rejected`, 'err') : null,
    ref ? null : FD.chip('Offline data not ready', 'err'));
};
Site.startBackground = () => {
  Site.timers.forEach(clearInterval); Site.timers = [];
  const tick = async (force) => { const was = Site.reachable; await Site.ping(); if (Site.reachable && (force === true || was === false || was === null)) { await Site.sync(); Site.refreshReference().catch(() => {}); } await Site.renderStatus(); };
  tick(true); Site.timers.push(setInterval(tick, 15000), setInterval(async () => { if (Site.reachable) { const q = await Site.queue(); if (q.some((r) => r.status === 'pending')) Site.sync(); else Site.refreshReference().catch(() => {}); } }, 120000));
  if (!Site.onlineBound) { Site.onlineBound = true; window.addEventListener('online', () => { if (FD.me) tick(); }); }
};
Site.stopBackground = () => Site.timers.forEach(clearInterval);

// ---------- QR scanning ----------
Site.extractToken = (text) => {
  if (typeof text !== 'string' || text.length > 300) return null;
  try { const u = new URL(text); const m = u.pathname.match(/^\/t\/([A-Za-z0-9_-]{16,100})$/); return m ? m[1] : null; } catch { /* not a URL */ }
  return /^[A-Za-z0-9_-]{16,100}$/.test(text) ? text : null;
};
Site.startScanner = async (video, onText) => {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw Object.assign(new Error('Camera access is not available. The app must be opened over HTTPS in a supported browser.'), { kind: 'unsupported' });
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false }); }
  catch (e) {
    if (e.name === 'NotAllowedError' || e.name === 'SecurityError') throw Object.assign(new Error('Camera permission was denied. Allow camera access for this site in your browser settings, then try again. The camera is only used to read truck QR codes.'), { kind: 'denied' });
    if (e.name === 'NotFoundError' || e.name === 'OverconstrainedError') throw Object.assign(new Error('No camera was found on this device.'), { kind: 'nocamera' });
    throw Object.assign(new Error('The camera could not be started: ' + (e.message || e.name)), { kind: 'error' });
  }
  video.srcObject = stream; video.setAttribute('playsinline', ''); await video.play();
  const detector = 'BarcodeDetector' in window ? new BarcodeDetector({ formats: ['qr_code'] }) : null;
  const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d', { willReadFrequently: true });
  let stopped = false, busy = false, timer;
  const loop = async () => {
    if (stopped) return;
    if (!busy && video.readyState >= 2 && video.videoWidth) {
      busy = true;
      try {
        let text = null;
        if (detector) { const c = await detector.detect(video); if (c.length) text = c[0].rawValue; }
        else if (window.jsQR) {
          const s = Math.min(1, 640 / video.videoWidth); canvas.width = Math.round(video.videoWidth * s); canvas.height = Math.round(video.videoHeight * s);
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height); const d = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const r = jsQR(d.data, d.width, d.height, { inversionAttempts: 'dontInvert' }); if (r) text = r.data;
        }
        if (text && !stopped) { stopped = true; stop(); onText(text); return; }
      } catch { /* frame error; keep scanning */ }
      busy = false;
    }
    timer = setTimeout(loop, 120);
  };
  const stop = () => { stopped = true; clearTimeout(timer); stream.getTracks().forEach((t) => t.stop()); video.srcObject = null; };
  loop();
  return stop;
};

// ---------- duplicate warning (local + server) ----------
Site.localDuplicate = async (truckId, locationId) => {
  const ref = await Site.getRef(); const win = (ref ? ref.duplicate_window_minutes : FD.settings.duplicate_window_minutes) * 60000; const since = Date.now() - win;
  let best = null;
  for (const r of await Site.queue()) if (r.status !== 'rejected' && r.truck_id === truckId && r.location_id === locationId && Date.parse(r.client_recorded_at) >= since && (!best || r.client_recorded_at > best.at)) best = { at: r.client_recorded_at, where: 'this device' };
  if (ref) for (const r of ref.recent) if (r.truck_id === truckId && (r.location_id === undefined || r.location_id === locationId) && Date.parse(r.confirmed_at_utc) >= since && (!best || r.confirmed_at_utc > best.at)) best = { at: r.confirmed_at_utc, where: 'last synchronization' };
  return best;
};

// ---------- the user's locations (a user may be assigned to several and picks where they are at each scan) ----------
Site.myLocations = () => {
  if (FD.me && Array.isArray(FD.me.locations) && FD.me.locations.length) return FD.me.locations;
  return FD.me && FD.me.assigned_location_id ? [{ id: FD.me.assigned_location_id, name: FD.me.location_name, is_active: true }] : [];
};
Site.locationNames = () => Site.myLocations().map((l) => l.name).join(', ') || '—';
Site.lastLocation = () => { const id = Number(localStorage.getItem('loc:' + uid())); return Site.myLocations().find((l) => l.id === id) || null; };
Site.rememberLocation = (id) => { try { localStorage.setItem('loc:' + uid(), String(id)); } catch { /* storage full or blocked */ } };
// After a QR code is read: with one location go straight to confirmation, otherwise ask where the user is first.
Site.afterScan = (token) => {
  const locs = Site.myLocations();
  if (locs.length > 1) return Site.go('pickloc', { token });
  return Site.go('confirm', { token, location_id: locs.length ? locs[0].id : undefined });
};

// ---------- views ----------
Site.views = {};
Site.go = (name, arg) => { Site.current = name; FD.renderSite(name, arg); };

Site.views.home = async (box) => {
  const ref = await Site.getRef();
  box.append(h('div', { class: 'card center' },
    h('p', { class: 'muted' }, Site.myLocations().length > 1 ? 'Your delivery locations' : 'Delivery location'), h('h2', { class: 'loc' }, Site.locationNames()),
    Site.myLocations().length > 1 ? h('p', { class: 'muted small' }, 'After scanning a truck you choose the location you are at.') : null,
    h('button', { class: 'btn primary big', onclick: () => Site.go('scan') }, 'Scan Truck QR Code'),
    h('p', { class: 'muted small' }, ref ? `Offline data last updated ${FD.fmtTime(ref.fetched_at)}` : 'Offline data has not been downloaded yet. Stay connected for a moment so it can be prepared.')));
  if (!ref && Site.reachable !== false) Site.refreshReference().then(() => Site.renderStatus()).catch(() => {});
};

Site.views.scan = async (box, arg) => {
  const video = h('video', { class: 'video', muted: true, playsinline: true }), msg = h('div');
  let stop = null, handled = false;
  const leave = () => { if (stop) stop(); Site.go('home'); };
  box.append(h('div', { class: 'card' }, h('h2', {}, 'Scan truck QR code'), h('p', { class: 'muted' }, Site.myLocations().length > 1 ? 'Point the camera at the QR label on the truck. You choose your location next.' : `Location: ${Site.locationNames()}. Point the camera at the QR label on the truck.`), arg && arg.error ? FD.alert(arg.error) : null,
    h('div', { class: 'viewfinder' }, video, h('div', { class: 'frame' })), msg, h('button', { class: 'btn big', onclick: leave }, 'Cancel')));
  FD.stopScanner = () => { if (stop) stop(); };
  try {
    stop = await Site.startScanner(video, (text) => {
      if (handled) return; handled = true;
      const token = Site.extractToken(text);
      if (!token) { Site.go('scan', { error: 'That QR code is not a truck label from this system. Try again.' }); return; }
      Site.afterScan(token);
    });
  } catch (e) { FD.clear(msg).append(FD.alert(e.message)); }
};

// Where are you? Shown after a QR code is read when the user has more than one location.
Site.views.pickloc = async (box, { token }) => {
  const last = Site.lastLocation();
  box.append(h('div', { class: 'card' }, h('h2', {}, 'Where are you?'), h('p', { class: 'muted' }, 'Choose the location you are at now. The delivery is recorded there.'),
    h('div', { class: 'locpick' }, Site.myLocations().map((l) => h('button', { class: 'btn big' + (last && last.id === l.id ? ' primary last' : ''), disabled: !l.is_active, onclick: () => { Site.rememberLocation(l.id); Site.go('confirm', { token, location_id: l.id }); } },
      l.name + (l.is_active ? '' : ' (deactivated)') + (last && last.id === l.id ? ' – last used' : '')))),
    h('button', { class: 'btn big', onclick: () => Site.go('scan') }, 'Cancel')));
};

Site.resolve = async (token, locationId) => {
  const ref = await Site.getRef();
  const hash = ref && crypto.subtle ? await FD.sha256(token) : null;
  const cached = ref && hash ? ref.trucks.find((t) => t.snapshot.token_hash === hash && (locationId === undefined || t.snapshot.location_id === locationId)) : null;
  let info, mode;
  try {
    info = await FD.api('POST', '/api/scan', { token, location_id: locationId }); mode = 'online'; Site.reachable = true;
  } catch (e) {
    if (e.code === 'location_not_assigned') { try { const me = await FD.api('GET', '/api/me'); FD.me = me.user; await FD.idb.set('me', { user: me.user, settings: me.settings }); } catch { /* keep the old list */ } }
    if (!e.network) throw e;
    Site.reachable = false;
    if (!ref) throw new Error('The server cannot be reached and this device has no offline data yet. Reconnect and try again.');
    if (!cached) throw new Error('This QR code is not in the offline data stored on this device for this location. It may be unknown, deactivated, or added recently. Reconnect to the server to check.');
    const s = cached.snapshot; mode = 'offline';
    const sh = FD.shiftOf(new Date().toISOString()), nm = s.v >= 2 ? s[sh + '_driver_name'] : undefined;   // older cached data has no driver information
    info = { truck_code: s.truck_code, display_name: cached.display_name, material: s.material_name, unit: s.unit, capacity: fmtMilli(s.capacity_milli), location: { id: s.location_id, name: s.location_name }, duplicate_warning: null,
      shift: sh, driver: s.v >= 2 ? (nm ? { name: nm } : null) : undefined, trip: s.v >= 3 && s.route_id ? { offline: true, route_name: s.route_name, min_gap_minutes: cached.trip_hint ? cached.trip_hint.min_gap_minutes : null } : undefined };
    if (info.trip) await Site.tooSoonLocal(cached);
  }
  const truckId = cached ? cached.snapshot.truck_id : null;
  const local = truckId && !info.trip ? await Site.localDuplicate(truckId, cached.snapshot.location_id) : null;
  let warn = info.duplicate_warning ? { at: info.duplicate_warning.confirmed_at_utc, where: 'the server' } : null;
  if (local && (!warn || local.at > warn.at)) warn = local;
  return { info, mode, cached, warn };
};

Site.views.confirm = async (box, { token, location_id }) => {
  FD.clear(box).append(h('p', { class: 'boot' }, 'Identifying truck…'));
  let r;
  try { r = await Site.resolve(token, location_id); } catch (e) {
    FD.clear(box).append(h('div', { class: 'card' }, FD.alert(e.message), h('button', { class: 'btn primary big', onclick: () => Site.go('scan') }, 'Scan another truck'), h('button', { class: 'btn big', onclick: () => Site.go('home') }, 'Back')));
    return;
  }
  const { info, mode, cached, warn } = r; const recordId = FD.uuid(); let busy = false;
  const doConfirm = async () => {
    if (busy) return; busy = true; btn.disabled = true; FD.clear(errBox);
    try {
      if (mode === 'online') {
        try { const res = await FD.api('POST', '/api/deliveries', { token, client_record_id: recordId, location_id }); return Site.go('result', res.scan ? { kind: 'trip', info, res } : { kind: 'confirmed', info, delivery: res.delivery, already: res.already_recorded }); }
        catch (e) { if (!e.network) throw e; Site.reachable = false; /* fall through to offline queue; same ID keeps this idempotent */ }
      }
      if (!cached) throw new Error('The server could not be reached and this truck is not in the offline data. Please try again when connected.');
      const s = cached.snapshot, at = new Date().toISOString();
      if (isTrip && !(s.v >= 3 && s.route_id)) throw new Error('Trip scans can be saved offline only after this device has downloaded the latest offline data. Reconnect and try again.');
      if (isTrip) await Site.tooSoonLocal(cached);
      await FD.idb.put({ client_record_id: recordId, user_id: uid(), type: isTrip ? 'trip_scan' : undefined, snapshot: s, sig: cached.sig, client_recorded_at: at, truck_id: s.truck_id, location_id: s.location_id,
        truck_code: s.truck_code, material: s.material_name, quantity: isTrip ? 'Trip scan' : fmtMilli(s.capacity_milli), unit: isTrip ? '' : s.unit, location_name: s.location_name, status: 'pending' });
      Site.go('result', { kind: 'pending', info, at, trip: isTrip }); Site.sync();
    } catch (e) { errBox.append(FD.alert(e.message)); busy = false; btn.disabled = false; }
  };
  const errBox = h('div'), isTrip = !!info.trip;
  // With several locations, show where this will be recorded and let the user change it before confirming.
  const locBar = Site.myLocations().length > 1 ? h('div', { class: 'row between' }, h('span', {}, 'Recording at: ', h('strong', {}, info.location.name)), h('button', { class: 'btn small', onclick: () => Site.go('pickloc', { token }) }, 'Change location')) : null;
  const panel = h('div', {}, locBar, errBox);   // errBox is cleared on each try; the location line stays
  const btn = h('button', { class: 'btn primary big', onclick: doConfirm }, isTrip ? (info.trip.offline ? 'Save scan' : info.trip.step.kind === 'entry' ? 'Confirm Entry' : 'Confirm Exit') : 'Confirm Delivery');
  if (isTrip) { FD.clear(box).append(Site.tripCard(info, mode, panel, btn)); return; }
  FD.clear(box).append(h('div', { class: 'card' }, h('h2', {}, 'Confirm delivery'),
    mode === 'offline' ? FD.alert('You are offline. The truck details come from data saved on this device and have not been checked with the server. The delivery will be saved here and sent when the connection returns.', 'warn') : null,
    warn ? FD.alert(`Recent delivery: this truck was already confirmed at this location at ${FD.fmtTime(warn.at)} (from ${warn.where}). Only continue if this is a different trip.${mode === 'offline' ? ' Offline, only deliveries known to this device can be checked.' : ''}`, 'warn') : null,
    h('dl', { class: 'facts' }, h('dt', {}, 'Truck'), h('dd', {}, info.truck_code + (info.display_name ? ` – ${info.display_name}` : '')), h('dt', {}, 'Material'), h('dd', {}, info.material),
      h('dt', {}, 'Quantity (full load)'), h('dd', { class: 'qty' }, `${info.capacity} ${info.unit}`), h('dt', {}, 'Location'), h('dd', {}, info.location.name),
      h('dt', {}, 'Shift'), h('dd', {}, `${FD.shiftLabel(info.shift)} shift`), h('dt', {}, 'Driver'), h('dd', {}, info.driver === undefined ? 'Known after synchronization' : info.driver ? info.driver.name : 'No driver assigned for this shift')),
    panel, btn, h('button', { class: 'btn big', onclick: () => Site.go('scan') }, 'Cancel')));
};

Site.views.result = async (box, a) => {
  if (a.kind === 'trip') return Site.tripResult(box, a);
  const ok = a.kind === 'confirmed';
  box.append(h('div', { class: 'card center' },
    h('div', { class: 'bigicon ' + (ok ? 'ok' : 'warn'), 'aria-hidden': 'true' }, ok ? '✓' : '⏳'),
    h('h2', {}, ok ? (a.already ? 'Already recorded' : 'Delivery confirmed') : 'Saved on this device'),
    ok ? h('p', {}, `${a.info.truck_code}: ${a.delivery.quantity} ${a.delivery.unit} of ${a.delivery.material}. Recorded by the server at ${FD.fmtTime(a.delivery.confirmed_at_utc)}. ${FD.shiftLabel(a.delivery.shift)} shift, driver: ${a.delivery.driver || 'none assigned'}.`)
       : h('p', {}, a.trip ? `${a.info.truck_code}: trip scan saved on this device. The server has not received it yet. When it does, it works out whether this is an entry or an exit and checks the order of the trip. The time recorded is this device's clock.` : `${a.info.truck_code}: ${a.info.capacity} ${a.info.unit} of ${a.info.material}. This delivery is awaiting synchronization – the server has not confirmed it yet. It will be sent automatically when the connection returns.`),
    h('button', { class: 'btn primary big', onclick: () => Site.go('scan') }, 'Scan next truck'), h('button', { class: 'btn big', onclick: () => Site.go('home') }, 'Done')));
};

const statusChip = (r) => r.status === 'pending' ? FD.chip('Pending synchronization', 'warn') : r.status === 'rejected' ? FD.chip('Rejected', 'err') : r.held ? FD.chip('Received – waiting for earlier trip steps', 'warn') : FD.chip(r.review ? 'Synced – under review' : 'Confirmed by server', 'ok');
Site.views.recent = async (box) => {
  const local = await Site.queue(); let server = null;
  let scansSrv = [];
  try { const resp = await FD.api('GET', '/api/my/deliveries'); server = resp.deliveries; scansSrv = resp.scans || []; await FD.idb.set('recent:' + uid(), resp); }
  catch { const c = await FD.idb.get('recent:' + uid()); server = Array.isArray(c) ? c : c ? c.deliveries : null; scansSrv = c && !Array.isArray(c) ? c.scans || [] : []; }
  const known = new Set(local.map((r) => r.client_record_id));
  const rows = [...local.filter((r) => r.status !== 'synced').map((r) => ({ t: r.client_recorded_at, truck: r.truck_code, qty: `${r.quantity} ${r.unit}`, mat: r.material, st: statusChip(r) })),
    ...scansSrv.map((s) => ({ t: s.scanned_at_utc, truck: s.truck_code, qty: `${s.kind === 'entry' ? 'Entry' : 'Exit'} – stop ${s.stop_number}`, mat: s.location, st: s.exceeded ? FD.chip('Over limit – trip flagged', 'warn') : FD.chip('Confirmed by server', 'ok') })),
    ...(server || []).map((d) => ({ t: d.confirmed_at_utc, truck: d.truck_code, qty: `${d.quantity} ${d.unit}`, mat: d.material, st: statusChip({ status: 'synced', review: d.sync_status === 'needs_review' }) }))].sort((a, b) => b.t.localeCompare(a.t));
  box.append(h('div', { class: 'card' }, h('h2', {}, 'Recent deliveries'), server === null && Site.reachable === false ? FD.alert('Server unreachable. Showing only what is stored on this device.', 'warn') : null,
    FD.table([{ label: 'Date', render: (r) => FD.fmtDate(r.t) }, { label: 'Time', render: (r) => FD.fmtClock(r.t) }, { label: 'Truck', key: 'truck' }, { label: 'Material', key: 'mat' }, { label: 'Quantity', key: 'qty' }, { label: 'Status', render: (r) => r.st }], rows, 'No deliveries yet.')));
};

Site.views.sync = async (box) => {
  const q = await Site.queue(), ref = await Site.getRef(); const by = (s) => q.filter((r) => r.status === s);
  const out = h('div'); const syncBtn = h('button', { class: 'btn primary big', onclick: async () => { syncBtn.disabled = true; await Site.ping(); if (!Site.reachable) { out.append(FD.alert('The server cannot be reached right now. Your records are safe on this device and will sync when it is reachable.', 'warn')); syncBtn.disabled = false; return; } await Site.sync(); await Site.refreshReference().catch(() => {}); Site.go('sync'); } }, 'Sync now');
  box.append(h('div', { class: 'card' }, h('h2', {}, 'Synchronization status'),
    h('dl', { class: 'facts' }, h('dt', {}, 'Pending'), h('dd', {}, String(by('pending').length)), h('dt', {}, 'Synchronized'), h('dd', {}, String(by('synced').length)), h('dt', {}, 'Rejected'), h('dd', {}, String(by('rejected').length)),
      h('dt', {}, 'Offline data'), h('dd', {}, ref ? `Ready (updated ${FD.fmtTime(ref.fetched_at)}, ${new Set(ref.trucks.map((t) => t.snapshot.truck_id)).size} trucks)` : 'Not ready – connect to download'), h('dt', {}, 'Last successful sync'), h('dd', {}, Site.lastSyncAt ? FD.fmtTime(Site.lastSyncAt) : '—')),
    Site.lastError ? FD.alert(Site.lastError) : null, out, syncBtn),
    by('rejected').length ? h('div', { class: 'card' }, h('h3', {}, 'Rejected records'), h('p', { class: 'muted' }, 'These were not accepted by the server. A copy is available to administrators. They stay here until you dismiss them.'),
      FD.table([{ label: 'Date', render: (r) => FD.fmtDate(r.client_recorded_at) }, { label: 'Time', render: (r) => FD.fmtClock(r.client_recorded_at) }, { label: 'Truck', key: 'truck_code' }, { label: 'Reason', key: 'reason' },
        { label: '', render: (r) => h('button', { class: 'btn small', onclick: async () => { await FD.idb.remove(r.client_record_id); Site.go('sync'); } }, 'Dismiss') }], by('rejected'))) : null,
    by('pending').length ? h('div', { class: 'card' }, h('h3', {}, 'Waiting to sync'), FD.table([{ label: 'Date', render: (r) => FD.fmtDate(r.client_recorded_at) }, { label: 'Time', render: (r) => FD.fmtClock(r.client_recorded_at) }, { label: 'Truck', key: 'truck_code' }, { label: 'Quantity', render: (r) => `${r.quantity} ${r.unit}` }], by('pending'))) : null);
};

Site.views.account = async (box) => {
  box.append(h('div', { class: 'card' }, h('h2', {}, 'Account'), h('dl', { class: 'facts' }, h('dt', {}, 'Name'), h('dd', {}, FD.me.name), h('dt', {}, 'Username'), h('dd', {}, FD.me.username), h('dt', {}, Site.myLocations().length > 1 ? 'Locations' : 'Location'), h('dd', {}, Site.locationNames())),
    h('button', { class: 'btn big', onclick: () => FD.passwordDialog() }, 'Change password'), h('button', { class: 'btn big danger', onclick: () => FD.logout() }, 'Sign out')));
};

// ---------- trip steps (route trucks): the system decides entry/exit from the trip's progress ----------
Site.tripCard = (info, mode, errBox, btn) => {
  const t = info.trip, base = [h('dt', {}, 'Truck'), h('dd', {}, info.truck_code + (info.display_name ? ` – ${info.display_name}` : '')), h('dt', {}, 'Material'), h('dd', {}, info.material),
    h('dt', {}, 'Load'), h('dd', { class: 'qty' }, `${info.capacity} ${info.unit}`)];
  if (t.offline) return h('div', { class: 'card' }, h('h2', {}, 'Save trip scan'),
    FD.alert('You are offline. This truck is on a trip route. The scan will be saved on this device and sent when the connection returns; the server then decides whether it is an entry or exit and checks the order. The time recorded is this device\'s clock.', 'warn'),
    t.min_gap_minutes ? h('p', { class: 'muted small' }, `Minimum time between entry and exit at this stop: ${t.min_gap_minutes} min.`) : null,
    h('dl', { class: 'facts' }, ...base, h('dt', {}, 'Route'), h('dd', {}, t.route_name), h('dt', {}, 'Your location'), h('dd', {}, info.location.name)), errBox, btn, h('button', { class: 'btn big', onclick: () => Site.go('scan') }, 'Cancel'));
  const kind = t.step.kind === 'entry' ? 'entry' : 'exit';
  return h('div', { class: 'card' }, h('h2', {}, `Confirm ${kind}`),
    t.closes_unfinished_trip ? FD.alert('This truck\'s previous trip was not finished. Confirming will close it as incomplete and start a new trip.', 'warn') : t.starts_new_trip ? FD.alert('This starts a new trip.', 'ok') : null,
    t.over_threshold_now ? FD.alert(`Time since the previous scan (${FD.fmtDuration(t.elapsed_seconds)}) is longer than the limit for this stop (${t.threshold_minutes} min). You can still confirm; the trip will be flagged.`, 'warn') : null,
    t.records_delivery ? FD.alert('This scan records the delivery of the full load (counted once for the whole trip).', 'ok') : null,
    h('dl', { class: 'facts' }, ...base, h('dt', {}, 'Route'), h('dd', {}, t.route_name), h('dt', {}, 'Step'), h('dd', {}, `${t.step.number} of ${t.step.of}: ${kind} at stop ${t.step.stop_number} (${t.step.stop_name})`),
      ...(t.elapsed_seconds !== null ? [h('dt', {}, 'Since previous scan'), h('dd', {}, FD.fmtDuration(t.elapsed_seconds) + (t.threshold_minutes ? ` (limit ${t.threshold_minutes} min)` : ''))] : [])),
    errBox, btn, h('button', { class: 'btn big', onclick: () => Site.go('scan') }, 'Cancel'));
};
Site.tripResult = (box, a) => {
  const { res, info } = a, s = res.scan, t = res.trip, label = s.kind === 'entry' ? 'Entry' : 'Exit';
  box.append(h('div', { class: 'card center' }, h('div', { class: 'bigicon ok', 'aria-hidden': 'true' }, '✓'), h('h2', {}, res.already_recorded ? 'Already recorded' : `${label} recorded`),
    h('p', {}, `${info.truck_code}: ${label.toLowerCase()} at stop ${s.stop_number} (${s.location}) at ${FD.fmtTime(s.scanned_at_utc)}.`),
    s.seconds_since_previous !== null ? h('p', { class: 'muted' }, `Time since the previous scan: ${FD.fmtDuration(s.seconds_since_previous)}.`) : null,
    s.exceeded ? FD.alert(`The limit for this stop (${s.threshold_minutes} min) was exceeded. The trip has been flagged.`, 'warn') : null,
    t.restarted ? FD.alert('The previous unfinished trip of this truck was closed as incomplete.', 'warn') : null,
    res.delivery ? FD.alert(`The delivery of ${res.delivery.quantity} ${res.delivery.unit} of ${res.delivery.material} was recorded at this stop (counted once for the whole trip).`, 'ok') : null,
    t.finished ? h('p', {}, 'Trip complete.') : null,
    h('button', { class: 'btn primary big', onclick: () => Site.go('scan') }, 'Scan next truck'), h('button', { class: 'btn big', onclick: () => Site.go('home') }, 'Done')));
};

// Offline guard: at a stop with a minimum time between entry and exit, refuse a second scan of the same truck from this device
// before that time has passed (the server enforces the same rule when it receives the scans).
Site.tooSoonLocal = async (cached) => {
  const min = cached.trip_hint && cached.trip_hint.min_gap_minutes, s = cached.snapshot;
  if (!min) return;
  let last = null;
  for (const r of await Site.queue()) if (r.type === 'trip_scan' && r.status !== 'rejected' && r.truck_id === s.truck_id && r.location_id === s.location_id && (!last || r.client_recorded_at > last.client_recorded_at)) last = r;
  if (!last) return;
  const left = min * 60 - (Date.now() - Date.parse(last.client_recorded_at)) / 1000;
  if (left > 0) throw new Error(`Too soon. At least ${min} min must pass between entry and exit at this stop. ${FD.fmtDuration(Math.ceil(left))} left.`);
};
