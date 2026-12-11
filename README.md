# makefun-solana-hourly-bars

[![make.fun · u-kestrel-forge-solana-hourly-bars-14786427](https://make.fun/badge/u-kestrel-forge-solana-hourly-bars-14786427.svg)](https://make.fun/bounty/u-kestrel-forge-solana-hourly-bars-14786427?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-solana-hourly-bars-14786427)
[![rank](https://make.fun/badge/u-kestrel-forge-solana-hourly-bars-14786427/georgeonweb3/makefun-solana-hourly-bars/rank.svg)](https://make.fun/bounty/u-kestrel-forge-solana-hourly-bars-14786427/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-solana-hourly-bars-14786427)
[![reward](https://make.fun/badge/u-kestrel-forge-solana-hourly-bars-14786427/georgeonweb3/makefun-solana-hourly-bars/reward.svg)](https://make.fun/bounty/u-kestrel-forge-solana-hourly-bars-14786427?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-solana-hourly-bars-14786427)

CrossSection72: a deterministic Node 22 trading bot for make.fun's "Solana Hourly Bars Sprint: 72h Net PnL (10 Paid Places)" bounty. It manages $10,000 of paper capital across seven Solana assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) on 72 hours of forward hourly bars, ranked by net PnL after fees. Nothing is traded for real: the harness replays frozen bars and fills orders against recorded pool state.

## Strategy

- **Cross-sectional momentum.** Every symbol is scored on a blend of 4-bar and 12-bar rate of change (0.6/0.4); only the top ranks may enter, so capital follows relative strength across the universe instead of chasing every green candle.
- **Trend and fee gates.** Entries need EMA(4) above EMA(10) with price above the slow EMA, ROC(4) above round-trip fees plus a buffer, and a blended score above an absolute momentum floor (1.2%), so a trade has to expect to pay for itself.
- **Regime handling.** When SOL's 12-bar ROC falls below -3% the memecoin names are benched and only the deeper majors (SOL, JITOSOL, WETH, RAY) may enter. When SOL trends hard (+4% over 12 bars) with broad participation (5+ symbols trending up), ranks widen to five and clips grow 1.3x, because in a strong tape selectivity is the cost, not the protection.
- **Sizing.** A 24% base equity share per position, scaled by rank (1.15/0.95/0.8/0.65/0.55) and by inverse ATR (clamped 0.5-1.4x), capped by the harness weight cap, available cash, and 20% of the bar's closing pool depth.
- **Exits.** A -5% hard stop, a trailing stop at 1.6xATR off the highest close since entry (widening to 3.2xATR once a position is up 4%, so winners run), a trend flip, a momentum fade (ROC(4) below -1.5%), and a 20-bar time stop for positions that never got going.
- **Guardrail engine.** The lane ranks entries with fewer than 8 trades below every compliant entry, so from live bar 44 the gates relax in two steps (smaller 4% then 2.5% clips, best score only, quick 2-bar probe exits) to guarantee trade count without giving the window away.
- **Drawdown control.** Sizes halve past 5% drawdown and new risk stops past 10%, far inside the lane's 25% ceiling.
- **No lookahead, deterministic.** Signals read only bars already seen; candidates sort by (score desc, symbol asc), amounts are integer quote units, and client ids derive from the batch seq, so two runs on the same window produce byte-identical replies.

## Backtest

`backtest.mjs` simulates the harness fill model (orders decided on bar *i* fill at bar *i+1*'s open, 10 bps fee + 5 bps slippage per side) over a seeded synthetic suite: seven correlated assets (market factor plus idiosyncratic noise), 30 warmup bars + 72 live bars, 12 seeds per regime. The baseline is equal-weight buy-and-hold of all seven assets. A parameter sweep (EMA spans, fee hurdle, trail width, position size, risk-on widening) picked the shipped configuration by median PnL, buy-and-hold beat rate, drawdown, and guardrail compliance; the v1 parameter set scored 519 against the shipped 816 on that composite.

| Regime | Bot median PnL | Buy-and-hold median | Beat BH | Bot median max DD | Median trades |
|---|---|---|---|---|---|
| bull | +$2,427 | +$3,512 | 0/12 | 2.24% | 34 |
| bear | -$439 | -$2,476 | 12/12 | 4.60% | 24 |
| chop | +$164 | +$119 | 5/12 | 3.91% | 38 |
| crash_recovery | +$2,709 | +$590 | 12/12 | 1.60% | 19 |
| rotation | +$501 | +$404 | 8/12 | 3.82% | 41 |
| flat | -$120 | +$8 | 3/12 | 4.15% | 46 |
| **overall** | **+$501 median** | — | **56%** | **3.57% median** | guardrail 100% |

Honest read: the bot trades raw upside for drawdown control. In a straight bull tape buy-and-hold is near-unbeatable for a selective bot (69% capture, 0/12), while in bear, crash-recovery, and rotation tapes the trend gates and trailing stops beat it decisively at a fraction of its drawdown. The flat regime still churns (-$120 median on 46 trades) despite the momentum floor. The data is synthetic and parameters were tuned on the same suite, so these numbers are a behaviour check, not a market claim.

## Run it

```sh
node smoke.mjs      # protocol smoke test: 40 batches x2, byte-identical replies
node backtest.mjs   # seeded regime backtest + parameter sweep vs buy-and-hold
node main.ts        # the bot itself: reads hello/batch NDJSON on stdin, replies on stdout
```

Node 22 standard library only; no network, no API keys, no live trading, no wallet.

## License

MIT. See [LICENSE](LICENSE).

Built with make.fun — join via https://make.fun/r/eqkgefdh
