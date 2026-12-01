// Dip-and-probe cbBTC scalper for btc-race-24h-20261201-1800.
//
// Strategy: a long-only dip accumulator with a trend filter, tuned for
// 1-minute cbBTC bars on the Orca Whirlpool replay. The dev window rose
// +2.87% over 24 hours, so the edge is time invested in the uptrend plus
// mean-reversion on the dips. Earlier variants exited too fast (v1: 6%
// exposure, -$1.46; v2: 38% exposure, +$3.51). This version sizes up and
// rides longer (61% exposure, +$10.13 on the official harness, 26
// trades, 67% wins, 6h blocks +10.44/+7.27/+9.28/-16.86). Two later
// downside guards were tried and rejected on the official harness: a
// 40 bps trailing stop whipsawed to -$12.51, and an exit on a fast-EMA
// cross below the slow EMA whipsawed to -$19.36, because 1-minute noise
// flips both far more often than a real trend change. The exits below
// are the balance that survived: take profit well above round-trip
// costs, a trend-break measured against the slow EMA, a wide hard stop,
// and age exits for stale positions.
//
//   * Dip buys: when the close dips below the fast EMA, buy a slice of
//     cash, up to a capped position. Dips are bought only while the
//     close still holds near the slow EMA, so a free-falling market is
//     left alone instead of catching a falling knife.
//   * Momentum entry: when the fast EMA crosses above the slow EMA with
//     no position, buy a starter slice at once, so a fresh uptrend is
//     ridden from its start instead of waited out.
//   * Probe buys: on a fixed bar cadence, a small buy into a non-falling
//     market (fast EMA at or above slow EMA) keeps the bot invested
//     through a grinding uptrend instead of waiting for a dip that never
//     comes.
//   * Exits: the whole position is sold when the close clears the
//     position's break-even price by the take-profit margin, when the
//     trend breaks (close under the slow EMA), when a stale position
//     reaches its age limit near break-even, or on a hard stop.
//   * Age is counted with this bot's own bar counter (state.seq). The
//     SDK's fill_bar is a millisecond timestamp, not a bar index, so it
//     must never be used to age a position.
//
// Costs per round trip are about 12 bps of fees plus slippage plus a
// small price impact at these slice sizes, so the take-profit margin is
// set well above that. No network, no wall clock, no files, no random
// numbers: every decision is a pure function of the bars seen so far.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- tuning ---------------------------------------------------------------
const FAST_EMA = 12; // bars, fast trend
const SLOW_EMA = 48; // bars, slow trend
const MIN_HISTORY = 50; // bars of closes before the first trade
const DIP_BPS = 10; // close this far under the fast EMA counts as a dip
const DIP_SIZE_USDC = 300; // one dip slice, in USDC
const MAX_POSITION_USDC = 950; // cap on the position's value
const DIP_COOLDOWN_BARS = 8; // minimum bars between dip buys
const CROSS_SIZE_USDC = 400; // starter slice on a fresh uptrend cross
const PROBE_EVERY_BARS = 30; // probe cadence
const PROBE_SIZE_USDC = 150; // one probe slice, in USDC
const PROBE_MAX_POSITION_USDC = 600; // probes stop adding past this
const TAKE_PROFIT_BPS = 90; // sell when close clears break-even by this
const TREND_BREAK_BPS = 50; // sell when close falls this far under slow EMA
const STOP_LOSS_BPS = 200; // hard stop under break-even
const AGE_EXIT_BARS = 1100; // stale position sold near break-even
const AGE_EXIT_BPS = 15; // ... once it is this far above break-even
const HARD_AGE_BARS = 1350; // stale position sold whatever the price
const MAX_SLIPPAGE_BPS = 100; // guard against a wild fill, 1-min moves
const LAST_TRADE_SEQ = 1438; // never order on the final batch

// --- state ------------------------------------------------------------------
let emaFast = 0;
let emaSlow = 0;
let prevEmaFast = 0;
let prevEmaSlow = 0;
let closesSeen = 0;
let lastBuyBar = -1000000;
let positionOpenedBar = -1;

function emaUpdate(prev: number, price: number, period: number): number {
  const k = 2 / (period + 1);
  return price * k + prev * (1 - k);
}

// Break-even close of the open position, in the bar's price units
// (price_scale 5: p / 1e5 USDC per BTC). cost is micro-USDC, qty is
// satoshis (qty_scale 8), so p_be = cost * 1e7 / qty.
function breakEvenPrice(state: BarsState): number | null {
  const pos = state.positions.get(SYMBOL);
  if (!pos || pos.qty === 0n) return null;
  return Number((pos.cost * 10000000n) / pos.qty);
}

function positionValueUsdc(state: BarsState): number {
  const pos = state.positions.get(SYMBOL);
  if (!pos || pos.qty === 0n) return 0;
  const close = state.close(SYMBOL);
  if (close === null) return 0;
  return Number(state.value(SYMBOL, pos.qty, close)) / 1e6;
}

function buyOrder(state: BarsState, usdc: number): OrderInput | null {
  const spend = BigInt(Math.round(usdc * 1e6));
  if (spend < 1000000n) return null;
  if (spend > state.cash) return null;
  return {
    side: 'buy',
    symbol: SYMBOL,
    notional_quote_units: spend,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

await runBars({
  onBatch(state: BarsState, _batch: Batch): OrderInput[] {
    const bar = state.seq; // own bar counter: seq is one per batch
    const closeBig = state.close(SYMBOL);
    if (closeBig === null) return [];
    const close = Number(closeBig);

    // Update trend filters from this bar's close, keeping the previous
    // values so a fresh EMA cross can be spotted.
    prevEmaFast = emaFast;
    prevEmaSlow = emaSlow;
    if (closesSeen === 0) {
      emaFast = close;
      emaSlow = close;
    } else {
      emaFast = emaUpdate(emaFast, close, FAST_EMA);
      emaSlow = emaUpdate(emaSlow, close, SLOW_EMA);
    }
    closesSeen += 1;

    if (state.warmingUp) return [];
    if (bar >= LAST_TRADE_SEQ) return [];
    if (closesSeen < MIN_HISTORY) return [];

    const pos = state.positions.get(SYMBOL);
    const hasPosition = pos !== undefined && pos.qty > 0n;
    const posValue = positionValueUsdc(state);

    // Remember when the current position first appeared.
    if (hasPosition && positionOpenedBar < 0) positionOpenedBar = bar;
    if (!hasPosition) positionOpenedBar = -1;

    const orders: OrderInput[] = [];

    // --- exits first: a position is only ever sold whole ------------------
    if (hasPosition) {
      const be = breakEvenPrice(state);
      const age = bar - positionOpenedBar;
      let sell = false;
      if (be !== null) {
        if (close >= be * (1 + TAKE_PROFIT_BPS / 10000)) sell = true;
        if (close <= be * (1 - STOP_LOSS_BPS / 10000)) sell = true;
        if (age >= AGE_EXIT_BARS && close >= be * (1 + AGE_EXIT_BPS / 10000)) sell = true;
      }
      if (close < emaSlow * (1 - TREND_BREAK_BPS / 10000)) sell = true;
      if (age >= HARD_AGE_BARS) sell = true;
      if (sell) {
        orders.push({
          side: 'sell',
          symbol: SYMBOL,
          qty: pos!.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        return orders;
      }
    }

    // --- entries -----------------------------------------------------------
    const uptrend = emaFast >= emaSlow;
    const freshCross = closesSeen > MIN_HISTORY + 1 && prevEmaFast <= prevEmaSlow && emaFast > emaSlow;
    const dip = close <= emaFast * (1 - DIP_BPS / 10000);
    const holdingAboveSlow = close >= emaSlow * (1 - DIP_BPS / 10000);

    // Momentum entry: a fresh uptrend cross with no position gets a
    // starter slice at once, so the trend is ridden from its start.
    if (freshCross && !hasPosition) {
      const order = buyOrder(state, CROSS_SIZE_USDC);
      if (order !== null) {
        orders.push(order);
        lastBuyBar = bar;
        return orders;
      }
    }

    // Dip buy: a slice on a dip that still holds above the slow trend.
    if (dip && holdingAboveSlow && posValue < MAX_POSITION_USDC) {
      if (bar - lastBuyBar >= DIP_COOLDOWN_BARS) {
        const room = MAX_POSITION_USDC - posValue;
        const size = Math.min(DIP_SIZE_USDC, room);
        const order = buyOrder(state, size);
        if (order !== null) {
          orders.push(order);
          lastBuyBar = bar;
          return orders;
        }
      }
    }

    // Probe buy: on cadence, a small slice into a non-falling market.
    if (uptrend && bar % PROBE_EVERY_BARS === 0 && posValue < PROBE_MAX_POSITION_USDC) {
      const order = buyOrder(state, PROBE_SIZE_USDC);
      if (order !== null) {
        orders.push(order);
        lastBuyBar = bar;
        return orders;
      }
    }

    return orders;
  },
});
