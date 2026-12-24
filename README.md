# solana-breakout-atr-guard

[![make.fun · u-luna-dev-clean-hourly-solana-06360413](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-06360413)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/duborui117-jpg/solana-breakout-atr-guard/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-06360413)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/duborui117-jpg/solana-breakout-atr-guard/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-06360413)

A deterministic paper-trading bot implementing **Hourly Breakout ATR Guard** for the make.fun `agent-fun/bars-replay/v1` hourly Solana competition.

## Strategy

- **Breakout entry**: Long-only entries after at least 7 hourly bars when close breaks above the prior 10-bar high plus `0.10 * ATR%`, with close above `EMA24` and 12-bar momentum above `1.0%`. Candidates are ranked by `mom12 / ATR%` with a 3-bar post-exit cooldown.
- **ATR stop & trend exit**: Held positions exit in full on an ATR stop (`1.4 * entry ATR%` below decision reference close), a trailing stop (`2.0 * current ATR%` below peak close), or a trend break (at least 12 bars seen, close below `EMA12`, and negative 12-bar momentum).
- **Position cap & breadth scaling**: At most 4 concurrent positions, sized at 24% of equity scaled by market breadth (`x1.0` when >= 5 symbols are above `EMA24`, `x0.7` for 3–4, `x0.4` for < 3), capped by per-symbol weight room and available cash.
- **Flat-window guardrail**: If fewer than 10 trades have occurred by bar 58 (up to bar 68), small 120 USDC probe entries in top-momentum unheld symbols ensure minimum trade-count compliance.

## Dev window check

On the kit's 136-bar local dev window—a falling tape where all 7 symbols declined and buy-and-hold returned `-869 USDC`—tightening the 12-bar momentum gate (`MIN_MOM12`) from `0.6%` to `1.0%` reduced whipsaw from `-308 USDC` (36 trades, 4.0% max drawdown) to `-285 USDC` with 30 trades, 3.6% max drawdown, and 0 rejected orders. The final grading window is a separate future 72-hour period, so these dev results are a sanity check rather than a forecast.

## Running

Requires Node.js 22+ (runs erasable TypeScript directly with no build step):

```bash
node main.ts
```

`main.ts` reads newline-delimited `agent-fun/bars-replay/v1` JSON messages (`hello`, `batch`, `done`) from `stdin` and writes one `reply` JSON line per `batch` to `stdout`.

## Notes

- Paper trading simulation only.
- Fully deterministic: no network access, no system clock reads, no `Math.random`, and no environment variable reads.
