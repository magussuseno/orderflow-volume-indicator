// Core order-flow math. Pure functions, no DOM. Used by the app and the unit tests.

export interface Trade {
  id: number;      // aggregate trade id
  time: number;    // ms
  price: number;
  qty: number;     // base asset qty
  sell: boolean;   // true = aggressive SELL (buyer is maker, Binance "m" flag true)
}

export interface Bar {
  time: number;    // bar open time, seconds (UTC)
  open: number; high: number; low: number; close: number;
  volume: number;
  buy: number;
  sell: number;
  delta: number;   // buy - sell
  trades: number;
  cvdOpen: number; cvdHigh: number; cvdLow: number; cvdClose: number;
}

export interface ProfileBin {
  low: number; high: number; mid: number;
  buy: number; sell: number; total: number;
}

export interface ProfileNode {
  index: number;
  low: number; high: number; price: number;
  volume: number;
  pctOfPoc: number;    // node volume / POC volume * 100
  buyShare: number;    // buy / total * 100
  isPoc: boolean;
}

export interface Profile {
  bins: ProfileBin[];
  step: number;
  pocIndex: number;
  nodes: ProfileNode[];
  maxTotal: number;
}

export type SignalType =
  | 'POSITIVE_DELTA' | 'NEGATIVE_DELTA'
  | 'DELTA_UPTRENDING' | 'DELTA_DOWNTRENDING'
  | 'ABSORPTION_BUY' | 'ABSORPTION_SELL';

export interface Signal {
  type: SignalType;
  time: number;
  price: number;
  text: string;
  detail: string;
  bullish: boolean;
}

/** m = true means the buyer is the maker, i.e. the seller was the aggressor => SELL. */
export function isAggressiveSell(m: boolean): boolean {
  return m === true;
}

export function notional(t: Trade): number {
  return t.price * t.qty;
}

export function barStart(timeMs: number, tfSec: number): number {
  return Math.floor(timeMs / 1000 / tfSec) * tfSec;
}

/** Aggregate trades (ascending by time/id) into time bars with OHLC and CVD candles. */
export function aggregateBars(trades: Trade[], tfSec: number): Bar[] {
  const bars: Bar[] = [];
  let cur: Bar | null = null;
  let cvd = 0;
  for (const t of trades) {
    const bt = barStart(t.time, tfSec);
    if (!cur || bt !== cur.time) {
      const openCvd = cvd;
      cur = {
        time: bt, open: t.price, high: t.price, low: t.price, close: t.price,
        volume: 0, buy: 0, sell: 0, delta: 0, trades: 0,
        cvdOpen: openCvd, cvdHigh: openCvd, cvdLow: openCvd, cvdClose: openCvd,
      };
      bars.push(cur);
    }
    if (t.price > cur.high) cur.high = t.price;
    if (t.price < cur.low) cur.low = t.price;
    cur.close = t.price;
    cur.volume += t.qty;
    if (t.sell) cur.sell += t.qty; else cur.buy += t.qty;
    cur.delta = cur.buy - cur.sell;
    cur.trades++;
    cvd += t.sell ? -t.qty : t.qty;
    if (cvd > cur.cvdHigh) cur.cvdHigh = cvd;
    if (cvd < cur.cvdLow) cur.cvdLow = cvd;
    cur.cvdClose = cvd;
  }
  return bars;
}

/** Nice price step so the profile has roughly targetBins rows. */
export function niceStep(range: number, targetBins: number): number {
  if (!(range > 0)) return 1;
  const raw = range / targetBins;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / mag;
  const nice = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
  return nice * mag;
}

export function buildProfile(trades: Trade[], step: number): Profile {
  const bins: ProfileBin[] = [];
  if (!trades.length || !(step > 0)) return { bins, step, pocIndex: -1, nodes: [], maxTotal: 0 };
  let lo = Infinity, hi = -Infinity;
  for (const t of trades) { if (t.price < lo) lo = t.price; if (t.price > hi) hi = t.price; }
  const first = Math.floor(lo / step) * step;
  const count = Math.floor(hi / step) - Math.floor(lo / step) + 1;
  for (let i = 0; i < count; i++) {
    const low = first + i * step;
    bins.push({ low, high: low + step, mid: low + step / 2, buy: 0, sell: 0, total: 0 });
  }
  for (const t of trades) {
    let i = Math.floor((t.price - first) / step + 1e-9);
    if (i < 0) i = 0; if (i >= count) i = count - 1;
    const b = bins[i];
    if (t.sell) b.sell += t.qty; else b.buy += t.qty;
    b.total += t.qty;
  }
  let poc = 0;
  for (let i = 1; i < bins.length; i++) if (bins[i].total > bins[poc].total) poc = i;
  return { bins, step, pocIndex: poc, nodes: [], maxTotal: bins[poc].total };
}

/**
 * HVN detection: smooth the profile with a centred moving average (radius `smooth`),
 * take local maxima whose smoothed volume >= minRatio * smoothed POC, keep peaks at
 * least minSep bins apart (strongest first, POC always kept). Each node spans the
 * contiguous bins around the peak with >= 70% of the peak's smoothed volume.
 * Node percentage = node band volume / POC band volume * 100 (POC = 100%).
 */
export function detectNodes(p: Profile, opts: { smooth?: number; minRatio?: number; minSep?: number; maxNodes?: number } = {}): ProfileNode[] {
  const { smooth = 2, minRatio = 0.5, minSep = 4, maxNodes = 6 } = opts;
  const bins = p.bins;
  const n = bins.length;
  if (!n || p.pocIndex < 0) return [];
  const sm = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    let s = 0, c = 0;
    for (let k = i - smooth; k <= i + smooth; k++) if (k >= 0 && k < n) { s += bins[k].total; c++; }
    sm[i] = s / c;
  }
  let pocS = 0;
  for (let i = 1; i < n; i++) if (sm[i] > sm[pocS]) pocS = i;
  const peaks: number[] = [];
  for (let i = 0; i < n; i++) {
    const l = i > 0 ? sm[i - 1] : -1;
    const r = i < n - 1 ? sm[i + 1] : -1;
    if (sm[i] >= l && sm[i] > r && sm[i] >= minRatio * sm[pocS]) peaks.push(i);
  }
  if (!peaks.includes(pocS)) peaks.push(pocS);
  peaks.sort((a, b) => sm[b] - sm[a]);
  const kept: number[] = [pocS];
  for (const pk of peaks) {
    if (kept.length >= maxNodes) break;
    if (kept.every(k => Math.abs(k - pk) >= minSep)) kept.push(pk);
  }
  const nodes: ProfileNode[] = kept.map(pk => {
    const thr = 0.7 * sm[pk];
    let a = pk, b = pk;
    while (a > 0 && sm[a - 1] >= thr && pk - a < 3) a--;
    while (b < n - 1 && sm[b + 1] >= thr && b - pk < 3) b++;
    let vol = 0, buy = 0;
    for (let k = a; k <= b; k++) { vol += bins[k].total; buy += bins[k].buy; }
    const isPoc = pk === pocS;
    // plateaus from smoothing: place the node on the bin with most raw volume in [a, b]
    let best = a;
    for (let k = a + 1; k <= b; k++) if (bins[k].total > bins[best].total) best = k;
    return {
      index: best, low: bins[a].low, high: bins[b].high, price: bins[best].mid,
      volume: vol, pctOfPoc: 0,
      buyShare: vol > 0 ? (buy / vol) * 100 : 0, isPoc,
    };
  });
  // percentage = node (band) volume / POC band volume * 100, so POC = 100%
  const pocNode = nodes.find(n => n.isPoc)!;
  for (const n of nodes) n.pctOfPoc = pocNode.volume > 0 ? (n.volume / pocNode.volume) * 100 : 0;
  nodes.sort((a, b) => a.price - b.price);
  return nodes;
}

/** Quantile (0..1) of values; linear interpolation. */
export function quantile(values: number[], q: number): number {
  if (!values.length) return Infinity;
  const s = [...values].sort((a, b) => a - b);
  const pos = (s.length - 1) * Math.min(1, Math.max(0, q));
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

/** Bubble threshold: notional at the given top percentile, e.g. topPct=0.5 => 99.5th percentile. */
export function bubbleThreshold(trades: Trade[], topPct = 0.5): number {
  return quantile(trades.map(notional), 1 - topPct / 100);
}

export function median(values: number[]): number {
  return quantile(values, 0.5);
}

function linSlope(ys: number[]): number {
  const n = ys.length;
  if (n < 2) return 0;
  const xm = (n - 1) / 2;
  const ym = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) { num += (i - xm) * (ys[i] - ym); den += (i - xm) ** 2; }
  return den ? num / den : 0;
}

export interface SignalOptions {
  lookback?: number;
  deltaFactor?: number;
  trendFactor?: number;
}

export function formatCompact(x: number): string {
  const a = Math.abs(x);
  if (a >= 1e6) return (x / 1e6).toFixed(2) + 'M';
  if (a >= 1e3) return (x / 1e3).toFixed(2) + 'K';
  if (a >= 1) return x.toFixed(2);
  return x.toFixed(4);
}
const fmt = formatCompact;

/**
 * Delta + divergence signals evaluated on the last CLOSED bar (index = bars.length-2 when
 * the last bar is still forming; pass includeLast=true if all bars are closed).
 */
export function deltaSignals(bars: Bar[], opts: SignalOptions = {}, includeLast = false): Signal[] {
  const { lookback = 10, deltaFactor = 2.5, trendFactor = 0.5 } = opts;
  const out: Signal[] = [];
  const end = includeLast ? bars.length - 1 : bars.length - 2;
  if (end < 0) return out;
  const b = bars[end];
  const ref = bars.slice(Math.max(0, end - 30), end + 1);
  const medAbsDelta = median(ref.map(x => Math.abs(x.delta))) || 0;
  const medRange = median(ref.map(x => x.high - x.low)) || 0;
  if (medAbsDelta > 0 && Math.abs(b.delta) >= deltaFactor * medAbsDelta) {
    const pos = b.delta > 0;
    out.push({
      type: pos ? 'POSITIVE_DELTA' : 'NEGATIVE_DELTA', time: b.time, price: pos ? b.low : b.high,
      text: pos ? 'POSITIVE DELTA' : 'NEGATIVE DELTA', bullish: pos,
      detail: pos
        ? 'Delta bar positif kuat (' + fmt(b.delta) + '), pembeli agresif dominan.'
        : 'Delta bar negatif kuat (' + fmt(b.delta) + '), penjual agresif dominan.',
    });
  }
  if (end >= lookback - 1 && medRange > 0) {
    const win = bars.slice(end - lookback + 1, end + 1);
    const priceChange = linSlope(win.map(x => x.close)) * (lookback - 1);
    const cvdChange = linSlope(win.map(x => x.cvdClose)) * (lookback - 1);
    const medAbs = medAbsDelta;
    if (medAbs > 0) {
      if (cvdChange >= lookback * 0.5 * medAbs && priceChange <= trendFactor * medRange) {
        out.push({ type: 'DELTA_UPTRENDING', time: b.time, price: b.low, text: 'DELTA UPTRENDING', bullish: true,
          detail: 'CVD naik (' + fmt(cvdChange) + ' dalam ' + lookback + ' bar) sementara harga datar/turun (' + fmt(priceChange) + '). Divergensi bullish.' });
      } else if (cvdChange <= -lookback * 0.5 * medAbs && priceChange >= -trendFactor * medRange) {
        out.push({ type: 'DELTA_DOWNTRENDING', time: b.time, price: b.high, text: 'DELTA DOWNTRENDING', bullish: false,
          detail: 'CVD turun (' + fmt(cvdChange) + ' dalam ' + lookback + ' bar) sementara harga datar/naik (' + fmt(priceChange) + '). Divergensi bearish.' });
      }
    }
  }
  return out;
}

export interface AbsorptionOptions {
  windowSec?: number;
  minTrades?: number;
  sellShare?: number;
  volFactor?: number;
  holdFrac?: number;
  nearSteps?: number;
}

/**
 * Absorption evaluated on trades within [nowMs - windowSec, nowMs].
 * ABSORPTION_BUY (bullish): price trades at/near an HVN/POC, aggressive sells dominate the
 *   window (sell share >= sellShare), window volume is heavy (>= volFactor * median bar volume),
 *   and price holds: window close is in the upper (1 - holdFrac) part of the window range
 *   and not below the node's lower edge by more than one profile step.
 * ABSORPTION_SELL (bearish) is the mirror: aggressive buys dominate but price closes in the
 *   lower part of the range and does not break above the node.
 */
export function detectAbsorption(trades: Trade[], nodes: ProfileNode[], step: number, nowMs: number,
  medianBarVolume: number, opts: AbsorptionOptions = {}): Signal | null {
  const { windowSec = 60, minTrades = 20, sellShare = 0.62, volFactor = 1.5, holdFrac = 0.4, nearSteps = 2 } = opts;
  if (!nodes.length || !(step > 0)) return null;
  const from = nowMs - windowSec * 1000;
  const w = trades.filter(t => t.time >= from && t.time <= nowMs);
  if (w.length < minTrades) return null;
  let buy = 0, sell = 0, hi = -Infinity, lo = Infinity;
  for (const t of w) { if (t.sell) sell += t.qty; else buy += t.qty; if (t.price > hi) hi = t.price; if (t.price < lo) lo = t.price; }
  const vol = buy + sell;
  if (!(vol > 0) || (medianBarVolume > 0 && vol < volFactor * medianBarVolume)) return null;
  const close = w[w.length - 1].price;
  const range = hi - lo;
  const near = nodes.find(nd => close >= nd.low - nearSteps * step && close <= nd.high + nearSteps * step);
  if (!near) return null;
  const time = Math.floor(nowMs / 1000);
  const pos = range > 0 ? (close - lo) / range : 0.5;
  const where = (near.isPoc ? 'POC' : 'HVN') + ' ' + near.price.toFixed(2);
  if (sell / vol >= sellShare && pos >= 1 - holdFrac && close >= near.low - step) {
    return { type: 'ABSORPTION_BUY', time, price: lo, text: 'ABSORPTION AT HVN', bullish: true,
      detail: 'Penjualan agresif berat (' + (sell / vol * 100).toFixed(0) + '% dari volume ' + windowSec + ' dtk) di dekat ' + where + ', tapi harga bertahan (ditutup di bagian atas rentang). Absorpsi oleh pembeli.' };
  }
  if (buy / vol >= sellShare && pos <= holdFrac && close <= near.high + step) {
    return { type: 'ABSORPTION_SELL', time, price: hi, text: 'ABSORPTION AT HVN', bullish: false,
      detail: 'Pembelian agresif berat (' + (buy / vol * 100).toFixed(0) + '% dari volume ' + windowSec + ' dtk) di dekat ' + where + ', tapi harga tidak naik (ditutup di bagian bawah rentang). Absorpsi oleh penjual.' };
  }
  return null;
}
