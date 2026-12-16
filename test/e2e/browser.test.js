'use strict';
// Real-browser tests (Chromium via Playwright) using a fake camera that streams a video of a truck QR code.
// Run with: npm run test:e2e   (requires a Chromium install; see README)
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const QRCode = require('qrcode');
const { chromium } = require('playwright-core');
const { fixture } = require('../helpers');
const { shiftFor } = require('../../src/util');

const T = 20000;
describe('browser end-to-end', { timeout: 240000 }, () => {
  let f, browser, tmp, errors = [];
  const count = () => f.db.prepare('SELECT COUNT(*) c FROM deliveries').get().c;
  async function until(fn, ms = 20000) { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 250)); } return false; }
  async function newPage(ctxOpts = {}, br = browser) {
    const ctx = await br.newContext({ baseURL: f.base, ...ctxOpts }); const page = await ctx.newPage();
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); }); page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    return { ctx, page };
  }
  async function login(page, user, pw = 'password-1234') { await page.goto('/'); await page.fill('input[name=username]', user); await page.fill('input[name=password]', pw); await page.click('button:has-text("Sign in")'); }

  before(async () => {
    f = await fixture(); tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qr-'));
    const png = path.join(tmp, 'qr.png'), y4m = path.join(tmp, 'qr.y4m');
    const buf = await QRCode.toBuffer(`https://fleet.lan/t/${f.token(f.truck.id)}`, { width: 420, margin: 4 });
    fs.writeFileSync(png, buf);
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-loop', '1', '-i', png, '-vf', 'pad=640:480:(ow-iw)/2:(oh-ih)/2:white', '-t', '3', '-r', '10', '-pix_fmt', 'yuv420p', y4m]);
    browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${y4m}`] });
    f.addUser('site2', 'site_user', f.locB.id);
  });
  after(async () => { if (browser) await browser.close(); f.close(); });

  test('site user: login, offline data prepared, scan with camera, confirm online, duplicate warning', async () => {
    const { page, ctx } = await newPage({ viewport: { width: 390, height: 780 } });
    await login(page, 'site1');
    await page.waitForSelector('text=Scan Truck QR Code', { timeout: T });
    await page.waitForSelector('text=Offline data last updated', { timeout: T });
    assert.ok(await page.locator('text=Site A').first().isVisible());
    await page.click('text=Scan Truck QR Code');
    await page.waitForSelector('h2:has-text("Confirm delivery")', { timeout: T });
    assert.ok(await page.locator('text=30000 litres').isVisible()); assert.ok(await page.locator('dd:has-text("T-100")').isVisible());
    const sh = shiftFor(new Date(), 'Asia/Kuwait');                                       // driver + shift are shown before confirming
    assert.equal(await page.locator('dt:text-is("Shift") + dd').innerText(), sh === 'morning' ? 'Morning shift' : 'Night shift');
    assert.equal(await page.locator('dt:text-is("Driver") + dd').innerText(), sh === 'morning' ? 'Ali Morning' : 'Omar Night');
    assert.equal(await page.locator('text=Recent delivery:').count(), 0);
    await page.click('button:has-text("Confirm Delivery")');
    await page.waitForSelector('h2:has-text("Delivery confirmed")', { timeout: T });
    assert.equal(count(), 1); assert.equal(f.db.prepare('SELECT quantity_milli q FROM deliveries').get().q, 30000000);
    assert.match(await page.locator('.card.center p').first().innerText(), /driver: (Ali Morning|Omar Night)/);
    assert.equal(f.db.prepare('SELECT driver_name_snapshot n FROM deliveries').get().n, sh === 'morning' ? 'Ali Morning' : 'Omar Night');
    await page.click('button:has-text("Scan next truck")');
    await page.waitForSelector('h2:has-text("Confirm delivery")', { timeout: T });
    assert.ok(await page.locator('text=Recent delivery:').isVisible());             // 5-minute warning
    await page.click('button:has-text("Confirm Delivery")');                         // legitimate repeat trip is allowed
    await page.waitForSelector('h2:has-text("Delivery confirmed")', { timeout: T });
    assert.equal(count(), 2);
    for (const tab of ['Recent Deliveries', 'Synchronization', 'Account', 'Confirm Delivery']) {
      await page.click(`nav.bottom button:has-text("${tab}")`); await page.waitForTimeout(300);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `horizontal overflow on ${tab}`);
    }
    await page.click('nav.bottom button:has-text("Recent Deliveries")');                  // date and time are separate columns
    await page.waitForSelector('th:text-is("Date")'); assert.ok(await page.locator('th:text-is("Time")').isVisible());
    assert.match(await page.locator('td[data-label="Date"]').first().innerText(), /^\d{4}-\d{2}-\d{2}$/); assert.match(await page.locator('td[data-label="Time"]').first().innerText(), /^\d{2}:\d{2}$/);
    await ctx.close();
  });

  test('offline: capture while server unreachable, survives reload, then syncs once; no duplicates on repeated sync', async () => {
    const base = count();
    const { page, ctx } = await newPage();
    await login(page, 'site1');
    await page.waitForSelector('text=Offline data last updated', { timeout: T });
    await page.evaluate(() => navigator.serviceWorker.ready); await page.waitForTimeout(800);
    await ctx.setOffline(true);
    await page.click('text=Scan Truck QR Code');
    await page.waitForSelector('h2:has-text("Confirm delivery")', { timeout: T });
    assert.ok(await page.locator('text=You are offline').isVisible());
    await page.click('button:has-text("Confirm Delivery")');
    await page.waitForSelector('h2:has-text("Saved on this device")', { timeout: T });
    assert.ok(await page.locator('text=awaiting synchronization').isVisible());
    assert.equal(await page.locator('h2:has-text("Delivery confirmed")').count(), 0);   // never claims server confirmation
    assert.equal(count(), base);
    await page.reload();                                                                // offline reload served by service worker + cached identity
    await page.waitForSelector('text=Scan Truck QR Code', { timeout: T });
    await page.click('nav.bottom button:has-text("Synchronization")');
    await page.waitForSelector('dd:text-is("1")', { timeout: T }); assert.equal(count(), base);
    await ctx.setOffline(false);
    assert.ok(await until(() => count() === base + 1, 30000), 'record should sync after reconnect');
    const row = f.db.prepare("SELECT * FROM deliveries WHERE origin='offline'").get();
    assert.equal(row.quantity_milli, 30000000); assert.ok(row.client_recorded_at_utc && row.server_received_at_utc);
    await page.reload(); await page.waitForSelector('text=Scan Truck QR Code', { timeout: T });
    await page.click('nav.bottom button:has-text("Synchronization")'); await page.click('button:has-text("Sync now")'); await page.waitForTimeout(1500);
    assert.equal(count(), base + 1);
    await ctx.close();
  });

  test('shared device: pending records of one user are hidden from and not sent by another user', async () => {
    const base = count();
    const { page, ctx } = await newPage();
    await login(page, 'site1'); await page.waitForSelector('text=Offline data last updated', { timeout: T });
    await page.evaluate(() => navigator.serviceWorker.ready); await page.waitForTimeout(800);
    await ctx.setOffline(true);
    await page.click('text=Scan Truck QR Code'); await page.waitForSelector('h2:has-text("Confirm delivery")', { timeout: T });
    await page.click('button:has-text("Confirm Delivery")'); await page.waitForSelector('h2:has-text("Saved on this device")', { timeout: T });
    await page.click('nav.bottom button:has-text("Account")'); await page.click('button:has-text("Sign out")');
    await page.waitForSelector('text=Unsynced deliveries'); await page.click('dialog button:has-text("Sign out")');
    await page.waitForSelector('button:has-text("Sign in")');
    await ctx.setOffline(false);
    await page.fill('input[name=username]', 'site2'); await page.fill('input[name=password]', 'password-1234'); await page.click('button:has-text("Sign in")');
    await page.waitForSelector('text=Scan Truck QR Code', { timeout: T }).catch(async (e) => { console.log('DEBUG PAGE:', (await page.innerText('body')).slice(0, 400)); throw e; });
    await page.click('nav.bottom button:has-text("Synchronization")'); await page.waitForTimeout(2500);
    assert.equal(count(), base);                                                       // site1's record was not submitted by site2
    assert.equal(await page.locator('text=Waiting to sync').count(), 0);
    await page.click('nav.bottom button:has-text("Account")'); await page.click('button:has-text("Sign out")'); await page.waitForSelector('button:has-text("Sign in")');
    await page.fill('input[name=username]', 'site1'); await page.fill('input[name=password]', 'password-1234'); await page.click('button:has-text("Sign in")');
    assert.ok(await until(() => count() === base + 1, 30000), 'site1 record syncs after site1 signs back in');
    await ctx.close();
  });

  test('camera permission denied shows a clear message and a way back', async () => {
    const plain = await chromium.launch(); 
    try {
      const { page, ctx } = await newPage({}, plain);
      await login(page, 'site1'); await page.waitForSelector('text=Scan Truck QR Code', { timeout: T });
      await page.click('text=Scan Truck QR Code');
      await page.waitForSelector('.alert', { timeout: T });
      assert.match(await page.locator('.alert').first().innerText(), /camera/i);
      await page.click('button:has-text("Cancel")'); await page.waitForSelector('text=Scan Truck QR Code');
      await ctx.close();
    } finally { await plain.close(); }
  });

  test('administrator UI: dashboard, truck+QR, deliveries edit/delete, reports, settings, user management', async () => {
    const { page, ctx } = await newPage({ viewport: { width: 1280, height: 800 } });
    await login(page, 'admin');
    await page.waitForSelector('text=Deliveries today', { timeout: T });
    await page.click('.admin-nav a:has-text("Trucks")'); await page.waitForSelector('td:has-text("T-100")');
    await page.click('button:has-text("Add truck")');
    await page.fill('dialog input[name=truck_code]', 'T-300'); await page.fill('dialog input[name=capacity]', '8.5'); await page.click('dialog button:has-text("Save")');
    await page.waitForSelector('td:has-text("T-300")');
    await page.locator('tr:has-text("T-300") button:text-is("QR")').click();
    await page.waitForSelector('dialog img.qr');
    assert.ok(await page.evaluate(() => document.querySelector('dialog img.qr').complete && document.querySelector('dialog img.qr').naturalWidth > 100));
    await page.click('dialog button:has-text("Close")');
    await page.click('.admin-nav a:has-text("Drivers")'); await page.waitForSelector('td:has-text("Ali Morning")');   // add a driver, then assign them to a truck
    await page.click('button:has-text("Add driver")'); await page.fill('dialog input[name=name]', 'Salem'); await page.selectOption('dialog select[name=shift]', 'night'); await page.click('dialog button:has-text("Save")');
    await page.waitForSelector('tr:has-text("Salem") td:has-text("Night")');
    await page.click('.admin-nav a:has-text("Trucks")'); await page.waitForSelector('td:has-text("T-300")');
    await page.locator('tr:has-text("T-300") button:text-is("Edit")').click(); await page.selectOption('dialog select[name=night_driver_id]', { label: 'Salem' }); await page.click('dialog button:has-text("Save")');
    await page.waitForSelector('tr:has-text("T-300") td:has-text("Salem")');
    await page.click('.admin-nav a:has-text("Drivers")'); await page.waitForSelector('tr:has-text("Salem") td:has-text("T-300")');
    await page.click('.admin-nav a:has-text("Deliveries")'); await page.waitForSelector('td:has-text("T-100")');
    await page.waitForSelector('th:text-is("Date")');   // only the Deliveries table has a Date column (the Drivers page also has Shift)
    for (const h of ['Date', 'Time', 'Driver', 'Shift']) assert.ok(await page.locator(`th:text-is("${h}")`).first().isVisible(), `column ${h}`);
    assert.ok(await page.locator('td[data-label="Shift"]').first().innerText().then((t) => /Morning|Night/.test(t)));
    await page.locator('tr:has-text("T-100")').first().locator('button:has-text("Edit")').click();
    await page.fill('dialog input[name=quantity]', '29999.5'); await page.click('dialog button:has-text("Save correction")');
    await page.waitForSelector('td:has-text("29999.5 litres")'); await page.waitForSelector('.chip:has-text("Corrected")');
    await page.locator('tr:has-text("29999.5")').locator('button:has-text("Details")').click(); await page.waitForSelector('dialog code'); await page.click('dialog button:has-text("Close")');
    const before = count();
    await page.locator('tr:has-text("T-100")').first().locator('button:has-text("Delete")').click(); await page.click('dialog button:has-text("Delete")');
    await page.waitForTimeout(800); assert.equal(f.db.prepare('SELECT COUNT(*) c FROM deliveries WHERE is_deleted=0').get().c, before - 1);
    await page.click('.admin-nav a:has-text("Reports")'); await page.waitForSelector('th:has-text("Total quantity")');
    await page.click('.admin-nav a:has-text("Users")'); await page.waitForSelector('td:has-text("site1")');
    await page.click('.admin-nav a:has-text("Settings")'); await page.waitForSelector('text=Audit trail'); await page.fill('#dupwin', '7'); await page.click('button:has-text("Save")'); await page.waitForSelector('text=Saved.');
    assert.equal(f.svc.windowMinutes(), 7);
    await ctx.close();
  });

  test('multiple locations: admin ticks a second location; the site user picks where they are before confirming', async () => {
    const adm = await newPage(); await login(adm.page, 'admin');
    await adm.page.click('.admin-nav a:has-text("Users")');
    await adm.page.locator('tr:has-text("site2")').locator('button:has-text("Edit")').click();
    assert.ok(await adm.page.locator('dialog label.check:has-text("Site B") input').isChecked());
    await adm.page.locator('dialog label.check:has-text("Site A") input').check();
    await adm.page.click('dialog button:has-text("Save")');
    await adm.page.waitForSelector('td:has-text("Site A, Site B")', { timeout: T });
    await adm.ctx.close();

    const { page, ctx } = await newPage({ viewport: { width: 390, height: 780 } });
    await login(page, 'site2'); await page.waitForSelector('text=Scan Truck QR Code', { timeout: T });
    assert.ok(await page.locator('text=Your delivery locations').isVisible());
    await page.click('text=Scan Truck QR Code');
    await page.waitForSelector('h2:has-text("Where are you?")', { timeout: T });
    await page.click('.locpick button:has-text("Site A")');
    await page.waitForSelector('h2:has-text("Confirm delivery")', { timeout: T });
    assert.equal(await page.locator('dt:text-is("Location") + dd').innerText(), 'Site A');
    await page.click('button:has-text("Change location")');                          // change of mind before confirming
    await page.waitForSelector('.locpick button.last:has-text("Site A")', { timeout: T });   // last used is highlighted
    await page.click('.locpick button:has-text("Site B")');
    await page.waitForSelector('h2:has-text("Confirm delivery")', { timeout: T });
    assert.equal(await page.locator('dt:text-is("Location") + dd').innerText(), 'Site B');
    const uid2 = f.db.prepare("SELECT id FROM users WHERE username='site2'").get().id;
    await page.click('button:has-text("Confirm Delivery")');
    await page.waitForSelector('h2:has-text("Delivery confirmed")', { timeout: T });
    const row = f.db.prepare('SELECT location_id FROM deliveries WHERE confirmed_by_user_id=? ORDER BY id DESC').get(uid2);
    assert.equal(row.location_id, f.locB.id);
    await ctx.close();
  });

  test('UI never renders stray "null"/"undefined" text', async () => {
    const { page, ctx } = await newPage();
    await login(page, 'site1'); await page.waitForSelector('text=Scan Truck QR Code', { timeout: T });
    for (const tab of ['Synchronization', 'Recent Deliveries', 'Account', 'Confirm Delivery']) { await page.click(`nav.bottom button:has-text("${tab}")`); await page.waitForTimeout(400); const t = await page.innerText('body'); assert.ok(!/\bnull\b|undefined/.test(t), `stray text on ${tab}`); }
    await ctx.close();
  });

  test('no JavaScript errors or CSP violations were logged in any browser session', () => {
    const real = errors.filter((e) => !/Failed to load resource|net::ERR|NotAllowed|Permission denied|Failed to fetch/i.test(e));
    assert.deepEqual(real, []);
  });
});
