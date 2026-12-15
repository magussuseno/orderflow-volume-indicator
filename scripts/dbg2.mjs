import { chromium } from 'playwright';
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto('http://localhost:5179/');
await page.waitForFunction(() => window.__of && window.__of.state.trades.length > 0, null, { timeout: 120000 });
await page.waitForTimeout(4000);
console.log(await page.evaluate(() => {
  const c = document.getElementById('overlay');
  const r = c.getBoundingClientRect();
  const pts = [[1300, 300], [1350, 300], [700, 300]];
  const px = pts.map(([x, y]) => { const top = document.elementFromPoint(x, y + r.top); return [x, y, top.id, top.parentElement.className]; });
  const ctx = c.getContext('2d');
  const row = [];
  for (let x = 1200; x < 1440; x += 10) { let s = 0; for (let y = 150; y < 500; y += 5) s += ctx.getImageData(x, y, 1, 1).data[3]; row.push(x + ':' + s); }
  return JSON.stringify({ px, row });
}));
await page.screenshot({ path: '/tmp/dbg.png' });
await browser.close();
