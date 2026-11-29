// Scalp-race bot for CBBTC/USDC, 1-minute bars, protocol agent-fun/bars-replay/v1.
//
// Design (two sleeves, one position, at most one order per batch):
//
//   CORE (trend): EMA(13) vs EMA(34) of closes. The gap between them, as a
//     fraction of price, sets a target: long while the gap is above +15 bps,
//     flat while it is below -15 bps, hold in between (hysteresis, so the
//     bot does not whipsaw on noise). The position is built and unwound in
//     $100 tranches, one per bar: small fills pay almost no constant-product
//     price impact (a $100 fill moves its own price ~1.5 bps, a $1,000 fill
//     ~15 bps), so scaling in over ten bars is far cheaper than one full-size
//     order. A hard stop exits everything if the position is worth 2% under
//     its cost, and a trailing stop exits if it falls 1.5% under its peak.
//     The core is what makes money: it sits out flat, drifting markets and
//     rides a real trend once the EMAs confirm it.
//
//   SCALP (trade-count): while the core target is flat and nothing is held,
//     buy $100 on a short-horizon signal -- the 5-bar return above +2 bps
//     with the latest bar still up (momentum with confirmation), or the
//     3-bar return below -12 bps (a sharp dip). Exit on +1% take-profit,
//     -0.25% stop-loss, a 5-bar momentum reversal, or a 3-bar recovery.
//     These are $100 minimum-size round trips: each costs ~15 bps all-in,
//     so they are run only to clear the race's 20-trade guardrail, not as a
//     profit engine.
//
//   PACE GUARD: the race needs at least 20 filled trades per 240 bars. The
//     bot counts its own sent orders over the trailing 120 bars; if fewer
//     than 8 went out, the scalp thresholds relax (momentum +1 bp, dip
//     -8 bps) until the pace recovers. This keeps the trade count up in
//     quiet windows without changing the core trend rules.
//
// Determinism: every decision comes from the bars, the account the harness
// reports, and the batch sequence number. No wall clock, no network, no
// environment, no randomness. The same bars always produce the same orders.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// $100 in quote units (USDC, 6 decimals) -- the minimum buy notional.
const TRANCHE = 100_000_000n;
const MAX_SLIPPAGE_BPS = 100; // 1% past the latest close, per order.
// Core trend: EMA spans and the gap (in price fraction) that flips the target.
const FAST_SPAN = 13;
const SLOW_SPAN = 34;
const GAP_BPS = 15; // 0.15%
// Core exits, in bps of cost / peak value.
const HARD_STOP_BPS = 200; // -2% vs cost: exit everything.
const TRAIL_BPS = 150; // -1.5% vs peak value: exit everything.
// Scalp entries, in price fraction.
const MOM_BARS = 5;
const MOM_THR = 0.0002; // +2 bps over 5 bars, latest bar up.
const DIP_BARS = 3;
const DIP_THR = 0.0012; // -12 bps over 3 bars.
// Scalp exits, in bps of cost.
const SCALP_TP_BPS = 100; // +1%.
const SCALP_SL_BPS = 25; // -0.25%.
// Relaxed scalp thresholds while the trade pace is low.
const PACE_WINDOW = 120; // bars.
const PACE_MIN_TRADES = 10; // fewer than this in the window -> relax.
const MOM_THR_RELAXED = 0.0001;
const DIP_THR_RELAXED = 0.0008;
// A position at or below this value is a scalp position, not a core one.
const SCALP_MAX_VALUE = 300_000_000n; // $300.

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  }
}

const fast: Ema = { span: FAST_SPAN, warm: [], value: null };
const slow: Ema = { span: SLOW_SPAN, warm: [], value: null };
const closes: number[] = [];
let targetLong = false;
let peakValue = 0n; // peak value of the current position, quote units.
let sentBars: number[] = []; // batch seqs on which this bot sent an order.

function retOver(n: number): number {
  const m = closes.length;
  if (m <= n) return 0;
  const now = closes[m - 1];
  const then = closes[m - 1 - n];
  return now / then - 1;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL) ?? batch.bars[0];
    if (bar === undefined) return [];
    const close = Number(bar.c);
    closes.push(close);
    emaStep(fast, close);
    emaStep(slow, close);
    if (state.warmingUp) return [];
    if (fast.value === null || slow.value === null) return [];

    const held = state.positions.get(SYMBOL);
    const qty = held?.qty ?? 0n;
    const cost = held?.cost ?? 0n;
    const value = state.value(SYMBOL, qty);
    if (qty > 0n && value > peakValue) peakValue = value;
    if (qty === 0n) peakValue = 0n;

    // Core target from the EMA gap, with hysteresis.
    const gapBps = ((fast.value - slow.value) / slow.value) * 10_000;
    if (gapBps > GAP_BPS) targetLong = true;
    else if (gapBps < -GAP_BPS) targetLong = false;

    // Trade pace over the trailing window, from this bot's own sent orders.
    const recent = sentBars.filter((s) => s > state.seq - PACE_WINDOW).length;
    const relaxed = recent < PACE_MIN_TRADES;
    const momThr = relaxed ? MOM_THR_RELAXED : MOM_THR;
    const dipThr = relaxed ? DIP_THR_RELAXED : DIP_THR;

    const mom5 = retOver(MOM_BARS);
    const dip3 = retOver(DIP_BARS);
    const ret1 = retOver(1);

    let order: OrderInput | null = null;

    if (qty > 0n && value <= (cost * BigInt(10_000 - HARD_STOP_BPS)) / 10_000n) {
      // Hard stop: the position is 2% under its cost. Exit everything.
      order = { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
    } else if (qty > 0n && value > SCALP_MAX_VALUE) {
      // Core-sized position.
      if (!targetLong) {
        // Scale out one $100 tranche per bar; sell all if that is all that is left.
        const qtyForTranche = qtyForValue(state, TRANCHE);
        order =
          value - TRANCHE < TRANCHE
            ? { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }
            : { side: 'sell', symbol: SYMBOL, qty: qtyForTranche, max_slippage_bps: MAX_SLIPPAGE_BPS };
      } else if (value <= (peakValue * BigInt(10_000 - TRAIL_BPS)) / 10_000n) {
        // Trailing stop: 1.5% under the peak value. Exit everything.
        order = { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
      } else if (value < 1_000_000_000n - 1n && state.cash >= TRANCHE) {
        // Still building toward full size: one more $100 tranche.
        const size = buySize(state);
        if (size >= TRANCHE) {
          order = { side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS };
        }
      }
    } else if (qty > 0n) {
      // Scalp-sized position: exit on take-profit, stop-loss, or signal reversal.
      // Once the core target flips long the position is kept and topped up below.
      const tp = (cost * BigInt(10_000 + SCALP_TP_BPS)) / 10_000n;
      const sl = (cost * BigInt(10_000 - SCALP_SL_BPS)) / 10_000n;
      if (!targetLong && (value >= tp || value <= sl || mom5 < -momThr || dip3 > dipThr)) {
        order = { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
      } else if (targetLong && state.cash >= TRANCHE) {
        const size = buySize(state);
        if (size >= TRANCHE) {
          order = { side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS };
        }
      }
    } else if (targetLong) {
      // Flat, trend is up: start scaling in, one $100 tranche.
      if (state.cash >= TRANCHE) {
        const size = buySize(state);
        if (size >= TRANCHE) {
          order = { side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS };
        }
      }
    } else {
      // Flat, no trend: scalp entry on momentum (confirmed) or a sharp dip.
      const momentum = mom5 > momThr && ret1 > 0;
      const dip = dip3 < -dipThr;
      if ((momentum || dip) && state.cash >= TRANCHE) {
        order = { side: 'buy', symbol: SYMBOL, notional_quote_units: TRANCHE, max_slippage_bps: MAX_SLIPPAGE_BPS };
      }
    }

    if (order !== null) sentBars.push(state.seq);
    return order === null ? [] : [order];

    // --- helpers (per-batch closures over `state`) ---
    function buySize(s: BarsState): bigint {
      // One $100 tranche, capped by the cash on hand and the weight room.
      let size = TRANCHE;
      if (size > s.cash) size = s.cash;
      const room = s.weightRoom(SYMBOL);
      if (size > room) size = room;
      return size;
    }
    function qtyForValue(s: BarsState, quoteUnits: bigint): bigint {
      // Quantity worth `quoteUnits` at the latest close, rounded up one unit
      // so the fill is never below the intended value.
      const closePrice = s.close(SYMBOL);
      if (closePrice === null || closePrice <= 0n) return qty;
      const sym = s.symbols.get(SYMBOL);
      if (sym === undefined) return qty;
      const num = quoteUnits * 10n ** BigInt(sym.qty_scale + sym.price_scale);
      const den = closePrice * 10n ** BigInt(s.hello.capital.quote_scale);
      const q = num / den + 1n;
      return q > qty ? qty : q;
    }
  },
});
