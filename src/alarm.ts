// Web alarm: loud repeating sound until dismissed, vibration, browser notification.
import type { Signal } from './core';

export interface AlarmPrefs {
  on: boolean;
  types: Record<string, boolean>;
  sound: boolean;
  vibrate: boolean;
  cooldownMin: number;
}

const KEY = 'ofv-alarm-v1';
const DEFAULTS: AlarmPrefs = {
  on: false,
  types: { ABSORPTION_BUY: true, ABSORPTION_SELL: true, POSITIVE_DELTA: false, NEGATIVE_DELTA: false, DELTA_UPTRENDING: false, DELTA_DOWNTRENDING: false },
  sound: true, vibrate: true, cooldownMin: 5,
};

export function loadPrefs(): AlarmPrefs {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return structuredClone(DEFAULTS);
    const p = JSON.parse(raw);
    return { ...structuredClone(DEFAULTS), ...p, types: { ...DEFAULTS.types, ...(p.types || {}) } };
  } catch { return structuredClone(DEFAULTS); }
}
export function savePrefs(p: AlarmPrefs) { try { localStorage.setItem(KEY, JSON.stringify(p)); } catch {} }

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const wib = new Intl.DateTimeFormat('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

export class WebAlarm {
  prefs = loadPrefs();
  private ac: AudioContext | null = null;
  private timer: number | undefined;
  private autoStop: number | undefined;
  private lastFired: Record<string, number> = {};
  ringing = false;

  constructor(private symbolFn: () => string) {
    this.bindUi();
    this.syncUi();
  }

  /** Call on user gesture to unlock audio on mobile browsers. */
  unlock() {
    try {
      if (!this.ac) this.ac = new (window.AudioContext || (window as any).webkitAudioContext)();
      if (this.ac.state === 'suspended') this.ac.resume();
    } catch {}
  }

  private bindUi() {
    const P = this.prefs;
    const chk = (id: string, get: () => boolean, set: (v: boolean) => void) => {
      const el = $<HTMLInputElement>(id);
      el.addEventListener('change', () => { set(el.checked); savePrefs(P); this.unlock(); this.syncUi(); });
      void get;
    };
    chk('alOn', () => P.on, v => P.on = v);
    chk('alAbs', () => P.types.ABSORPTION_BUY, v => { P.types.ABSORPTION_BUY = v; P.types.ABSORPTION_SELL = v; });
    chk('alPos', () => P.types.POSITIVE_DELTA, v => P.types.POSITIVE_DELTA = v);
    chk('alNeg', () => P.types.NEGATIVE_DELTA, v => P.types.NEGATIVE_DELTA = v);
    chk('alUp', () => P.types.DELTA_UPTRENDING, v => P.types.DELTA_UPTRENDING = v);
    chk('alDown', () => P.types.DELTA_DOWNTRENDING, v => P.types.DELTA_DOWNTRENDING = v);
    chk('alSound', () => P.sound, v => P.sound = v);
    chk('alVib', () => P.vibrate, v => P.vibrate = v);
    $<HTMLInputElement>('alCool').addEventListener('change', (e) => {
      const v = +(e.target as HTMLInputElement).value;
      P.cooldownMin = isFinite(v) && v >= 0 ? v : 5; savePrefs(P);
    });
    $('soundBtn').addEventListener('click', () => { P.on = !P.on; savePrefs(P); this.unlock(); this.syncUi(); if (!P.on) this.stop(); });
    $('alarmStop').addEventListener('click', () => this.stop());
    $('alTest').addEventListener('click', () => {
      this.unlock();
      this.ring('TES ALARM', 'Ini contoh alarm. Tekan "Matikan alarm" untuk menghentikan.', true);
    });
    $('alNotif').addEventListener('click', async () => {
      if (!('Notification' in window)) { $('alStatus').textContent = 'Browser ini tidak mendukung notifikasi.'; return; }
      try { const r = await Notification.requestPermission(); this.syncUi(); void r; } catch {}
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && this.ringing) this.stop(); });
  }

  syncUi() {
    const P = this.prefs;
    ($<HTMLInputElement>('alOn')).checked = P.on;
    ($<HTMLInputElement>('alAbs')).checked = !!P.types.ABSORPTION_BUY;
    ($<HTMLInputElement>('alPos')).checked = !!P.types.POSITIVE_DELTA;
    ($<HTMLInputElement>('alNeg')).checked = !!P.types.NEGATIVE_DELTA;
    ($<HTMLInputElement>('alUp')).checked = !!P.types.DELTA_UPTRENDING;
    ($<HTMLInputElement>('alDown')).checked = !!P.types.DELTA_DOWNTRENDING;
    ($<HTMLInputElement>('alSound')).checked = P.sound;
    ($<HTMLInputElement>('alVib')).checked = P.vibrate;
    ($<HTMLInputElement>('alCool')).value = String(P.cooldownMin);
    $('soundBtn').textContent = P.on ? '🔔 Alarm: ON' : '🔕 Alarm: OFF';
    $('soundBtn').classList.toggle('active', P.on);
    const np = 'Notification' in window ? Notification.permission : 'unsupported';
    $('alStatus').textContent = np === 'granted' ? 'Notifikasi diizinkan.' : np === 'denied' ? 'Notifikasi diblokir di browser.' : np === 'unsupported' ? '' : 'Notifikasi belum diizinkan.';
  }

  /** Called for every new LIVE signal (not historical). */
  onSignal(s: Signal, price: number) {
    const P = this.prefs;
    if (!P.on || !P.types[s.type]) return;
    const now = Date.now();
    const last = this.lastFired[s.type] ?? 0;
    if (now - last < P.cooldownMin * 60_000) return;
    this.lastFired[s.type] = now;
    const t = wib.format(new Date()).replace(/\./g, ':');
    const dir = s.type === 'ABSORPTION_BUY' ? ' ▲' : s.type === 'ABSORPTION_SELL' ? ' ▼' : '';
    const dec = price >= 1000 ? 2 : price >= 1 ? 4 : 8;
    this.ring(s.text + dir, `${this.symbolFn()} · harga ${price.toFixed(dec)} · ${t} WIB — ${s.detail}`, s.bullish);
  }

  ring(title: string, text: string, bullish: boolean) {
    this.ringing = true;
    $('alarmTitle').textContent = '🚨 ' + title;
    $('alarmText').textContent = text;
    $('alarmBanner').classList.remove('hidden');
    document.title = '🚨 ' + title + ' – ' + this.symbolFn();
    if (this.prefs.sound) this.startSound(bullish);
    if (this.prefs.vibrate && navigator.vibrate) { try { navigator.vibrate([600, 200, 600, 200, 600]); } catch {} }
    if ('Notification' in window && Notification.permission === 'granted') {
      try {
        const n = new Notification('🚨 ' + title, { body: text, tag: 'ofv-alarm', requireInteraction: true });
        n.onclick = () => { window.focus(); this.stop(); n.close(); };
      } catch {}
    }
    if (this.autoStop) clearTimeout(this.autoStop);
    this.autoStop = window.setTimeout(() => this.stop(), 5 * 60_000); // safety: stop after 5 minutes
  }

  private startSound(bullish: boolean) {
    this.unlock();
    const ac = this.ac;
    if (!ac) return;
    const pattern = () => {
      if (!this.ringing || !this.ac) return;
      const t0 = this.ac.currentTime;
      // loud two-tone alarm, 3 bursts
      for (let i = 0; i < 3; i++) {
        const o = this.ac.createOscillator(), g = this.ac.createGain();
        o.type = 'square';
        const base = bullish ? 880 : 660;
        o.frequency.setValueAtTime(i % 2 ? base * 1.33 : base, t0 + i * 0.28);
        g.gain.setValueAtTime(0.0001, t0 + i * 0.28);
        g.gain.exponentialRampToValueAtTime(0.6, t0 + i * 0.28 + 0.02);
        g.gain.setValueAtTime(0.6, t0 + i * 0.28 + 0.2);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + i * 0.28 + 0.25);
        o.connect(g); g.connect(this.ac.destination);
        o.start(t0 + i * 0.28); o.stop(t0 + i * 0.28 + 0.26);
      }
      if (this.prefs.vibrate && navigator.vibrate) { try { navigator.vibrate([400, 150, 400]); } catch {} }
    };
    pattern();
    if (this.timer) clearInterval(this.timer);
    this.timer = window.setInterval(pattern, 1300);
  }

  stop() {
    this.ringing = false;
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
    if (this.autoStop) { clearTimeout(this.autoStop); this.autoStop = undefined; }
    if (navigator.vibrate) { try { navigator.vibrate(0); } catch {} }
    $('alarmBanner').classList.add('hidden');
    document.title = 'Order Flow Volume Indicator – ' + this.symbolFn();
  }
}
