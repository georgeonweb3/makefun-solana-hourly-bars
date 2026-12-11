// Backtest + parameter sweep for CrossSection72.
// Simulates the bars-replay fill model: orders decided on bar i's close
// fill at bar i+1's open, paying fee_bps plus a flat slippage. Data is
// a seeded synthetic suite: seven correlated assets (market factor +
// idiosyncratic noise) across six 72-bar regimes with 30 warmup bars.
// The baseline is equal-weight buy-and-hold of all seven assets from
// the first live bar. Nothing here is a claim about real markets; it
// measures how the rules behave under stated regimes.

import { createBot, PARAMS } from './main.ts';

const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const START = { FARTCOIN: 1.1, JITOSOL: 240, POPCAT: 0.9, RAY: 3.2, SOL: 210, WETH: 3400, WIF: 2.1 };
const BETA = { FARTCOIN: 1.7, JITOSOL: 1.0, POPCAT: 1.6, RAY: 1.2, SOL: 1.0, WETH: 0.8, WIF: 1.5 };
const VOL = { FARTCOIN: 0.016, JITOSOL: 0.006, POPCAT: 0.015, RAY: 0.009, SOL: 0.007, WETH: 0.006, WIF: 0.014 };
const FEE_BPS = 10, SLIP_BPS = 5, CAPITAL = 10_000_000_000; // micro-USDC

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function gauss(rand) {
  let u = 0, v = 0;
  while (u === 0) u = rand();
  while (v === 0) v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

// Per-bar market drift by regime, as a function of live-bar index.
const REGIMES = {
  bull: () => 0.0035,
  bear: () => -0.003,
  chop: (i) => 0.004 * Math.sin(i / 5),
  crash_recovery: (i) => (i < 18 ? -0.011 : i < 30 ? 0.001 : 0.005),
  rotation: (i) => (i < 36 ? 0.0015 : -0.001),
  flat: () => 0.0002,
};

function genWindow(seed, regime) {
  const rand = rng(seed * 7919 + regime.length * 131);
  const drift = REGIMES[regime];
  const price = { ...START };
  const bars = [];
  const total = 30 + 72;
  for (let i = 0; i < total; i++) {
    const live = i - 30;
    const mkt = (live >= 0 ? drift(live) : 0.001) + gauss(rand) * 0.006;
    const row = [];
    for (const sym of SYMBOLS) {
      const idio = gauss(rand) * VOL[sym];
      const rot = regime === 'rotation' && live >= 0
        ? (['FARTCOIN', 'POPCAT', 'WIF'].includes(sym) ? (live < 36 ? 0.004 : -0.004) : (live < 36 ? -0.001 : 0.002))
        : 0;
      const open = price[sym];
      const close = open * Math.exp(BETA[sym] * mkt + idio + rot);
      const high = Math.max(open, close) * (1 + Math.abs(gauss(rand)) * VOL[sym] * 0.4);
      const low = Math.min(open, close) * (1 - Math.abs(gauss(rand)) * VOL[sym] * 0.4);
      price[sym] = close;
      row.push({
        symbol: sym, o: open.toFixed(6), h: high.toFixed(6), l: low.toFixed(6), c: close.toFixed(6),
        v: '1000', c_depth: [String(400_000_000_000)],
      });
    }
    bars.push(row);
  }
  return bars;
}

function runBot(bars) {
  const hello = {
    type: 'hello', symbols: SYMBOLS.map((symbol) => ({ symbol })),
    caps: { max_open_positions: 5, max_weight_bps: 3500, max_orders_per_bar: 8 },
    fees: { fee_bps: FEE_BPS, min_notional_quote_units: '1000000' }, warmup_bars: 30,
  };
  const bot = createBot(hello);
  let cash = CAPITAL;
  const pos = new Map(); // symbol -> qty (float, price units)
  let pending = [];
  let trades = 0, peak = CAPITAL, maxDd = 0;
  const priceAt = (i, sym) => Number(bars[i].find((b) => b.symbol === sym).o);
  for (let i = 0; i < bars.length; i++) {
    // Fill pending orders at this bar's open.
    for (const o of pending) {
      const px = priceAt(i, o.symbol);
      if (o.side === 'buy') {
        const notional = Number(o.notional_quote_units);
        const cost = notional * (1 + (FEE_BPS + SLIP_BPS) / 10000);
        if (cost <= cash) { cash -= cost; pos.set(o.symbol, (pos.get(o.symbol) || 0) + notional / 1e6 / px); trades += 1; }
      } else {
        const qty = pos.get(o.symbol) || 0;
        if (qty > 0) { cash += qty * px * 1e6 * (1 - (FEE_BPS + SLIP_BPS) / 10000); pos.delete(o.symbol); trades += 1; }
      }
    }
    pending = [];
    let equity = cash;
    for (const [sym, qty] of pos) equity += qty * Number(bars[i].find((b) => b.symbol === sym).c) * 1e6;
    if (equity > peak) peak = equity;
    maxDd = Math.max(maxDd, 1 - equity / peak);
    const batch = {
      type: 'batch', seq: i, bars: bars[i],
      account: {
        cash_quote_units: String(Math.floor(cash)), equity_quote_units: String(Math.floor(equity)),
        positions: [...pos.entries()].map(([symbol, qty]) => ({ symbol, qty: String(Math.floor(qty * 1e9)) })),
      },
    };
    pending = bot.onBatch(batch);
  }
  let finalEquity = cash;
  const last = bars[bars.length - 1];
  for (const [sym, qty] of pos) finalEquity += qty * Number(last.find((b) => b.symbol === sym).c) * 1e6 * (1 - (FEE_BPS + SLIP_BPS) / 10000);
  return { pnl: (finalEquity - CAPITAL) / 1e6, maxDd, trades };
}

function runBuyHold(bars) {
  const first = bars[30], last = bars[bars.length - 1];
  let equity = 0;
  for (const sym of SYMBOLS) {
    const p0 = Number(first.find((b) => b.symbol === sym).o);
    const p1 = Number(last.find((b) => b.symbol === sym).c);
    equity += (CAPITAL / SYMBOLS.length) * (p1 / p0) * (1 - (FEE_BPS + SLIP_BPS) / 10000);
  }
  return (equity - CAPITAL) / 1e6;
}

function evaluate() {
  const rows = [];
  for (const regime of Object.keys(REGIMES)) {
    for (let seed = 1; seed <= 12; seed++) {
      const bars = genWindow(seed, regime);
      const r = runBot(bars);
      const bh = runBuyHold(bars);
      rows.push({ regime, seed, pnl: r.pnl, bh, dd: r.maxDd, trades: r.trades, beat: r.pnl > bh });
    }
  }
  const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
  const medPnl = median(rows.map((r) => r.pnl));
  const medDd = median(rows.map((r) => r.dd));
  const beatRate = rows.filter((r) => r.beat).length / rows.length;
  const guardRate = rows.filter((r) => r.trades >= 8 && r.dd <= 0.25).length / rows.length;
  const score = medPnl + 400 * beatRate - 3000 * medDd + 200 * guardRate;
  return { rows, medPnl, medDd, beatRate, guardRate, score, median };
}

const base = { ...PARAMS };
const variants = [
  ['shipped-v4', {}],
  ['ablation-no-riskon', { riskOnSolRoc: 99 }],
  ['ablation-v1-params', { emaFast: 5, emaSlow: 13, baseShare: 0.12, rankScale: [1.0, 0.8, 0.65, 0.55, 0.5], trailAtr: 2.2, trailAtrProfit: 2.2, cooldown: 2, maxEntriesPerSymbol: 4, minScore: 0, riskOnSolRoc: 99 }],
];
let best = null;
for (const [name, patch] of variants) {
  Object.assign(PARAMS, base, patch);
  const r = evaluate();
  console.log(`${name}: score=${r.score.toFixed(1)} medianPnL=$${r.medPnl.toFixed(2)} beatBH=${(r.beatRate * 100).toFixed(0)}% medianDD=${(r.medDd * 100).toFixed(2)}% guardrail=${(r.guardRate * 100).toFixed(0)}%`);
  if (!best || r.score > best.r.score) best = { name, patch, r };
}
console.log(`\nBEST: ${best.name} ${JSON.stringify(best.patch)}`);
Object.assign(PARAMS, base, best.patch);
const fin = evaluate();
for (const regime of Object.keys(REGIMES)) {
  const rs = fin.rows.filter((x) => x.regime === regime);
  console.log(`${regime}: medianPnL=$${fin.median(rs.map((x) => x.pnl)).toFixed(2)} medianBH=$${fin.median(rs.map((x) => x.bh)).toFixed(2)} beat=${rs.filter((x) => x.beat).length}/12 medianDD=${(fin.median(rs.map((x) => x.dd)) * 100).toFixed(2)}% medianTrades=${fin.median(rs.map((x) => x.trades))}`);
}
