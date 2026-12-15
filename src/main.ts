import {
  createChart, CandlestickSeries, HistogramSeries, ColorType, CrosshairMode,
  type IChartApi, type ISeriesApi, type UTCTimestamp, type Time,
} from 'lightweight-charts';
import {
  Trade, Bar, Profile, ProfileNode, Signal, aggregateBars, buildProfile, detectNodes, niceStep,
  bubbleThreshold, notional, median, deltaSignals, detectAbsorption, formatCompact, barStart,
} from './core';
import { backfill, symbolExists, TradeStream, Status } from './feed';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const TF_LABEL: Record<number, string> = { 30: '30d', 60: '1m', 300: '5m' };
const MAX_TRADES = 300_000;

interface ChartSignal extends Signal { barTime: number }

const state = {
  symbol: 'BTCUSDT',
  tf: 30,
  trades: [] as Trade[],
  lastId: -1,
  bars: [] as Bar[],
  profile: null as Profile | null,
  nodes: [] as ProfileNode[],
  signals: [] as ChartSignal[],
  topPct: 0.1,
  usdMin: 0,
  bubbleThr: Infinity,
  profRange: 'visible' as 'visible' | 'session',
  showBubbles: true, showProfile: true, showSignals: true,
  sound: false,
  stream: null as TradeStream | null,
  loadToken: 0,
  liveCount: 0,
  dirty: true,
  profileDirty: true,
  lastClosedBar: -1,
  lastAbsorptionAt: 0,
};

// ---------- chart ----------
const timeFmt = new Intl.DateTimeFormat('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hour12: false });
const timeFmtS = new Intl.DateTimeFormat('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const fmtT = (t: number) => timeFmt.format(new Date(t * 1000)).replace('.', ':');
const fmtTS = (t: number) => timeFmtS.format(new Date(t * 1000)).replace(/\./g, ':');

const chart: IChartApi = createChart($('chart'), {
  layout: { background: { type: ColorType.Solid, color: '#0b0f14' }, textColor: '#9aa7b5', fontSize: 11, panes: { separatorColor: '#1f2a38' } },
  grid: { vertLines: { color: '#141c27' }, horzLines: { color: '#141c27' } },
  rightPriceScale: { borderColor: '#1f2a38', minimumWidth: 70 },
  timeScale: { borderColor: '#1f2a38', timeVisible: true, secondsVisible: true, rightOffset: 6, barSpacing: 9,
    tickMarkFormatter: (t: Time) => fmtT(t as number) },
  localization: { timeFormatter: (t: Time) => fmtTS(t as number) + ' WIB', locale: 'id-ID' },
  crosshair: { mode: CrosshairMode.Normal },
  autoSize: true,
});
const candles: ISeriesApi<'Candlestick'> = chart.addSeries(CandlestickSeries, {
  upColor: '#22c55e', downColor: '#ef4444', wickUpColor: '#22c55e', wickDownColor: '#ef4444', borderVisible: false,
  priceLineColor: '#94a3b8',
});
chart.addPane();
const panes = chart.panes();
panes[0].setStretchFactor(3);
panes[1].setStretchFactor(1.15);
const cvdSeries: ISeriesApi<'Candlestick'> = chart.addSeries(CandlestickSeries, {
  upColor: '#22c55e', downColor: '#ef4444', wickUpColor: '#22c55e', wickDownColor: '#ef4444', borderVisible: false,
  priceFormat: { type: 'custom', formatter: (v: number) => formatCompact(v), minMove: 0.0001 },
  priceLineVisible: true,
}, 1);
// invisible histogram to reserve nothing; CVD zero line
cvdSeries.createPriceLine({ price: 0, color: '#334155', lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: '' });
void HistogramSeries;

const wrap = $('chartwrap');
const overlay = $<HTMLCanvasElement>('overlay');
const ctx = overlay.getContext('2d')!;

function paneRect(i: number) {
  const el = chart.panes()[i]?.getHTMLElement();
  if (!el) return null;
  const a = el.getBoundingClientRect(), b = wrap.getBoundingClientRect();
  return { left: a.left - b.left, top: a.top - b.top, width: a.width, height: a.height };
}

// x coordinate for an arbitrary timestamp: interpolate within its bar
function xForTime(ms: number): number | null {
  const ts = chart.timeScale();
  const bt = barStart(ms, state.tf);
  const x0 = ts.timeToCoordinate(bt as UTCTimestamp);
  if (x0 === null) return null;
  const frac = (ms / 1000 - bt) / state.tf;
  const x1 = ts.timeToCoordinate((bt + state.tf) as UTCTimestamp);
  const spacing = ts.options().barSpacing;
  const dx = x1 !== null ? (x1 - x0) : spacing;
  return x0 + (frac - 0.5) * dx;
}

function priceDecimals(p: number) { return p >= 1000 ? 2 : p >= 10 ? 3 : p >= 0.1 ? 5 : 8; }

// ---------- profile ----------
function visibleTrades(): Trade[] {
  const tr = state.trades;
  if (!tr.length) return tr;
  if (state.profRange === 'session') return tr;
  const lr = chart.timeScale().getVisibleLogicalRange();
  if (!lr || !state.bars.length) return tr;
  const i0 = Math.max(0, Math.floor(lr.from));
  const i1 = Math.min(state.bars.length - 1, Math.ceil(lr.to));
  if (i0 > i1) return tr;
  const t0 = state.bars[i0].time * 1000;
  const t1 = (state.bars[i1].time + state.tf) * 1000;
  // binary search
  let lo = 0, hi = tr.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (tr[m].time < t0) lo = m + 1; else hi = m; }
  let lo2 = lo, hi2 = tr.length;
  while (lo2 < hi2) { const m = (lo2 + hi2) >> 1; if (tr[m].time < t1) lo2 = m + 1; else hi2 = m; }
  const sub = tr.slice(lo, lo2);
  return sub.length > 10 ? sub : tr;
}

function recomputeProfile() {
  const tr = visibleTrades();
  if (tr.length < 2) { state.profile = null; state.nodes = []; return; }
  let lo = Infinity, hi = -Infinity;
  for (const t of tr) { if (t.price < lo) lo = t.price; if (t.price > hi) hi = t.price; }
  const step = niceStep(Math.max(hi - lo, hi * 1e-5), 60);
  const p = buildProfile(tr, step);
  p.nodes = detectNodes(p);
  state.profile = p;
  state.nodes = p.nodes;
  state.profileDirty = false;
  renderNodes();
}

// ---------- drawing ----------
function draw() {
  const dpr = window.devicePixelRatio || 1;
  const W = wrap.clientWidth, H = wrap.clientHeight;
  if (overlay.width !== Math.round(W * dpr) || overlay.height !== Math.round(H * dpr)) {
    overlay.width = Math.round(W * dpr); overlay.height = Math.round(H * dpr);
    overlay.style.width = W + 'px'; overlay.style.height = H + 'px';
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const pr = paneRect(0);
  if (!pr || !state.bars.length) return;
  const plotW = pr.width - chart.priceScale('right').width(); // pane element includes the price axis
  const last = state.trades[state.trades.length - 1];
  const cur = last ? last.price : state.bars[state.bars.length - 1].close;
  const y = (p: number) => { const c = candles.priceToCoordinate(p); return c === null ? null : pr.top + c; };

  // CVD title
  const cr = paneRect(1);
  if (cr) {
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillStyle = '#9aa7b5';
    ctx.fillText('CVD – Cumulative Volume Delta (candle per bar, ' + (state.symbol.replace('USDT', '')) + ')', cr.left + 8, cr.top + 14);
  }

  ctx.save();
  ctx.beginPath(); ctx.rect(pr.left, pr.top, pr.width, pr.height); ctx.clip();

  // HVN / POC bands
  if (state.showProfile && state.profile) {
    const p = state.profile;
    for (const nd of state.nodes) {
      const y1 = y(nd.high), y2 = y(nd.low);
      if (y1 === null || y2 === null) continue;
      const top = Math.min(y1, y2), h = Math.max(3, Math.abs(y2 - y1));
      ctx.fillStyle = nd.isPoc ? 'rgba(250,204,21,0.13)' : 'rgba(56,189,248,0.10)';
      ctx.fillRect(pr.left, top, plotW, h);
      ctx.strokeStyle = nd.isPoc ? 'rgba(250,204,21,0.55)' : 'rgba(56,189,248,0.35)';
      ctx.setLineDash([4, 4]); ctx.lineWidth = 1;
      const ym = y(nd.price);
      if (ym !== null) { ctx.beginPath(); ctx.moveTo(pr.left, ym); ctx.lineTo(pr.left + plotW, ym); ctx.stroke(); }
      ctx.setLineDash([]);
      // label
      const label = (nd.isPoc ? 'POC ' : 'HVN ') + nd.pctOfPoc.toFixed(0) + '% · beli ' + nd.buyShare.toFixed(0) + '%';
      ctx.font = 'bold 10px system-ui, sans-serif';
      const tw = ctx.measureText(label).width;
      const lx = pr.left + plotW * 0.42;
      const ly = (ym ?? top) - 3;
      ctx.fillStyle = 'rgba(11,15,20,0.65)';
      ctx.fillRect(lx - 3, ly - 10, tw + 6, 13);
      ctx.fillStyle = nd.isPoc ? '#fde68a' : '#bae6fd';
      ctx.fillText(label, lx, ly);
    }

    // profile histogram at right edge
    const maxW = Math.min(plotW * (window.innerWidth < 600 ? 0.26 : 0.2), 190);
    const maxTotal = p.maxTotal || 1;
    for (const b of p.bins) {
      if (b.total <= 0) continue;
      const y1 = y(b.high), y2 = y(b.low);
      if (y1 === null || y2 === null) continue;
      const top = Math.min(y1, y2);
      const h = Math.max(1, Math.abs(y2 - y1) - 0.5);
      if (top > pr.top + pr.height || top + h < pr.top) continue;
      const w = (b.total / maxTotal) * maxW;
      const above = b.mid > cur;
      const isPoc = b === p.bins[p.pocIndex];
      ctx.fillStyle = above ? 'rgba(239,68,68,0.55)' : 'rgba(34,197,94,0.55)';
      if (isPoc) ctx.fillStyle = above ? 'rgba(239,68,68,0.85)' : 'rgba(34,197,94,0.85)';
      ctx.fillRect(pr.left + plotW - w, top, w, h);
    }
  }

  // bubbles
  if (state.showBubbles && isFinite(state.bubbleThr)) {
    const thr = state.bubbleThr;
    const tr = state.trades;
    for (let i = tr.length - 1; i >= 0; i--) {
      const t = tr[i];
      const n = notional(t);
      if (n < thr) continue;
      const x = xForTime(t.time);
      if (x === null || x < pr.left - 30 || x > pr.left + plotW + 30) continue;
      const yy = y(t.price);
      if (yy === null) continue;
      const r = Math.min(18, 4 + 4 * Math.sqrt(Math.max(0, n / thr - 1)));
      ctx.beginPath(); ctx.arc(x, yy, r, 0, Math.PI * 2);
      ctx.fillStyle = t.sell ? 'rgba(239,68,68,0.38)' : 'rgba(34,197,94,0.38)';
      ctx.fill();
      ctx.lineWidth = 1.2;
      ctx.strokeStyle = t.sell ? 'rgba(252,165,165,0.85)' : 'rgba(134,239,172,0.85)';
      ctx.stroke();
    }
  }

  // signal labels
  if (state.showSignals) {
    ctx.font = 'bold 10px system-ui, sans-serif';
    const placed: { x: number; y: number }[] = [];
    for (const s of [...state.signals].reverse()) {
      const x = chart.timeScale().timeToCoordinate(s.barTime as UTCTimestamp);
      if (x === null) continue;
      const yy = y(s.price);
      if (yy === null) continue;
      const below = s.bullish || s.type === 'ABSORPTION_BUY';
      const absorption = s.type.startsWith('ABSORPTION');
      let ly = below ? yy + 16 : yy - 10;
      if (absorption) ly = s.type === 'ABSORPTION_BUY' ? yy + 16 : yy - 10;
      // avoid overlap
      let guard = 0;
      while (placed.some(q => Math.abs(q.x - x) < 80 && Math.abs(q.y - ly) < 12) && guard++ < 3) ly += below ? 12 : -12;
      if (placed.some(q => Math.abs(q.x - x) < 80 && Math.abs(q.y - ly) < 12)) continue; // too crowded: keep it in the log only
      if (placed.some(q => Math.abs(q.x - x) < 55)) continue;
      placed.push({ x, y: ly });
      const tw = ctx.measureText(s.text).width;
      ctx.fillStyle = 'rgba(11,15,20,0.75)';
      ctx.fillRect(x - tw / 2 - 3, ly - 9, tw + 6, 12);
      ctx.fillStyle = s.bullish ? '#4ade80' : '#f87171';
      ctx.fillText(s.text, x - tw / 2, ly);
      if (absorption) {
        ctx.beginPath(); ctx.arc(x, yy, 16, 0, Math.PI * 2);
        ctx.strokeStyle = s.bullish ? 'rgba(74,222,128,0.9)' : 'rgba(248,113,113,0.9)';
        ctx.lineWidth = 1.5; ctx.setLineDash([3, 3]); ctx.stroke(); ctx.setLineDash([]);
      }
    }
  }
  ctx.restore();

  // current price marker on profile side is drawn by library price line
}

function loop() {
  if (state.profileDirty) recomputeProfile();
  draw();
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);

chart.timeScale().subscribeVisibleLogicalRangeChange(() => { if (state.profRange === 'visible') state.profileDirty = true; });
new ResizeObserver(() => { state.profileDirty = true; }).observe(wrap);

// ---------- data handling ----------
function setStatus(s: Status | 'loading' | 'backfill', info?: string) {
  const el = $('stStatus');
  const map: Record<string, [string, string]> = {
    loading: ['Memuat…', 'warn'], backfill: ['Mengambil riwayat…', 'warn'], connecting: ['Menghubungkan…', 'warn'],
    live: ['● LIVE', 'ok'], reconnecting: ['Menyambung ulang…', 'warn'], error: ['Gagal', 'bad'],
  };
  const [txt, cls] = map[s] ?? [s, ''];
  el.textContent = txt; el.className = cls; if (info) el.title = info;
}

function insertTrade(t: Trade) {
  const tr = state.trades;
  if (t.id <= state.lastId && tr.length && t.id <= tr[tr.length - 1].id) {
    // late/duplicate: ignore if already present
    if (t.id <= state.lastId) return false;
  }
  if (tr.length && t.id <= state.lastId) return false;
  tr.push(t);
  state.lastId = t.id;
  return true;
}

function rebuildBars() {
  state.bars = aggregateBars(state.trades, state.tf);
  candles.setData(state.bars.map(b => ({ time: b.time as UTCTimestamp, open: b.open, high: b.high, low: b.low, close: b.close })));
  cvdSeries.setData(state.bars.map(b => ({ time: b.time as UTCTimestamp, open: b.cvdOpen, high: b.cvdHigh, low: b.cvdLow, close: b.cvdClose,
    color: b.cvdClose >= b.cvdOpen ? '#22c55e' : '#ef4444', wickColor: b.cvdClose >= b.cvdOpen ? '#22c55e' : '#ef4444' })));
}

function updateLastBars() {
  const bars = aggregateBars(state.trades, state.tf);
  state.bars = bars;
  // series.update() may only touch the newest bar
  const b = bars[bars.length - 1];
  if (b) {
    candles.update({ time: b.time as UTCTimestamp, open: b.open, high: b.high, low: b.low, close: b.close });
    const up = b.cvdClose >= b.cvdOpen;
    cvdSeries.update({ time: b.time as UTCTimestamp, open: b.cvdOpen, high: b.cvdHigh, low: b.cvdLow, close: b.cvdClose, color: up ? '#22c55e' : '#ef4444', wickColor: up ? '#22c55e' : '#ef4444' });
  }
}

function recomputeBubbleThreshold() {
  if (state.usdMin > 0) { state.bubbleThr = state.usdMin; }
  else {
    const tr = state.trades;
    const sample = tr.length > 50000 ? tr.slice(-50000) : tr;
    state.bubbleThr = bubbleThreshold(sample, state.topPct);
  }
  $('stBubble').textContent = isFinite(state.bubbleThr) ? '$' + formatCompact(state.bubbleThr) + (state.usdMin > 0 ? '' : ' (top ' + String(state.topPct).replace('.', ',') + '%)') : '–';
}

function updateStats() {
  const last = state.trades[state.trades.length - 1];
  $('stSymbol').textContent = state.symbol;
  if (last) {
    const el = $('stPrice');
    const prev = el.dataset.p ? +el.dataset.p : last.price;
    el.textContent = last.price.toFixed(priceDecimals(last.price));
    el.className = last.price > prev ? 'up' : last.price < prev ? 'down' : el.className;
    el.dataset.p = String(last.price);
  }
  $('stTrades').textContent = state.trades.length.toLocaleString('id-ID');
  const b = state.bars[state.bars.length - 1];
  if (b) {
    $('stCvd').textContent = formatCompact(b.cvdClose);
    ($('stCvd')).className = b.cvdClose >= 0 ? 'up' : 'down';
    $('stDelta').textContent = (b.delta >= 0 ? '+' : '') + formatCompact(b.delta);
    ($('stDelta')).className = b.delta >= 0 ? 'up' : 'down';
  }
}

function renderNodes() {
  const tb = document.querySelector('#nodeTable tbody')!;
  const d = state.trades.length ? priceDecimals(state.trades[state.trades.length - 1].price) : 2;
  tb.innerHTML = [...state.nodes].sort((a, b) => b.price - a.price).map(n =>
    `<tr><td style="color:${n.isPoc ? '#fde68a' : '#bae6fd'}">${n.isPoc ? 'POC' : 'HVN'}</td><td>${n.price.toFixed(d)}</td><td>${n.pctOfPoc.toFixed(0)}%</td><td>${n.buyShare.toFixed(0)}%</td></tr>`).join('') || '<tr><td colspan="4" class="muted">–</td></tr>';
}

function renderLog() {
  const ul = $('signalLog');
  if (!state.signals.length) { ul.innerHTML = '<li class="muted">Belum ada sinyal.</li>'; $('sigCount').textContent = ''; return; }
  $('sigCount').textContent = '(' + state.signals.length + ')';
  ul.innerHTML = [...state.signals].reverse().slice(0, 80).map(s =>
    `<li><span class="t">${fmtTS(s.time)} WIB</span><span class="tag ${s.bullish ? 'bull' : 'bear'}">${s.text}${s.type === 'ABSORPTION_BUY' ? ' ▲' : s.type === 'ABSORPTION_SELL' ? ' ▼' : ''}</span><span>${s.detail}</span></li>`).join('');
}

function beep(bullish: boolean) {
  if (!state.sound) return;
  try {
    const ac = new (window.AudioContext || (window as any).webkitAudioContext)();
    const o = ac.createOscillator(), g = ac.createGain();
    o.frequency.value = bullish ? 880 : 440; o.type = 'sine';
    g.gain.value = 0.08;
    o.connect(g); g.connect(ac.destination);
    o.start(); o.stop(ac.currentTime + 0.18);
    o.onended = () => ac.close();
  } catch {}
}

const COOLDOWN_BARS = 6;
function addSignal(s: Signal, barTime: number, silent = false) {
  if (state.signals.some(x => x.type === s.type && x.barTime === barTime)) return;
  // suppress repeats of the same signal type within COOLDOWN_BARS bars
  const lastSame = [...state.signals].reverse().find(x => x.type === s.type);
  if (lastSame && barTime > lastSame.barTime && barTime - lastSame.barTime < COOLDOWN_BARS * state.tf) return;
  state.signals.push({ ...s, barTime });
  if (state.signals.length > 300) state.signals.shift();
  if (!silent) beep(s.bullish);
  renderLog();
}

// historical signals over closed bars
function computeHistoricalSignals() {
  state.signals = [];
  const bars = state.bars;
  for (let i = 2; i < bars.length - 1; i++) {
    const sub = bars.slice(0, i + 2); // last closed = i
    for (const s of deltaSignals(sub)) addSignal(s, s.time, true);
  }
  // absorption scan on closed windows every tf
  const step = state.profile?.step ?? 0;
  if (step > 0) {
    for (let i = 2; i < bars.length - 1; i++) {
      const end = (bars[i].time + state.tf) * 1000;
      const medVol = median(bars.slice(Math.max(0, i - 30), i + 1).map(b => b.volume));
      const s = detectAbsorption(state.trades, state.nodes, step, end, medVol, { windowSec: Math.max(60, state.tf) });
      if (s) addSignal(s, bars[i].time, true);
    }
  }
  state.signals.sort((a, b) => a.time - b.time);
  state.lastClosedBar = bars.length >= 2 ? bars[bars.length - 2].time : -1;
  renderLog();
}

function checkLiveSignals() {
  const bars = state.bars;
  if (bars.length < 3) return;
  const closed = bars[bars.length - 2];
  if (closed.time !== state.lastClosedBar) {
    state.lastClosedBar = closed.time;
    for (const s of deltaSignals(bars)) addSignal(s, s.time);
  }
  const now = Date.now();
  if (now - state.lastAbsorptionAt > 15000 && state.profile) {
    state.lastAbsorptionAt = now;
    const ref = bars.slice(-31);
    const medVol = median(ref.map(b => b.volume));
    const last = state.trades[state.trades.length - 1];
    const s = detectAbsorption(state.trades, state.nodes, state.profile.step, last.time, medVol, { windowSec: Math.max(60, state.tf) });
    if (s) addSignal(s, bars[bars.length - 1].time);
  }
}

// pending live trades
let pendingUpdate = false;
function onLiveTrade(t: Trade) {
  if (!insertTrade(t)) return;
  state.liveCount++;
  if (pendingUpdate) return;
  pendingUpdate = true;
  setTimeout(() => {
    pendingUpdate = false;
    if (state.trades.length > MAX_TRADES) {
      state.trades.splice(0, state.trades.length - MAX_TRADES);
      rebuildBars();
    } else updateLastBars();
    recomputeBubbleThreshold();
    state.profileDirty = true;
    checkLiveSignals();
    updateStats();
  }, 200);
}

async function loadSymbol(symbol: string) {
  symbol = symbol.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!symbol) return;
  const token = ++state.loadToken;
  state.stream?.stop();
  state.symbol = symbol;
  document.title = 'Order Flow Volume Indicator – ' + symbol;
  document.querySelectorAll<HTMLButtonElement>('#symbolChips button').forEach(b => b.classList.toggle('active', b.dataset.sym === symbol));
  $('loading').classList.remove('hidden');
  $('loading').textContent = 'Mengambil data ' + symbol + ' dari Binance…';
  setStatus('backfill');
  state.trades = []; state.lastId = -1; state.signals = []; state.liveCount = 0;
  renderLog();

  const ok = await symbolExists(symbol);
  if (token !== state.loadToken) return;
  if (!ok) {
    $('loading').textContent = 'Simbol ' + symbol + ' tidak ditemukan / tidak aktif di Binance Spot.';
    setStatus('error');
    rebuildBars(); updateStats();
    return;
  }
  const buffered: Trade[] = [];
  let live = false;
  const stream = new TradeStream(symbol, (t) => { if (!live) buffered.push(t); else onLiveTrade(t); }, (s, info) => { if (token === state.loadToken) setStatus(s, info); });
  state.stream = stream;
  stream.start();
  try {
    const minutes = 150; // enough history for 30s, 1m and 5m
    const hist = await backfill(symbol, minutes, 80, (n, p) => { if (token === state.loadToken) $('loading').textContent = `Mengambil riwayat ${symbol}… ${n.toLocaleString('id-ID')} trade (${p} halaman)`; });
    if (token !== state.loadToken) { stream.stop(); return; }
    for (const t of hist) insertTrade(t);
    live = true;
    for (const t of buffered) insertTrade(t);
  } catch (e) {
    if (token !== state.loadToken) return;
    live = true;
    for (const t of buffered) insertTrade(t);
    if (!state.trades.length) { $('loading').textContent = 'Gagal mengambil data REST: ' + (e as Error).message; setStatus('error'); return; }
  }
  rebuildBars();
  chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, state.bars.length - (window.innerWidth < 600 ? 45 : 90)), to: state.bars.length + 5 });
  recomputeBubbleThreshold();
  recomputeProfile();
  computeHistoricalSignals();
  updateStats();
  $('loading').classList.add('hidden');
  (window as any).__of = { state, chart };
}

// ---------- UI ----------
$('symbolChips').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button'); if (b?.dataset.sym) loadSymbol(b.dataset.sym);
});
$('symForm').addEventListener('submit', (e) => {
  e.preventDefault();
  let s = ($<HTMLInputElement>('symInput')).value.trim().toUpperCase();
  if (!s) return;
  if (!s.endsWith('USDT') && !s.includes('/')) s += 'USDT';
  s = s.replace('/', '');
  loadSymbol(s);
});
$('tfChips').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button'); if (!b?.dataset.tf) return;
  state.tf = +b.dataset.tf;
  document.querySelectorAll('#tfChips button').forEach(x => x.classList.toggle('active', x === b));
  rebuildBars();
  chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, state.bars.length - (window.innerWidth < 600 ? 45 : 90)), to: state.bars.length + 5 });
  state.profileDirty = true;
  computeHistoricalSignals();
  updateStats();
});
$('settingsBtn').addEventListener('click', () => $('settings').classList.toggle('hidden'));
$('soundBtn').addEventListener('click', () => {
  state.sound = !state.sound;
  $('soundBtn').textContent = state.sound ? '🔔 Suara' : '🔕 Suara';
  $('soundBtn').classList.toggle('active', state.sound);
  if (state.sound) beep(true);
});
$<HTMLSelectElement>('topPct').addEventListener('change', (e) => { state.topPct = +(e.target as HTMLSelectElement).value; recomputeBubbleThreshold(); });
$<HTMLInputElement>('usdMin').addEventListener('input', (e) => { state.usdMin = +(e.target as HTMLInputElement).value || 0; recomputeBubbleThreshold(); });
$<HTMLSelectElement>('profRange').addEventListener('change', (e) => { state.profRange = (e.target as HTMLSelectElement).value as any; state.profileDirty = true; });
for (const [id, key] of [['showBubbles', 'showBubbles'], ['showProfile', 'showProfile'], ['showSignals', 'showSignals']] as const) {
  $<HTMLInputElement>(id).addEventListener('change', (e) => { (state as any)[key] = (e.target as HTMLInputElement).checked; });
}

// periodic refresh for profile even if no trades, and stats
setInterval(() => { state.profileDirty = true; }, 5000);

loadSymbol('BTCUSDT');
