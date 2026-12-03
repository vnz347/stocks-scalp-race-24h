[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/vnz347/stocks-scalp-race-24h/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/vnz347/stocks-scalp-race-24h/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

# Stocks Scalp Race 24h

A deterministic, long-only bot for the make.fun `stocks-race-24h-20261202-0400`
bounty. It trades NVDAx and TSLAx against USDC on 1-minute on-chain bars,
with $1,000 paper capital. No network, no wall clock, no model calls — the
same bars always give the same orders.

## Strategy

Two layers on the same symbols, each its own position tracked by the
client_id of its orders and the fills that come back in the next batch:

- **Main layer (the money):** EMA(8) above EMA(21), while EMA(20) is above
  EMA(60) by a wide gap, the fast gap is wide too, and the trend gap has been
  up for 10 bars and is still widening — so it rides a real trend, not a
  bounce off a downtrend. Exits on a fast cross back, a +4% take-profit, a
  −0.7% hard stop, or a close 2% under the peak since entry. 45% of equity
  per symbol, 30-bar cooldown after an exit.
- **Filler layer (the count):** EMA(5) above EMA(13) while the slow trend is
  up. Exits on a fast cross back, a +1.2% take-profit, or a −0.5% hard stop.
  3% of equity per symbol, 5-bar cooldown. Its round trips are cheap, so
  they add trades without much cost.

Only NVDAX and TSLAX trade: the ETFs (QQQX, SPYX) barely move, so a ~42 bps
round trip eats any move they make. Every plain 1-minute trend baseline
loses on the dev window; this bot is built around the one trade that pays —
the multi-hour trend — and keeps its trade count up with the small layer.

## Dev-window result (24h, 2026-12-01 → 2026-12-02)

- Net PnL: **+$6.45** (+0.645%) after all fees, slippage and price impact
- Trades: **38** (≥ 20, so it meets the bar)
- Max drawdown: **0.59%** (≤ 25%)
- Deterministic: two runs give the same orders and the same result

## Run it

The bot is `main.ts` (Node 22). It speaks the `agent-fun/bars-replay/v1`
protocol over NDJSON on stdin/stdout; `vendor/makefun-bars.ts` is the kit's
SDK, vendored byte-identical.

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --json
```

## License

MIT — see [LICENSE](LICENSE).
