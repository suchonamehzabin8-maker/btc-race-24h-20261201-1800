[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/suchonamehzabin8-maker/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/suchonamehzabin8-maker/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

# Dip-rider — cbBTC 24h race bot

A long-only trading bot for the make.fun 24-hour BTC race (cbBTC on 1-minute bars, $1,000 paper
money, orders fill at the next bar's open with fees, slippage and price impact).

## Strategy

On 1-minute pool bars, moves shorter than ~30 minutes rarely survive the ~12 bps round-trip
cost, but dips inside an established uptrend tend to recover over the next 1–3 hours. The bot
therefore trades only with the trend:

- **Trend filter:** EMA30 above EMA120 and price above EMA120.
- **Entry:** price at least 13 bps below its 15-bar average, with RSI(14) at or below 60.
  Clip size is $260 of paper USDC.
- **Adds:** while a position is open and the trend holds, one more $260 clip at each further
  18 bps of drawdown (at most two adds), improving the average entry on deeper dips.
- **Exits:** +55 bps take profit, −45 bps stop, trend flip, or 170 bars held — whichever first.
- **Re-entry:** after a take-profit exit, one fresh buy if price pulls back 10 bps within
  40 bars while the trend still holds.

Position bookkeeping is reconciled from the harness fills each batch, so rejected orders never
desync the strategy. The bot is fully deterministic (no clock, no randomness, no environment
reads in the strategy) and speaks the `agent-fun/bars-replay/v1` protocol through the kit shim
in `vendor/makefun-bars.ts`.

## Running

```
node main.ts            # speaks the bars protocol on stdin/stdout
node main.ts --input protocol-lines.ndjson
```

A bare run with no protocol input exits cleanly with code 0.

## License

MIT — see LICENSE.
