# Order Flow Volume Indicator

Indikator volume order-flow real-time di browser, meniru tampilan reel "This is how you spot buyers entering the market" (Profit Pro).
Data: Binance Spot publik (aggTrade), tanpa API key, semua berjalan di sisi klien. Hanya analisis: tidak ada order, posisi, PNL, TP/SL.

## Menjalankan
```
npm install
npm run dev      # http://localhost:5173
npm test         # unit test (vitest)
npm run build    # hasil di dist/
```

## Elemen
- **Candle**: dibentuk dari aggTrade per timeframe 30d (default), 1m, 5m.
- **Klasifikasi sisi**: flag `m` Binance. `m=true` = pembeli adalah maker = trade **jual agresif**; `m=false` = beli agresif.
- **Bubble**: trade besar. Hijau = beli agresif, merah = jual agresif. Radius membesar dengan akar nilai USD (harga × qty).
  Ambang default = persentil (100 − 0,1)% nilai USD trade dari data yang dimuat (top 0,1%). Bisa diganti top 0,1–5% atau nilai minimum USD tetap.
- **Profil volume** di tepi kanan: volume (qty base) per level harga untuk rentang terlihat (atau seluruh data dimuat).
  Bin di atas harga sekarang merah, di bawah hijau.
- **POC / HVN**: profil dihaluskan (rata-rata bergerak ±2 bin), puncak lokal ≥ 50% dari POC yang dihaluskan, minimal 4 bin terpisah, maks 6 node.
  Pita node = bin sekitar puncak dengan volume halus ≥ 70% puncak.
  **Persen label = volume pita node ÷ volume pita POC × 100** (POC = 100%). "beli" = porsi volume beli agresif dalam pita.
- **CVD**: candle dari kumulatif delta (beli − jual, qty base) ; open = close CVD bar sebelumnya, high/low = ekstrem CVD di dalam bar.
- **Sinyal** (dievaluasi pada bar tertutup; sinyal sejenis tidak diulang dalam 6 bar):
  - POSITIVE / NEGATIVE DELTA: |delta bar| ≥ 2,5 × median |delta| 30 bar terakhir.
  - DELTA UPTRENDING: regresi 10 bar, perubahan CVD ≥ 10 × 0,5 × median |delta| sementara perubahan harga ≤ 0,5 × median rentang bar (harga datar/turun). DELTA DOWNTRENDING kebalikannya.
  - ABSORPTION AT HVN: jendela 60 dtk (atau 1 bar jika lebih besar), ≥ 20 trade, harga penutup dekat POC/HVN (±2 langkah profil),
    volume jendela ≥ 1,5 × median volume bar. Bullish: jual agresif ≥ 62% volume dan harga ditutup di 40% atas rentang jendela serta tidak di bawah node − 1 langkah.
    Bearish: cermin (beli agresif ≥ 62%, ditutup di 40% bawah rentang, tidak menembus atas node).

## Data
- REST backfill: `https://data-api.binance.vision/api/v3/aggTrades` (fallback api.binance.com), mundur dengan `endTime` sampai ±150 menit, maks 80 halaman.
- WebSocket: `wss://data-stream.binance.vision/ws/<symbol>@aggTrade`, fallback stream.binance.com:9443 / :443, reconnect eksponensial, watchdog 45 dtk.
