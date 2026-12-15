import { chromium } from 'playwright';
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on('pageerror', e => console.log('pageerror', e.message));
await page.goto('http://localhost:5179/');
await page.waitForFunction(() => window.__of && window.__of.state.trades.length > 0, null, { timeout: 120000 });
await page.waitForTimeout(5000);
const info = await page.evaluate(() => {
  const { state, chart } = window.__of;
  const wrap = document.getElementById('chartwrap').getBoundingClientRect();
  const panes = chart.panes().map(p => { const r = p.getHTMLElement().getBoundingClientRect(); return { l: r.left - wrap.left, t: r.top - wrap.top, w: r.width, h: r.height }; });
  const c = document.getElementById('overlay');
  const ctx = c.getContext('2d');
  const d = ctx.getImageData(0, 0, c.width, c.height).data;
  let nz = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 0) nz++;
  const p = state.profile;
  return { panes, overlay: [c.width, c.height], nz, prof: p && { bins: p.bins.length, step: p.step, max: p.maxTotal, nodes: p.nodes }, showProfile: state.showProfile, bubbleThr: state.bubbleThr,
    big: state.trades.filter(t => t.price * t.qty >= state.bubbleThr).length, sigs: state.signals.slice(-5) };
});
console.log(JSON.stringify(info, null, 1));
await page.screenshot({ path: '/tmp/dbg.png' });
await browser.close();
