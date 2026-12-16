'use strict';
const app = document.getElementById('app');
FD.mount = (...nodes) => FD.clear(app).append(...nodes);
let deepToken = null;

FD.loginView = (message) => {
  Site.stopBackground && Site.stopBackground();
  const err = h('div'); if (message) err.append(FD.alert(message, 'warn'));
  const u = h('input', { name: 'username', autocomplete: 'username', required: true, autocapitalize: 'none' }), p = h('input', { name: 'password', type: 'password', autocomplete: 'current-password', required: true });
  const btn = h('button', { class: 'btn primary big', type: 'submit' }, 'Sign in');
  FD.mount(h('main', { class: 'login' }, h('form', { class: 'card form', onsubmit: async (e) => {
    e.preventDefault(); btn.disabled = true; FD.clear(err);
    try { const r = await FD.api('POST', '/api/login', { username: u.value.trim(), password: p.value }); await FD.afterLogin(r); }
    catch (x) { err.append(FD.alert(x.network ? 'Cannot reach the server. Sign-in requires a connection.' : x.message)); btn.disabled = false; }
  } }, h('h1', {}, 'Fleet Delivery'), h('p', { class: 'muted' }, 'Sign in to continue'), err, h('label', {}, h('span', {}, 'Username'), u), h('label', {}, h('span', {}, 'Password'), p), btn)));
};
FD.afterLogin = async (r) => {
  FD.csrf = r.csrf; FD.me = r.user; FD.settings = r.settings;
  await FD.idb.set('me', { user: r.user, settings: r.settings }).catch(() => {});
  FD.route();
};
FD.onAuthLost = (() => { let busy = false; return () => { if (busy) return; busy = true; setTimeout(() => { busy = false; }, 1000); FD.loginView('Your session has expired. Please sign in again. Records saved on this device are kept and will synchronize.'); }; })();

FD.logout = async () => {
  const doLogout = async () => {
    if (FD.stopScanner) FD.stopScanner();
    try { await FD.api('POST', '/api/logout', {}); } catch { /* offline: cookie cleared on next login */ }
    if (FD.me) {   // clear cached reference data and synced copies; unsynced records are preserved on purpose
      const id = FD.me.id; await FD.idb.del('ref:' + id).catch(() => {}); await FD.idb.del('recent:' + id).catch(() => {});
      for (const r of await FD.idb.forUser(id).catch(() => [])) if (r.status === 'synced') await FD.idb.remove(r.client_record_id);
    }
    await FD.idb.del('me').catch(() => {}); FD.csrf = null; FD.me = null; Site.current = 'home'; FD.loginView();
  };
  const pending = FD.me && FD.me.role === 'site_user' ? (await Site.queue()).filter((r) => r.status === 'pending').length : 0;
  if (pending) FD.confirmBox('Unsynced deliveries', `${pending} delivery record(s) have not been sent to the server. They stay on this device and will sync the next time you sign in as ${FD.me.username} with a connection. Sign out anyway?`, 'Sign out', doLogout);
  else doLogout();
};
FD.passwordDialog = () => FD.modal('Change password', [{ name: 'current_password', label: 'Current password', type: 'password', required: true }, { name: 'new_password', label: 'New password (min 10 characters)', type: 'password', required: true }],
  async (v) => { await FD.api('POST', '/api/account/password', v); });

// ----- site shell -----
FD.renderSite = async (name, arg) => {
  if (FD.stopScanner) { FD.stopScanner(); FD.stopScanner = null; }
  const box = h('main', { class: 'content' });
  const tabs = [['home', 'Confirm Delivery'], ['recent', 'Recent Deliveries'], ['sync', 'Synchronization'], ['account', 'Account']];
  const active = name === 'scan' || name === 'pickloc' || name === 'confirm' || name === 'result' ? 'home' : name;
  FD.mount(h('header', { class: 'top' }, h('strong', {}, 'Fleet Delivery'), h('span', { class: 'muted' }, Site.locationNames())), Site.statusEl, box,
    h('nav', { class: 'bottom', 'aria-label': 'Main' }, tabs.map(([k, l]) => h('button', { class: k === active ? 'on' : '', 'aria-current': k === active ? 'page' : null, onclick: () => Site.go(k) }, l))));
  try { await Site.views[name](box, arg); } catch (e) { box.append(FD.alert(e.message)); }
  Site.renderStatus();
};

// ----- admin shell -----
const ADMIN_PAGES = [['dashboard', 'Dashboard'], ['deliveries', 'Deliveries'], ['trips', 'Trips'], ['trucks', 'Trucks'], ['drivers', 'Drivers'], ['routes', 'Routes'], ['locations', 'Locations'], ['users', 'Users'], ['materials', 'Materials'], ['reports', 'Reports'], ['settings', 'Settings']];
FD.route = async () => {
  if (!FD.me) return FD.loginView();
  if (FD.me.role === 'site_user') {
    Site.startBackground();
    if (deepToken) { const t = deepToken; deepToken = null; return Site.afterScan(t); }
    return Site.go(['recent', 'sync', 'account'].includes(Site.current) ? Site.current : 'home');
  }
  const page = ADMIN_PAGES.find(([k]) => k === location.hash.slice(1)) ? location.hash.slice(1) : 'dashboard';
  const box = h('main', { class: 'content' });
  FD.mount(h('header', { class: 'top' }, h('strong', {}, 'Fleet Delivery – Admin'), h('span', { class: 'row' }, h('span', { class: 'muted' }, FD.me.name), h('button', { class: 'btn small', onclick: () => FD.passwordDialog() }, 'Password'), h('button', { class: 'btn small', onclick: () => FD.logout() }, 'Sign out'))),
    h('nav', { class: 'admin-nav', 'aria-label': 'Main' }, ADMIN_PAGES.map(([k, l]) => h('a', { href: '#' + k, class: k === page ? 'on' : '', 'aria-current': k === page ? 'page' : null }, l))), box);
  try { await Admin.views[page](box); } catch (e) { box.append(FD.alert(e.message)); }
};
window.addEventListener('hashchange', () => { if (FD.me && FD.me.role === 'admin') FD.route(); });

(async function boot() {
  if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('/sw.js').catch(() => {});
  const m = location.pathname.match(/^\/t\/([A-Za-z0-9_-]{16,100})$/);
  if (m) { deepToken = m[1]; history.replaceState(null, '', '/'); }   // keep the token out of the address bar/history
  try {
    const r = await FD.api('GET', '/api/me'); FD.csrf = r.csrf; FD.me = r.user; FD.settings = r.settings;
    await FD.idb.set('me', { user: r.user, settings: r.settings }).catch(() => {});
    if (deepToken && FD.me.role === 'admin') { deepToken = null; }
    FD.route();
  } catch (e) {
    if (e.network) {   // server unreachable: continue offline using the cached identity (site users only)
      const cached = await FD.idb.get('me').catch(() => null);
      if (cached && cached.user.role === 'site_user') { FD.me = cached.user; FD.settings = cached.settings; return FD.route(); }
      return FD.mount(h('main', { class: 'login' }, h('div', { class: 'card' }, h('h1', {}, 'Cannot reach the server'), FD.alert('Check that you are connected to the site network and that the server PC is on, then reload.', 'warn'), h('button', { class: 'btn primary big', onclick: () => location.reload() }, 'Retry'))));
    }
    FD.loginView();
  }
})();
