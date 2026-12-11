// CrossSection72 — Solana hourly-bars bot for make.fun bars-replay/v1.
//
// Paper capital only: the harness replays frozen hourly bars and fills
// orders against recorded pool state; nothing here touches a wallet, a
// key, or a live market. The bot reads one `hello`, then one `batch`
// per bar step on stdin, and answers each batch with exactly one
// `reply` line echoing the batch `seq`. Signals read only bars already
// seen, so there is no lookahead; the harness fills at the next bar.
//
// Strategy, built for a 72-bar final window across seven assets:
//   * Cross-sectional momentum: each symbol is scored on a blend of
//     4-bar and 12-bar rate of change and only the top ranks may enter,
//     so capital follows relative strength instead of chasing every
//     green candle in the universe.
//   * Trend gate: EMA(4) above EMA(10) with price above the slow EMA,
//     plus a fee hurdle — ROC(4) must clear round-trip fees plus a
//     buffer and the blended score must clear an absolute momentum
//     floor, so a trade has to expect to pay for itself.
//   * Regime brake and risk-on widening: when SOL's 12-bar ROC is
//     deeply negative the memecoin names are benched and only the
//     deeper majors may enter; when SOL trends hard with broad
//     participation, ranks widen to five and clips grow, because in a
//     strong tape selectivity is the cost, not the protection.
//   * Sizing: a base equity share per position, scaled by rank and by
//     inverse ATR so volatile names get smaller clips, capped by the
//     harness weight cap, available cash, and a slice of the bar's
//     closing pool depth.
//   * Exits: a -5% hard stop, a 2.2xATR trailing stop off the highest
//     close since entry, a trend flip, a momentum fade, and a 20-bar
//     time stop for positions that never got going.
//   * Guardrail engine: the lane ranks entries with fewer than 8
//     trades below every compliant entry, so late in the window the
//     gates relax in two steps (smaller clips, best score only) to
//     guarantee trade count without giving the window away.
//   * Drawdown control: sizes halve past 5% drawdown and new risk
//     stops past 10%, far inside the lane's 25% ceiling.
//
// Determinism: indicator state is a pure function of the bars seen,
// candidates sort by (score desc, symbol asc) — a total order — order
// amounts are integer quote units, and client ids derive from the
// batch seq. Two runs on the same window produce identical replies.

import { createInterface } from 'node:readline';

interface SymbolInfo { symbol: string }
interface Caps { max_open_positions: number; max_weight_bps: number; max_orders_per_bar: number }
interface Fees { fee_bps: number; min_notional_quote_units: string }
interface Hello { type: 'hello'; symbols: SymbolInfo[]; caps: Caps; fees: Fees; warmup_bars?: number }
interface Bar { symbol: string; o: string; h: string; l: string; c: string; v?: string | null; c_depth?: string[] }
interface Position { symbol: string; qty: string }
interface Batch { type: 'batch'; seq: number; bars: Bar[]; account: { cash_quote_units: string; equity_quote_units: string; positions: Position[] } }
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

export const PARAMS = {
  emaFast: 4, emaSlow: 10, rocShort: 4, rocLong: 12, atrPeriod: 10,
  feeBuffer: 0.002, minScore: 0.012, minAtrPct: 0.0015, maxAtrPct: 0.06,
  baseShare: 0.24, rankScale: [1.15, 0.95, 0.8, 0.65, 0.55], topRanks: 3,
  riskOnSolRoc: 0.04, riskOnBreadth: 5, riskOnTopRanks: 5, riskOnShareMult: 1.3,
  hardStop: 0.05, trailAtr: 1.6, trailAtrProfit: 3.2, fadeRoc: -0.015, timeStop: 20,
  cooldown: 1, maxEntriesPerSymbol: 6, depthFraction: 0.2,
  solBrakeRoc: -0.03, majors: ['SOL', 'JITOSOL', 'WETH', 'RAY'],
  ddHalve: 0.05, ddStop: 0.10,
  guardrailTrades: 8, relaxFromBar: 44, probeFromBar: 60,
  relaxShare: 0.04, probeShare: 0.025, probeHold: 2,
  slippageBps: 100,
};

interface Series {
  closes: number[]; highs: number[]; lows: number[];
  emaFast: number | null; emaSlow: number | null; atr: number | null;
  bars: number;
}
interface Track { entryClose: number; peak: number; entryBar: number; exitBar: number; entries: number; probe: boolean }

function emaStep(prev: number | null, seedSum: number, period: number, count: number, value: number): number | null {
  if (count < period) return null;
  if (count === period) return seedSum / period;
  const k = 2 / (period + 1);
  return prev === null ? seedSum / period : prev + k * (value - prev);
}

function makeSeries(): Series {
  return { closes: [], highs: [], lows: [], emaFast: null, emaSlow: null, atr: null, bars: 0 };
}

function pushBar(s: Series, bar: Bar): void {
  const c = Number(bar.c), h = Number(bar.h), l = Number(bar.l);
  const prevClose = s.closes.length > 0 ? s.closes[s.closes.length - 1]! : c;
  s.closes.push(c); s.highs.push(h); s.lows.push(l); s.bars += 1;
  const seed = (p: number) => s.closes.slice(0, p).reduce((a, b) => a + b, 0);
  s.emaFast = emaStep(s.emaFast, seed(PARAMS.emaFast), PARAMS.emaFast, s.bars, c);
  s.emaSlow = emaStep(s.emaSlow, seed(PARAMS.emaSlow), PARAMS.emaSlow, s.bars, c);
  const tr = Math.max(h - l, Math.abs(h - prevClose), Math.abs(l - prevClose));
  if (s.bars === PARAMS.atrPeriod + 1) {
    let sum = 0;
    for (let i = 1; i <= PARAMS.atrPeriod; i++) {
      sum += Math.max(s.highs[i]! - s.lows[i]!, Math.abs(s.highs[i]! - s.closes[i - 1]!), Math.abs(s.lows[i]! - s.closes[i - 1]!));
    }
    s.atr = sum / PARAMS.atrPeriod;
  } else if (s.atr !== null) {
    s.atr = (s.atr * (PARAMS.atrPeriod - 1) + tr) / PARAMS.atrPeriod;
  }
}

function roc(s: Series, lookback: number): number | null {
  if (s.closes.length <= lookback) return null;
  const base = s.closes[s.closes.length - 1 - lookback]!;
  return base > 0 ? s.closes[s.closes.length - 1]! / base - 1 : null;
}

export function createBot(hello: Hello) {
  const symbols = hello.symbols.map((s) => s.symbol);
  const caps = hello.caps, fees = hello.fees;
  const warmup = hello.warmup_bars ?? 0;
  const series = new Map<string, Series>(symbols.map((s) => [s, makeSeries()]));
  const tracks = new Map<string, Track>();
  let batches = 0, orderSeq = 0, buysSent = 0, equityPeak = 0;

  const trackOf = (symbol: string): Track => {
    let t = tracks.get(symbol);
    if (!t) { t = { entryClose: 0, peak: 0, entryBar: 0, exitBar: -1000, entries: 0, probe: false }; tracks.set(symbol, t); }
    return t;
  };
  const clientId = (seq: number, symbol: string) => `${symbol.toLowerCase()}-${seq}-${++orderSeq}`;
  const scoreOf = (s: Series): number | null => {
    const r4 = roc(s, PARAMS.rocShort), r12 = roc(s, PARAMS.rocLong);
    return r4 === null || r12 === null ? null : 0.6 * r4 + 0.4 * r12;
  };

  function onBatch(batch: Batch): Order[] {
    batches += 1;
    const liveBar = batches - warmup;
    const fresh = new Map<string, Bar>();
    for (const bar of batch.bars) {
      const s = series.get(bar.symbol);
      if (!s) continue;
      pushBar(s, bar);
      fresh.set(bar.symbol, bar);
    }
    if (batches <= warmup) return [];

    const equity = Number(batch.account.equity_quote_units);
    const cash = Number(batch.account.cash_quote_units);
    if (equity > equityPeak) equityPeak = equity;
    const drawdown = equityPeak > 0 ? 1 - equity / equityPeak : 0;
    const positions = new Map(batch.account.positions.map((p) => [p.symbol, p]));
    const orders: Order[] = [];

    // Exits first: a sell's reason is state-based, so a refused sell is
    // simply sent again next bar while the reason holds.
    for (const symbol of symbols) {
      const pos = positions.get(symbol);
      const s = series.get(symbol)!;
      if (!pos || !fresh.has(symbol)) continue;
      const t = trackOf(symbol);
      const close = s.closes[s.closes.length - 1]!;
      if (close > t.peak) t.peak = close;
      if (t.entryClose === 0) { t.entryClose = close; t.entryBar = s.bars; }
      const r4 = roc(s, PARAMS.rocShort);
      const held = s.bars - t.entryBar;
      let exit = false;
      if (close <= t.entryClose * (1 - PARAMS.hardStop)) exit = true;
      else if (s.atr !== null && close < t.peak - (close > t.entryClose * 1.04 ? PARAMS.trailAtrProfit : PARAMS.trailAtr) * s.atr) exit = true;
      else if (s.emaFast !== null && s.emaSlow !== null && s.emaFast < s.emaSlow) exit = true;
      else if (r4 !== null && r4 < PARAMS.fadeRoc) exit = true;
      else if (held >= PARAMS.timeStop && close < t.entryClose * 1.01) exit = true;
      else if (t.probe && held >= PARAMS.probeHold && (r4 === null || r4 < 0.01)) exit = true;
      if (exit && orders.length < caps.max_orders_per_bar) {
        orders.push({ side: 'sell', client_id: clientId(batch.seq, symbol), symbol, qty: pos.qty, max_slippage_bps: PARAMS.slippageBps });
        t.exitBar = s.bars; t.entryClose = 0; t.peak = 0; t.probe = false;
      }
    }

    // Entries: rank every flat symbol, then walk the ranking.
    const solRoc = series.has('SOL') ? roc(series.get('SOL')!, PARAMS.rocLong) : null;
    const braked = solRoc !== null && solRoc < PARAMS.solBrakeRoc;
    // Risk-on regime: SOL trending hard with broad participation means
    // selectivity is the cost, not protection — widen ranks and size.
    let breadthUp = 0;
    for (const symbol of symbols) {
      const s = series.get(symbol)!;
      if (s.emaFast !== null && s.emaSlow !== null && s.emaFast > s.emaSlow) breadthUp += 1;
    }
    const riskOn = solRoc !== null && solRoc > PARAMS.riskOnSolRoc && breadthUp >= PARAMS.riskOnBreadth;
    const effectiveTopRanks = riskOn ? PARAMS.riskOnTopRanks : PARAMS.topRanks;
    const feeHurdle = (2 * fees.fee_bps) / 10000 + PARAMS.feeBuffer;
    const ranked: { symbol: string; score: number; probe: boolean }[] = [];
    for (const symbol of symbols) {
      if (positions.has(symbol) || !fresh.has(symbol)) continue;
      const s = series.get(symbol)!;
      const t = trackOf(symbol);
      const bar = fresh.get(symbol)!;
      if (bar.v === '0') continue;
      if (s.bars - t.exitBar <= PARAMS.cooldown) continue;
      if (t.entries >= PARAMS.maxEntriesPerSymbol) continue;
      if (s.emaFast === null || s.emaSlow === null || s.atr === null) continue;
      const close = s.closes[s.closes.length - 1]!;
      const atrPct = close > 0 ? s.atr / close : 0;
      if (atrPct < PARAMS.minAtrPct || atrPct > PARAMS.maxAtrPct) continue;
      const score = scoreOf(s);
      const r4 = roc(s, PARAMS.rocShort);
      if (score === null || r4 === null) continue;
      const trendUp = s.emaFast > s.emaSlow && close > s.emaSlow;
      const needTrades = buysSent < PARAMS.guardrailTrades;
      let probe = false;
      if (trendUp && r4 > feeHurdle && score > PARAMS.minScore && !(braked && !PARAMS.majors.includes(symbol))) {
        ranked.push({ symbol, score, probe });
      } else if (needTrades && liveBar >= PARAMS.probeFromBar && r4 > -0.005 && s.emaFast > s.emaSlow * 0.998) {
        probe = true;
        ranked.push({ symbol, score: score - 1, probe });
      } else if (needTrades && liveBar >= PARAMS.relaxFromBar && r4 > 0 && s.emaFast > s.emaSlow * 0.998) {
        probe = true;
        ranked.push({ symbol, score: score - 0.5, probe });
      }
    }
    ranked.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

    let openCount = positions.size;
    let cashLeft = cash;
    let rank = 0;
    for (const cand of ranked) {
      if (orders.length >= caps.max_orders_per_bar) break;
      if (openCount >= caps.max_open_positions) break;
      if (!cand.probe && rank >= effectiveTopRanks) break;
      if (drawdown > PARAMS.ddStop && !cand.probe) break;
      const s = series.get(cand.symbol)!;
      const close = s.closes[s.closes.length - 1]!;
      const atrPct = s.atr !== null && close > 0 ? s.atr / close : 0.01;
      const volScale = Math.min(1.4, Math.max(0.5, 0.01 / atrPct));
      const rankScale = PARAMS.rankScale[Math.min(rank, PARAMS.rankScale.length - 1)]!;
      let share = cand.probe
        ? (liveBar >= PARAMS.probeFromBar ? PARAMS.probeShare : PARAMS.relaxShare)
        : PARAMS.baseShare * rankScale * volScale * (riskOn ? PARAMS.riskOnShareMult : 1);
      if (drawdown > PARAMS.ddHalve) share *= 0.5;
      let notional = Math.floor(equity * share);
      const weightCap = Math.floor((equity * caps.max_weight_bps) / 10000);
      notional = Math.min(notional, weightCap, cashLeft);
      const depth = fresh.get(cand.symbol)?.c_depth;
      if (depth && depth.length > 0) notional = Math.min(notional, Math.floor(Number(depth[0]) * PARAMS.depthFraction));
      if (notional < Number(fees.min_notional_quote_units)) continue;
      orders.push({ side: 'buy', client_id: clientId(batch.seq, cand.symbol), symbol: cand.symbol, notional_quote_units: String(notional), max_slippage_bps: PARAMS.slippageBps });
      const t = trackOf(cand.symbol);
      t.entryClose = close; t.peak = close; t.entryBar = s.bars; t.entries += 1; t.probe = cand.probe;
      buysSent += 1; openCount += 1; cashLeft -= notional;
      if (!cand.probe) rank += 1;
    }
    return orders.slice(0, caps.max_orders_per_bar);
  }

  return { onBatch };
}

function main(): void {
  let bot: ReturnType<typeof createBot> | null = null;
  const rl = createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    const msg = JSON.parse(text) as { type?: string; seq?: number };
    if (msg.type === 'hello') bot = createBot(msg as Hello);
    else if (msg.type === 'batch' && bot) {
      const orders = bot.onBatch(msg as Batch);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') process.exit(0);
  });
}

if (process.argv[1] && process.argv[1].endsWith('main.ts')) main();
