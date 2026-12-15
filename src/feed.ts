// Binance public market data (no API key). Client-side only.
import { Trade, isAggressiveSell } from './core';

const REST = ['https://data-api.binance.vision', 'https://api.binance.com', 'https://api-gcp.binance.com'];
const WS = ['wss://data-stream.binance.vision/ws', 'wss://stream.binance.com:9443/ws', 'wss://stream.binance.com:443/ws'];

interface RawAgg { a: number; p: string; q: string; T: number; m: boolean }

export function parseAgg(r: RawAgg): Trade {
  return { id: r.a, time: r.T, price: +r.p, qty: +r.q, sell: isAggressiveSell(r.m) };
}

async function restGet(path: string): Promise<any> {
  let lastErr: unknown = null;
  for (const base of REST) {
    try {
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), 10000);
      const res = await fetch(base + path, { signal: ctl.signal });
      clearTimeout(to);
      if (!res.ok) { lastErr = new Error(base + ' HTTP ' + res.status); if (res.status === 400) throw lastErr; continue; }
      return await res.json();
    } catch (e) { lastErr = e; if ((e as Error).message?.includes('HTTP 400')) break; }
  }
  throw lastErr ?? new Error('REST gagal');
}

export async function symbolExists(symbol: string): Promise<boolean> {
  try {
    const d = await restGet('/api/v3/exchangeInfo?symbol=' + encodeURIComponent(symbol));
    return Array.isArray(d.symbols) && d.symbols.length > 0 && d.symbols[0].status === 'TRADING';
  } catch { return false; }
}

/**
 * Backfill: latest aggTrades, then walk backwards with endTime until `minutes` of history
 * or maxPages is reached.
 */
export async function backfill(symbol: string, minutes: number, maxPages: number,
  onProgress?: (n: number, pages: number) => void): Promise<Trade[]> {
  const out: Trade[] = [];
  let raw: RawAgg[] = await restGet(`/api/v3/aggTrades?symbol=${symbol}&limit=1000`);
  let pages = 1;
  out.push(...raw.map(parseAgg));
  const newest = out.length ? out[out.length - 1].time : Date.now();
  const target = newest - minutes * 60_000;
  while (pages < maxPages && out.length && out[0].time > target) {
    const endTime = out[0].time;
    const firstId = out[0].id;
    raw = await restGet(`/api/v3/aggTrades?symbol=${symbol}&limit=1000&endTime=${endTime}`);
    pages++;
    const older = raw.map(parseAgg).filter(t => t.id < firstId);
    if (!older.length) break;
    out.unshift(...older);
    onProgress?.(out.length, pages);
  }
  return out;
}

export type Status = 'connecting' | 'live' | 'reconnecting' | 'error';

export class TradeStream {
  private ws: WebSocket | null = null;
  private endpoint = 0;
  private backoff = 1000;
  private closed = false;
  private lastMsg = Date.now();
  private watchdog: number | undefined;
  constructor(private symbol: string, private onTrade: (t: Trade) => void, private onStatus: (s: Status, info?: string) => void) {}

  start() {
    this.closed = false;
    this.connect();
    this.watchdog = window.setInterval(() => {
      if (this.ws && Date.now() - this.lastMsg > 45000) { try { this.ws.close(); } catch {} }
    }, 10000);
  }

  stop() {
    this.closed = true;
    if (this.watchdog) clearInterval(this.watchdog);
    if (this.ws) { try { this.ws.close(); } catch {} }
    this.ws = null;
  }

  private connect() {
    if (this.closed) return;
    const url = `${WS[this.endpoint % WS.length]}/${this.symbol.toLowerCase()}@aggTrade`;
    this.onStatus(this.endpoint === 0 && this.backoff === 1000 ? 'connecting' : 'reconnecting', url);
    let opened = false;
    let ws: WebSocket;
    try { ws = new WebSocket(url); } catch { this.scheduleReconnect(); return; }
    this.ws = ws;
    ws.onopen = () => { opened = true; this.lastMsg = Date.now(); this.backoff = 1000; this.onStatus('live', url); };
    ws.onmessage = (ev) => {
      this.lastMsg = Date.now();
      try {
        const d = JSON.parse(ev.data);
        if (d && d.e === 'aggTrade') this.onTrade(parseAgg(d));
      } catch {}
    };
    ws.onclose = () => {
      if (this.closed) return;
      if (!opened) this.endpoint++; // try next endpoint
      this.scheduleReconnect();
    };
    ws.onerror = () => { try { ws.close(); } catch {} };
  }

  private scheduleReconnect() {
    this.onStatus('reconnecting');
    const wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, 15000);
    setTimeout(() => this.connect(), wait);
  }
}
