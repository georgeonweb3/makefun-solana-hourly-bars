// Protocol smoke test: builds a deterministic hello + 40 batches
// (10 warmup) with a rising SOL tape, feeds them to `node main.ts`
// twice, and asserts byte-identical replies, one reply per batch,
// sells before buys, and at least one buy order on the rising tape.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const symbols = ['SOL', 'WETH', 'WIF'];
const hello = {
  type: 'hello', symbols: symbols.map((symbol) => ({ symbol })),
  caps: { max_open_positions: 3, max_weight_bps: 4000, max_orders_per_bar: 6 },
  fees: { fee_bps: 10, min_notional_quote_units: '1000000' }, warmup_bars: 10,
};
const lines = [JSON.stringify(hello)];
let price = { SOL: 200, WETH: 3000, WIF: 2 };
for (let i = 0; i < 40; i++) {
  const bars = symbols.map((symbol) => {
    const open = price[symbol];
    const close = open * (1.004 + 0.001 * Math.sin(i / 3));
    price[symbol] = close;
    return { symbol, o: open.toFixed(4), h: (close * 1.002).toFixed(4), l: (open * 0.998).toFixed(4), c: close.toFixed(4), v: '500', c_depth: ['100000000000'] };
  });
  lines.push(JSON.stringify({
    type: 'batch', seq: i, bars,
    account: { cash_quote_units: '10000000000', equity_quote_units: '10000000000', positions: [] },
  }));
}
lines.push(JSON.stringify({ type: 'done' }));
const input = lines.join('\n') + '\n';

function run() {
  const r = spawnSync(process.execPath, [join(here, 'main.ts')], { input, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`exit ${r.status}: ${r.stderr}`);
  return r.stdout;
}
const a = run(), b = run();
if (a !== b) throw new Error('non-deterministic output');
const replies = a.trim().split('\n').map((l) => JSON.parse(l));
if (replies.length !== 40) throw new Error(`expected 40 replies, got ${replies.length}`);
let buys = 0;
for (const r of replies) {
  if (r.type !== 'reply' || !Array.isArray(r.orders)) throw new Error('bad reply shape');
  const sides = r.orders.map((o) => o.side);
  if (sides.lastIndexOf('sell') > sides.indexOf('buy') && sides.includes('buy')) throw new Error('buy before sell');
  buys += sides.filter((s) => s === 'buy').length;
}
if (buys === 0) throw new Error('no buys on a rising tape');
console.log(`SMOKE_OK replies=${replies.length} buys=${buys} deterministic=true`);
