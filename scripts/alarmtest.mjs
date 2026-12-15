import { chromium } from 'playwright';
const url = process.argv[2] || 'http://localhost:5179/';
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, permissions: ['notifications'] });
const page = await ctx.newPage();
const errs = []; page.on('pageerror', e => errs.push(e.message));
await page.addInitScript(() => {
  window.__osc = 0;
  const orig = AudioContext.prototype.createOscillator;
  AudioContext.prototype.createOscillator = function () { window.__osc++; return orig.call(this); };
  window.__notif = [];
  const N = window.Notification;
  window.Notification = function (t, o) { window.__notif.push(t + ' | ' + (o && o.body)); return new N(t, o); };
  window.Notification.requestPermission = N.requestPermission.bind(N);
  Object.defineProperty(window.Notification, 'permission', { get: () => N.permission });
});
await page.goto(url);
await page.waitForFunction(() => window.__of && window.__of.state.trades.length > 0, null, { timeout: 120000 });
await page.click('#soundBtn'); // enable alarm
console.log('btn', await page.textContent('#soundBtn'), 'on', await page.isChecked('#alOn'));
await page.click('#alNotif');
await page.waitForTimeout(500);
console.log('notif status:', await page.textContent('#alStatus'));
await page.click('#alTest');
await page.waitForTimeout(3000);
console.log('test ringing', await page.evaluate(() => window.__alarm.ringing), 'banner visible', await page.isVisible('#alarmBanner'), 'osc', await page.evaluate(() => window.__osc), 'title', await page.title());
await page.screenshot({ path: '/tmp/alarm1.png' });
await page.click('#alarmStop');
const oscAfterStop = await page.evaluate(() => window.__osc);
await page.waitForTimeout(2500);
console.log('after stop ringing', await page.evaluate(() => window.__alarm.ringing), 'osc grew after stop?', (await page.evaluate(() => window.__osc)) > oscAfterStop);
// synthetic live signals
const r1 = await page.evaluate(() => { const a = window.__alarm; a.onSignal({ type: 'POSITIVE_DELTA', text: 'POSITIVE DELTA', detail: 'uji', bullish: true, time: 0, price: 0 }, 44000); return a.ringing; });
console.log('positive delta (default off) rings?', r1);
const r2 = await page.evaluate(() => { const a = window.__alarm; a.onSignal({ type: 'ABSORPTION_BUY', text: 'ABSORPTION AT HVN', detail: 'uji absorpsi', bullish: true, time: 0, price: 0 }, 44123.45); return [a.ringing, document.getElementById('alarmText').textContent]; });
console.log('absorption rings?', JSON.stringify(r2));
await page.evaluate(() => window.__alarm.stop());
const r3 = await page.evaluate(() => { const a = window.__alarm; a.onSignal({ type: 'ABSORPTION_BUY', text: 'ABSORPTION AT HVN', detail: 'ulang', bullish: true, time: 0, price: 0 }, 44123.45); return a.ringing; });
console.log('absorption repeat within cooldown rings?', r3);
const r4 = await page.evaluate(() => { const a = window.__alarm; a.onSignal({ type: 'ABSORPTION_SELL', text: 'ABSORPTION AT HVN', detail: 'sisi lain', bullish: false, time: 0, price: 0 }, 44100); return a.ringing; });
console.log('absorption sell (separate type) rings?', r4);
await page.evaluate(() => window.__alarm.stop());
console.log('notifications', JSON.stringify(await page.evaluate(() => window.__notif)));
// persistence
await page.reload();
await page.waitForTimeout(1500);
console.log('after reload alarm on?', await page.isChecked('#alOn'));
console.log('errors', errs);
await browser.close();
