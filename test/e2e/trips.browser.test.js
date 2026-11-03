'use strict';
// Real-browser trip tests (Chromium + fake camera streaming the QR of a route truck).
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const QRCode = require('qrcode');
const { chromium } = require('playwright-core');
const { fixture } = require('../helpers');

const T = 20000;
describe('trips in the browser', { timeout: 240000 }, () => {
  let f, browser, errors = [], token;
  const until = async (fn, ms = 25000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 250)); } return false; };
  async function newPage(opts = {}) {
    const ctx = await browser.newContext({ baseURL: f.base, ...opts }), page = await ctx.newPage();
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); }); page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    return { ctx, page };
  }
  const login = async (page, u) => { await page.goto('/'); await page.fill('input[name=username]', u); await page.fill('input[name=password]', 'password-1234'); await page.click('button:has-text("Sign in")'); };
  const runs = () => f.db.prepare('SELECT * FROM trip_runs ORDER BY id').all();
  const scans = () => f.db.prepare('SELECT * FROM trip_scans ORDER BY id').all();

  before(async () => {
    f = await fixture(); f.addUser('siteB', 'site_user', f.locB.id);
    const truck = (await f.a.req('POST', '/api/admin/trucks', { truck_code: 'T-TRIP', material_type_id: f.mat.id, capacity: '30000' })).data;
    token = f.token(truck.id);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qrt-')), png = path.join(tmp, 'qr.png'), y4m = path.join(tmp, 'qr.y4m');
    fs.writeFileSync(png, await QRCode.toBuffer(`https://fleet.lan/t/${token}`, { width: 420, margin: 4 }));
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-loop', '1', '-i', png, '-vf', 'pad=640:480:(ow-iw)/2:(oh-ih)/2:white', '-t', '3', '-r', '10', '-pix_fmt', 'yuv420p', y4m]);
    browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${y4m}`] });
  });
  after(async () => { if (browser) await browser.close(); f.close(); });

  test('admin builds a route in the editor and assigns the truck to it', async () => {
    const { page, ctx } = await newPage({ viewport: { width: 1280, height: 800 } });
    await login(page, 'admin'); await page.waitForSelector('text=Deliveries today', { timeout: T });
    await page.click('.admin-nav a:has-text("Routes")'); await page.waitForSelector('text=No routes yet');
    await page.click('button:has-text("Add route")');
    await page.fill('dialog label:has-text("Route name") input', 'UI Route');
    const s1 = page.locator('dialog .stop').nth(0), s2 = page.locator('dialog .stop').nth(1);
    await s1.locator('select').nth(0).selectOption({ label: 'Site A' }); await s2.locator('select').nth(0).selectOption({ label: 'Site B' });
    await s2.locator('select').nth(1).selectOption('entry'); await s2.locator('input[type=number]').nth(0).fill('30');          // first number box = max minutes since previous scan
    assert.ok(await s1.locator('input[type=number]').nth(0).isDisabled());                     // the first stop has no previous scan, so no max limit
    await page.click('dialog button:has-text("Save route")');
    await page.waitForSelector('td:has-text("UI Route")'); await page.waitForSelector('text=1. Site A – entry + exit'); await page.waitForSelector('text=2. Site B – entry only, max 30 min');
    await page.click('.admin-nav a:has-text("Trucks")'); await page.waitForSelector('tr:has-text("T-TRIP")');
    await page.locator('tr:has-text("T-TRIP") button:text-is("Edit")').click(); await page.selectOption('dialog select[name=route_id]', { label: 'UI Route' }); await page.click('dialog button:has-text("Save")');
    await page.waitForSelector('tr:has-text("T-TRIP") td:has-text("UI Route")');
    await page.click('.admin-nav a:has-text("Routes")'); await page.waitForSelector('tr:has-text("UI Route") td:has-text("T-TRIP")');
    await ctx.close();
  });

  test('two site users scan the truck at their stops; the system decides entry/exit; load counted once', async () => {
    const A = await newPage({ viewport: { width: 390, height: 780 } }), B = await newPage({ viewport: { width: 390, height: 780 } });
    await login(A.page, 'site1'); await A.page.waitForSelector('text=Scan Truck QR Code', { timeout: T });
    await login(B.page, 'siteB'); await B.page.waitForSelector('text=Scan Truck QR Code', { timeout: T });
    // B cannot go first
    await B.page.click('text=Scan Truck QR Code'); await B.page.waitForSelector('.alert', { timeout: T });
    assert.match(await B.page.locator('.alert').first().innerText(), /has not started.*Entry at stop 1 \(Site A\)/);
    await B.page.click('button:has-text("Scan another truck")'); await B.page.click('button:has-text("Cancel")').catch(() => {});
    // A: entry
    await A.page.click('text=Scan Truck QR Code'); await A.page.waitForSelector('h2:has-text("Confirm entry")', { timeout: T });
    assert.match(await A.page.locator('dt:text-is("Step") + dd').innerText(), /1 of 3: entry at stop 1 \(Site A\)/);
    await A.page.click('button:has-text("Confirm Entry")'); await A.page.waitForSelector('h2:has-text("Entry recorded")', { timeout: T });
    assert.equal(f.db.prepare('SELECT COUNT(*) c FROM deliveries WHERE trip_run_id IS NOT NULL').get().c, 0);   // nothing counted yet
    // A: exit
    await A.page.click('button:has-text("Scan next truck")'); await A.page.waitForSelector('h2:has-text("Confirm exit")', { timeout: T });
    assert.ok(await A.page.locator('dt:text-is("Since previous scan")').isVisible());
    await A.page.click('button:has-text("Confirm Exit")'); await A.page.waitForSelector('h2:has-text("Exit recorded")', { timeout: T });
    // B: arrival at the final stop records the delivery and completes the trip
    await B.page.click('nav.bottom button:has-text("Confirm Delivery")').catch(() => {});
    await B.page.click('text=Scan Truck QR Code'); await B.page.waitForSelector('h2:has-text("Confirm entry")', { timeout: T });
    assert.ok(await B.page.locator('text=records the delivery of the full load').isVisible());
    assert.match(await B.page.locator('dt:text-is("Step") + dd').innerText(), /3 of 3: entry at stop 2 \(Site B\)/);
    await B.page.click('button:has-text("Confirm Entry")'); await B.page.waitForSelector('h2:has-text("Entry recorded")', { timeout: T });
    assert.ok(await B.page.locator('text=counted once for the whole trip').isVisible()); assert.ok(await B.page.locator('text=Trip complete.').isVisible());
    assert.deepEqual(runs().map((r) => r.status), ['completed']); assert.equal(scans().length, 3);
    assert.equal(f.db.prepare('SELECT COUNT(*) c, SUM(quantity_milli) q FROM deliveries WHERE trip_run_id=1').get().q, 30000000);
    await A.page.click('nav.bottom button:has-text("Recent Deliveries")'); await A.page.waitForSelector('td:has-text("Entry – stop 1")');
    assert.ok(await A.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'no horizontal overflow');
    await A.ctx.close(); await B.ctx.close();
  });

  test('admin sees the trip, its per-step timing and the linked delivery', async () => {
    const { page, ctx } = await newPage({ viewport: { width: 1280, height: 800 } });
    await login(page, 'admin'); await page.waitForSelector('text=Deliveries today', { timeout: T });
    await page.click('.admin-nav a:has-text("Trips")'); await page.waitForSelector('th:text-is("Progress")'); await page.waitForSelector('td:has-text("T-TRIP")');
    assert.ok(await page.locator('tr:has-text("T-TRIP") .chip:has-text("Completed")').isVisible()); assert.ok(await page.locator('tr:has-text("T-TRIP") td:text-is("3 / 3")').isVisible());
    await page.locator('tr:has-text("T-TRIP") button:text-is("Details")').click(); await page.waitForSelector('dialog th:text-is("Since previous scan")');
    assert.ok(await page.locator('dialog .chip:has-text("Within limit")').first().isVisible()); assert.equal(await page.locator('dialog tbody tr').count(), 3);
    await page.click('dialog button:has-text("Close")');
    await page.click('.admin-nav a:has-text("Deliveries")'); await page.waitForSelector('.chip:has-text("Trip #1")');
    await ctx.close();
  });

  test('offline: a trip scan is saved on the phone and placed in the trip when it syncs', async () => {
    const { page, ctx } = await newPage();
    await login(page, 'site1'); await page.waitForSelector('text=Offline data last updated', { timeout: T });
    await page.evaluate(() => navigator.serviceWorker.ready); await page.waitForTimeout(800);
    const before = scans().length;
    await ctx.setOffline(true);
    await page.click('text=Scan Truck QR Code'); await page.waitForSelector('h2:has-text("Save trip scan")', { timeout: T });
    assert.ok(await page.locator('text=You are offline').isVisible());
    await page.click('button:has-text("Save scan")'); await page.waitForSelector('h2:has-text("Saved on this device")', { timeout: T });
    assert.ok(await page.locator('text=works out whether this is an entry or an exit').isVisible());
    assert.equal(scans().length, before);
    await ctx.setOffline(false);
    assert.ok(await until(() => scans().length === before + 1), 'offline trip scan should sync');
    const s = scans().at(-1); assert.equal(s.origin, 'offline'); assert.equal(s.kind, 'entry'); assert.equal(runs().at(-1).status, 'open');
    await ctx.close();
  });

  const closeOpenRun = async () => { const open = runs().find((r) => r.status === 'open'); if (open) await f.a.req('POST', `/api/admin/trips/${open.id}/close`, {}); };

  test('offline: entry and exit scanned while offline register in the right order when back online', async () => {
    await closeOpenRun();
    const { page, ctx } = await newPage();
    await login(page, 'site1'); await page.waitForSelector('text=Offline data last updated', { timeout: T });
    await page.evaluate(() => navigator.serviceWorker.ready); await page.waitForTimeout(800);
    const before = scans().length, rejectedBefore = f.db.prepare('SELECT COUNT(*) c FROM rejected_syncs').get().c;
    await ctx.setOffline(true);
    await page.click('text=Scan Truck QR Code'); await page.waitForSelector('h2:has-text("Save trip scan")', { timeout: T }); await page.click('button:has-text("Save scan")'); await page.waitForSelector('h2:has-text("Saved on this device")', { timeout: T });
    await page.waitForTimeout(1200);                                                          // the exit comes later than the entry
    await page.click('button:has-text("Scan next truck")'); await page.waitForSelector('h2:has-text("Save trip scan")', { timeout: T }); await page.click('button:has-text("Save scan")'); await page.waitForSelector('h2:has-text("Saved on this device")', { timeout: T });
    assert.equal(scans().length, before);
    await ctx.setOffline(false);
    assert.ok(await until(() => scans().length === before + 2), 'both offline scans should sync');
    const [first, second] = scans().slice(-2);
    assert.deepEqual([first.kind, second.kind], ['entry', 'exit']); assert.equal(first.run_id, second.run_id); assert.ok(first.scanned_at_utc < second.scanned_at_utc);
    assert.deepEqual([first.origin, second.origin], ['offline', 'offline']); assert.equal(f.db.prepare('SELECT COUNT(*) c FROM rejected_syncs').get().c, rejectedBefore);
    await ctx.close();
  });

  test('a minimum time between entry and exit: set in the route editor, enforced on the phone (even offline) and by the server', async () => {
    await closeOpenRun();
    const admin = await newPage({ viewport: { width: 1280, height: 800 } });
    await login(admin.page, 'admin'); await admin.page.waitForSelector('text=Deliveries today', { timeout: T });
    await admin.page.click('.admin-nav a:has-text("Routes")'); await admin.page.waitForSelector('td:has-text("UI Route")');
    await admin.page.locator('tr:has-text("UI Route") button:text-is("Edit")').click(); await admin.page.waitForSelector('dialog .stop');
    const s1 = admin.page.locator('dialog .stop').nth(0);
    await s1.locator('input[type=number]').nth(1).fill('5');
    await s1.locator('select').nth(1).selectOption('entry'); assert.ok(await s1.locator('input[type=number]').nth(1).isDisabled());   // needs both scans
    await s1.locator('select').nth(1).selectOption('both'); await s1.locator('input[type=number]').nth(1).fill('5');
    await admin.page.click('dialog button:has-text("Save route")');
    await admin.page.waitForSelector('text=min 5 min between entry and exit'); await admin.ctx.close();
    const { page, ctx } = await newPage();
    await login(page, 'site1'); await page.waitForSelector('text=Offline data last updated', { timeout: T });
    await page.evaluate(() => navigator.serviceWorker.ready); await page.waitForTimeout(800);
    const before = scans().length;
    await ctx.setOffline(true);
    await page.click('text=Scan Truck QR Code'); await page.waitForSelector('h2:has-text("Save trip scan")', { timeout: T });
    assert.ok(await page.locator('text=Minimum time between entry and exit at this stop: 5 min').isVisible());
    await page.click('button:has-text("Save scan")'); await page.waitForSelector('h2:has-text("Saved on this device")', { timeout: T });
    await page.click('button:has-text("Scan next truck")'); await page.waitForSelector('.alert', { timeout: T });                   // second scan straight away
    assert.match(await page.locator('.alert').first().innerText(), /Too soon.*5 min.*entry and exit/);
    await ctx.setOffline(false);
    assert.ok(await until(() => scans().length === before + 1), 'only the entry is recorded');
    assert.equal(scans().at(-1).kind, 'entry');
    await page.goto('/'); await page.waitForSelector('text=Scan Truck QR Code', { timeout: T });                                 // online: the server refuses it too
    await page.click('text=Scan Truck QR Code'); await page.waitForSelector('.alert', { timeout: T });
    assert.match(await page.locator('.alert').first().innerText(), /Too soon.*entry and exit/); assert.equal(scans().length, before + 1);
    await ctx.close();
  });

  test('no JavaScript errors or CSP violations in any trip session', () => {
    assert.deepEqual(errors.filter((e) => !/Failed to load resource|net::ERR|NotAllowed|Permission denied|Failed to fetch/i.test(e)), []);
  });
});
