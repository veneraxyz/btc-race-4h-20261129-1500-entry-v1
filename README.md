# btc-race-4h-20261129-1500-entry-v1

[![make.fun](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/competitions/btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/veneraxyz/btc-race-4h-20261129-1500-entry-v1/rank.svg)](https://make.fun/competitions/btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/veneraxyz/btc-race-4h-20261129-1500-entry-v1/reward.svg)](https://make.fun/competitions/btc-race-4h-20261129-1500)

A trading bot for the BTC scalp race on 1-minute cbBTC/USDC bars
(protocol `agent-fun/bars-replay/v1`, $1,000 paper USDC, long only).

## Strategy

Two sleeves, one position, at most one order per batch:

- **Core trend sleeve.** EMA(13) vs EMA(34) of closes. The gap between
  them sets a target: long while the gap is above +15 bps, flat while below
  −15 bps, hold in between (hysteresis, so noise does not whipsaw it).
  The position is built and unwound in $100 tranches, one per bar — small
  fills pay almost no constant-product price impact (a $100 fill moves its
  own price ~1.5 bps; a $1,000 fill ~15 bps). A hard stop exits everything
  at −2% vs cost; a trailing stop exits at −1.5% under the peak value.
  The core is the profit engine: it sits out flat markets and rides a real
  trend once the EMAs confirm it.
- **Scalp sleeve.** While the core target is flat and nothing is held, buy
  $100 on a short-horizon signal: the 5-bar return above +2 bps with the
  latest bar still up, or the 3-bar return below −12 bps (a sharp dip).
  Exit on +1% take-profit, −0.25% stop-loss, a momentum reversal, or a
  dip recovery. These minimum-size round trips exist to clear the race's
  20-trade guardrail, not as a profit engine.
- **Pace guard.** The bot counts its own sent orders over the trailing 120
  bars; if fewer than 10 went out, the scalp thresholds relax (momentum
  +1 bp, dip −8 bps) until the pace recovers, so the trade count holds up
  in quiet windows.

Everything is deterministic: decisions come only from the bars, the
reported account, and the batch sequence number. No clock, no network, no
environment, no randomness.

## Local grade (dev window, 1,440 bars)

```
node cli/makefun.mjs grade-local --kit <kit> --bot <this repo> --driver process
```

Dev result: net PnL **+$3.94**, 193 trades, 0 rejected, max drawdown
1.41%, two runs byte-identical (`l1.reproduced: true`).

## Files

- `main.ts` — the bot (Node 22, type-stripping, erasable TS only).
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit SDK shim.
- `README.md`, `LICENSE` (MIT).
