import { describe, it, expect } from 'vitest';
import {
  isAggressiveSell, aggregateBars, buildProfile, detectNodes, niceStep, bubbleThreshold,
  detectAbsorption, deltaSignals, Trade, ProfileNode,
} from '../src/core';

const T0 = 1_800_000_000_000; // ms, divisible by 30s
let id = 0;
const tr = (dtMs: number, price: number, qty: number, sell: boolean): Trade => ({ id: id++, time: T0 + dtMs, price, qty, sell });

describe('trade classification', () => {
  it('m=true (buyer is maker) is an aggressive sell', () => {
    expect(isAggressiveSell(true)).toBe(true);
    expect(isAggressiveSell(false)).toBe(false);
  });
});

describe('candle + CVD aggregation', () => {
  const trades = [
    tr(0, 100, 1, false), tr(5_000, 102, 2, false), tr(10_000, 99, 1, true), tr(29_000, 101, 0.5, true),
    tr(30_000, 101, 3, true), tr(45_000, 98, 1, false),
  ];
  const bars = aggregateBars(trades, 30);
  it('builds OHLC per 30s bar', () => {
    expect(bars.length).toBe(2);
    expect(bars[0]).toMatchObject({ time: T0 / 1000, open: 100, high: 102, low: 99, close: 101, trades: 4 });
    expect(bars[1]).toMatchObject({ open: 101, high: 101, low: 98, close: 98 });
  });
  it('splits buy/sell volume and delta', () => {
    expect(bars[0].buy).toBeCloseTo(3);
    expect(bars[0].sell).toBeCloseTo(1.5);
    expect(bars[0].delta).toBeCloseTo(1.5);
    expect(bars[1].delta).toBeCloseTo(-2);
  });
  it('builds CVD candles (open = previous close, tracks intrabar high/low)', () => {
    // running CVD: +1 -> 1, +2 -> 3, -1 -> 2, -0.5 -> 1.5
    expect(bars[0].cvdOpen).toBeCloseTo(0);
    expect(bars[0].cvdHigh).toBeCloseTo(3);
    expect(bars[0].cvdLow).toBeCloseTo(0);
    expect(bars[0].cvdClose).toBeCloseTo(1.5);
    // -3 -> -1.5, +1 -> -0.5
    expect(bars[1].cvdOpen).toBeCloseTo(1.5);
    expect(bars[1].cvdLow).toBeCloseTo(-1.5);
    expect(bars[1].cvdClose).toBeCloseTo(-0.5);
  });
  it('respects timeframe (1m merges both bars)', () => {
    const b = aggregateBars(trades, 60);
    expect(b.length).toBe(1);
    expect(b[0]).toMatchObject({ open: 100, high: 102, low: 98, close: 98 });
  });
});

describe('volume profile + HVN', () => {
  it('niceStep picks a nice number', () => {
    expect(niceStep(100, 50)).toBeCloseTo(2);
    expect(niceStep(10, 40)).toBeCloseTo(0.25);
  });
  // three clusters: around 100 (biggest), around 105, around 95
  const trades: Trade[] = [];
  const add = (price: number, n: number, sell = false) => { for (let i = 0; i < n; i++) trades.push(tr(i * 10, price + (i % 3) * 0.1, 1, sell)); };
  add(100, 60); add(105, 40, true); add(95, 30); add(97.5, 5); add(102.5, 5); add(108, 3);
  const p = buildProfile(trades, 0.5);
  it('bins volume and finds the POC at the largest cluster', () => {
    expect(p.bins[p.pocIndex].mid).toBeGreaterThan(99.5);
    expect(p.bins[p.pocIndex].mid).toBeLessThan(101);
    const total = p.bins.reduce((a, b) => a + b.total, 0);
    expect(total).toBe(trades.length);
  });
  it('detects POC + HVNs with % of POC volume', () => {
    const nodes = detectNodes(p);
    expect(nodes.some(n => n.isPoc)).toBe(true);
    const prices = nodes.map(n => n.price);
    expect(prices.some(x => x > 104.5 && x < 106)).toBe(true);
    expect(prices.some(x => x > 94.5 && x < 96)).toBe(true);
    const poc = nodes.find(n => n.isPoc)!;
    expect(poc.pctOfPoc).toBeCloseTo(100);
    for (const n of nodes) expect(n.pctOfPoc).toBeLessThanOrEqual(100 + 1e-9);
    const hvn105 = nodes.find(n => n.price > 104.5 && n.price < 106)!;
    expect(hvn105.buyShare).toBeLessThan(5); // all sells there
    expect(hvn105.pctOfPoc).toBeGreaterThan(40);
  });
});

describe('bubble threshold', () => {
  it('top 0.5% threshold is near the high end', () => {
    const trades: Trade[] = [];
    for (let i = 1; i <= 1000; i++) trades.push(tr(i, 1, i, false)); // notionals 1..1000
    const th = bubbleThreshold(trades, 0.5);
    expect(th).toBeGreaterThan(990);
    expect(th).toBeLessThanOrEqual(1000);
  });
});

describe('absorption rule', () => {
  const node: ProfileNode = { index: 0, low: 99.5, high: 100.5, price: 100, volume: 10, pctOfPoc: 100, buyShare: 50, isPoc: true };
  const mk = (sellShare: number, path: number[]) => {
    const out: Trade[] = [];
    for (let i = 0; i < 40; i++) {
      const sell = i / 40 < sellShare;
      out.push(tr(i * 1000, path[Math.min(i, path.length - 1)], 1, sell));
    }
    return out;
  };
  const now = T0 + 40_000;
  it('heavy selling at HVN while price holds => bullish absorption', () => {
    const path = [100.3, 100.0, 99.8, 99.7, 99.8, 100.0, 100.2, 100.3];
    const s = detectAbsorption(mk(0.75, path), [node], 0.5, now, 10);
    expect(s?.type).toBe('ABSORPTION_BUY');
  });
  it('heavy selling that pushes price down is not absorption', () => {
    const path = [100.4, 100.2, 100.0, 99.9, 99.8, 99.8, 99.9, 99.7].map((x, i) => x - i * 0.0);
    const falling = [100.5, 100.3, 100.1, 99.9, 99.8, 99.7, 99.6, 99.5];
    const s = detectAbsorption(mk(0.75, falling), [{ ...node, low: 99.0, high: 99.6, price: 99.3 }], 0.5, now, 10);
    expect(s).toBeNull();
    void path;
  });
  it('heavy buying at HVN while price fails to rise => bearish absorption', () => {
    const path = [99.8, 100.0, 100.3, 100.4, 100.3, 100.1, 99.9, 99.8];
    const s = detectAbsorption(mk(0.25, path), [node], 0.5, now, 10);
    expect(s?.type).toBe('ABSORPTION_SELL');
  });
  it('away from any HVN => no signal', () => {
    const path = [110, 109.8, 109.7, 109.8, 110, 110.1];
    expect(detectAbsorption(mk(0.75, path), [node], 0.5, now, 10)).toBeNull();
  });
  it('low volume => no signal', () => {
    const path = [100.3, 100.0, 99.8, 99.7, 99.8, 100.0, 100.2, 100.3];
    expect(detectAbsorption(mk(0.75, path), [node], 0.5, now, 1000)).toBeNull();
  });
});

describe('delta signals', () => {
  it('flags strong positive delta on last closed bar', () => {
    const trades: Trade[] = [];
    for (let b = 0; b < 12; b++) {
      trades.push(tr(b * 30_000, 100, 1, false));
      trades.push(tr(b * 30_000 + 1000, 100.1, 1 + (b % 3) * 0.2, true));
    }
    // bar 12: strong buys, bar 13: forming
    trades.push(tr(12 * 30_000, 100, 10, false));
    trades.push(tr(13 * 30_000, 100, 1, false));
    const bars = aggregateBars(trades, 30);
    const sig = deltaSignals(bars);
    expect(sig.some(s => s.type === 'POSITIVE_DELTA')).toBe(true);
  });
  it('flags DELTA UPTRENDING when CVD rises while price falls', () => {
    const trades: Trade[] = [];
    for (let b = 0; b < 14; b++) {
      const px = 100 - b * 0.2;
      trades.push(tr(b * 30_000, px, 2 + (b % 2) * 0.1, false));
      trades.push(tr(b * 30_000 + 5000, px - 0.05, 1, true));
    }
    const bars = aggregateBars(trades, 30);
    const sig = deltaSignals(bars);
    expect(sig.some(s => s.type === 'DELTA_UPTRENDING')).toBe(true);
  });
});
