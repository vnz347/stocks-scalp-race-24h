// SPDX-License-Identifier: MIT
// Stocks race bot: two layers on the same symbols, long only.
//
// The dev window punishes fast trading: a full round trip costs about
// 42 bps, and every plain 1-minute trend baseline loses on it. The one
// trade that pays is the big multi-hour trend (NVDAX rallied +4.5% on the
// dev day), so the main layer waits for a strong slow trend and rides it,
// and a small fast layer adds the trades the main layer is too slow to
// make. Both layers are their own position in a symbol, tracked by the
// client_id of each order and the fills that come back in the next batch.
//
// Main layer (the money): EMA(8) above EMA(21), while EMA(20) is above
// EMA(60) by a wide gap, the fast gap is wide too, and the trend gap has
// been up for 10 bars and is still widening. Exits the whole main position
// on a fast cross back, a +4% take-profit, a -0.7% hard stop, or a close 2%
// under the peak since entry. 40% of equity per symbol, 30-bar cooldown
// after an exit so a stop-out is not bought straight back.
//
// Filler layer (the count): EMA(5) above EMA(13) while the slow trend is
// up. Exits on a fast cross back, a +0.8% take-profit, or a -0.5% hard
// stop. 5% of equity per symbol, 5-bar cooldown. Its round trips are
// cheap, so they add trades without much cost.
//
// Only NVDAX and TSLAX trade: the ETFs barely move, so a 42 bps round
// trip eats any move they make.
//
//   - Each EMA starts as the mean of its first span of closes, then moves
//     2 / (span + 1) of the way to each new close. All float64 on + - * /
//     alone, each correctly rounded (IEEE 754), so the same bars give the
//     same orders, run after run.
//   - A reply carries at most caps.max_orders_per_bar orders, sells first,
//     then buys in universe order. Each order caps its slippage at 100 bps
//     past the close it was decided on, so a sell into a liquidity gap is
//     refused (and sent again) rather than filled for almost nothing; an
//     entry the market refuses waits for the next signal.
//   - A layer's cost is its filled notionals plus fees, from the fills
//     themselves; a partial sell cuts the cost in proportion to the qty
//     sold. A sell the market refuses leaves the layer held, so its peak
//     and its exit reason survive to the next bar.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type Fill, type SellInput } from './vendor/makefun-bars.ts';

/** Main layer: fast pair, trend pair, take-profit, hard stop, trailing stop. */
const M_FAST = 8;
const M_SLOW = 21;
const M_TREND_FAST = 20;
const M_TREND_SLOW = 60;
const M_TP_NUM = 1040n;
const M_TP_DEN = 1000n;
const M_STOP_NUM = 993n;
const M_STOP_DEN = 1000n;
const M_TRAIL_BPS = 200;
const M_COOLDOWN = 30;
const M_MIN_GAP_BPS = 40;
const M_TREND_MIN_BPS = 15;
/** Main size, in bps of equity, per symbol. */
const MAIN_BPS = 4500;

/** Filler layer: fast pair, take-profit, hard stop. */
const F_FAST = 5;
const F_SLOW = 13;
const F_TP_NUM = 1012n;
const F_TP_DEN = 1000n;
const F_STOP_NUM = 995n;
const F_STOP_DEN = 1000n;
const F_COOLDOWN = 5;
const F_MIN_GAP_BPS = 5;
/** Filler size, in bps of equity, per symbol. */
const FILLER_BPS = 300;

/** Only the volatile single names trade. */
const TRADE = new Set(['NVDAX', 'TSLAX']);
const MAX_SLIPPAGE_BPS = 100;

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

interface Layer {
  qty: bigint;
  cost: bigint;
  peak: number | null;
}

interface Sym {
  ema5: Ema;
  ema13: Ema;
  ema8: Ema;
  ema21: Ema;
  ema20: Ema;
  ema60: Ema;
  main: Layer | null;
  filler: Layer | null;
  /** Bars left before the main layer may re-enter (survives the position). */
  mainCooldown: number;
  /** Bars left before the filler layer may re-enter (survives the position). */
  fillerCooldown: number;
  /** EMA(20) before this bar, once seeded: the main trend must still be rising. */
  prevEma20: number | null;
  /** Last 11 slow-trend gaps (bps), oldest first: the trend must have been
   *  up for a while and still widening, not a bounce off a downtrend. */
  trendGapHist: number[];
}

const syms = new Map<string, Sym>();
/** client_id of an order sent but not yet filled -> which layer it belongs to. */
const pending = new Map<string, { layer: 'm' | 'f'; symbol: string }>();
let mainSeq = 0;
let fillerSeq = 0;

function newEma(span: number): Ema {
  return { span, warm: [], value: null };
}

function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

function push(bar: Bar): Sym {
  let s = syms.get(bar.symbol);
  if (s === undefined) {
    s = {
      ema5: newEma(F_FAST),
      ema13: newEma(F_SLOW),
      ema8: newEma(M_FAST),
      ema21: newEma(M_SLOW),
      ema20: newEma(M_TREND_FAST),
      ema60: newEma(M_TREND_SLOW),
      main: null,
      filler: null,
      mainCooldown: 0,
      fillerCooldown: 0,
      prevEma20: null,
      trendGapHist: [],
    };
    syms.set(bar.symbol, s);
  }
  const c = Number(bar.c);
  emaStep(s.ema5, c);
  emaStep(s.ema13, c);
  emaStep(s.ema8, c);
  emaStep(s.ema21, c);
  s.prevEma20 = s.ema20.value;
  emaStep(s.ema20, c);
  emaStep(s.ema60, c);
  const tg = gapBps(s.ema20.value, s.ema60.value, c);
  if (tg !== null) {
    s.trendGapHist.push(tg);
    if (s.trendGapHist.length > 11) s.trendGapHist.shift();
  }
  if (s.mainCooldown > 0) s.mainCooldown--;
  if (s.fillerCooldown > 0) s.fillerCooldown--;
  return s;
}

/** Fold a batch's fills into the layers they belong to. */
function applyFills(fills: Fill[]): void {
  for (const f of fills) {
    const p = pending.get(f.client_id);
    if (p === undefined) continue;
    pending.delete(f.client_id);
    if (f.status !== 'filled') continue;
    const s = syms.get(p.symbol);
    if (s === undefined) continue;
    const layer = p.layer === 'm' ? s.main : s.filler;
    // Fill amounts arrive as decimal strings; the layers keep bigints.
    const q = BigInt(f.qty);
    if (f.side === 'buy') {
      if (layer === null) {
        const l: Layer = { qty: q, cost: BigInt(f.notional_quote_units) + BigInt(f.fee_quote_units), peak: null };
        if (p.layer === 'm') s.main = l;
        else s.filler = l;
      } else {
        layer.qty += q;
        layer.cost += BigInt(f.notional_quote_units) + BigInt(f.fee_quote_units);
      }
    } else if (layer !== null) {
      const sold = q > layer.qty ? layer.qty : q;
      layer.cost -= (layer.cost * sold) / layer.qty;
      layer.qty -= sold;
      if (layer.qty === 0n) {
        if (p.layer === 'm') s.main = null;
        else s.filler = null;
      }
    }
  }
}

function gapBps(a: number | null, b: number | null, close: number): number | null {
  if (a === null || b === null) return null;
  return ((a - b) / close) * 10000;
}

function mainExits(state: BarsState, symbol: string, m: Layer, s: Sym): boolean {
  const close = Number(state.close(symbol));
  if (s.ema8.value !== null && s.ema21.value !== null && s.ema8.value < s.ema21.value) return true;
  const value = state.value(symbol, m.qty);
  if (value * M_TP_DEN >= m.cost * M_TP_NUM) return true;
  if (value * M_STOP_DEN <= m.cost * M_STOP_NUM) return true;
  if (m.peak !== null && close <= (m.peak * (10000 - M_TRAIL_BPS)) / 10000) return true;
  return false;
}

function fillerExits(state: BarsState, symbol: string, f: Layer, s: Sym): boolean {
  if (s.ema5.value !== null && s.ema13.value !== null && s.ema5.value < s.ema13.value) return true;
  const value = state.value(symbol, f.qty);
  if (value * F_TP_DEN >= f.cost * F_TP_NUM) return true;
  if (value * F_STOP_DEN <= f.cost * F_STOP_NUM) return true;
  return false;
}

await runBars({
  onBatch(state, batch) {
    applyFills(batch.fills);
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      push(bar);
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const orders: (SellInput | BuyInput)[] = [];
    let cash = state.cash;

    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol) || !TRADE.has(symbol)) continue;
      const s = syms.get(symbol)!;
      const close = state.close(symbol);
      if (close === null) continue;
      const c = Number(close);

      // Exits first: a layer that leaves sets its own cooldown.
      if (s.main !== null) {
        if (s.main.peak === null || c > s.main.peak) s.main.peak = c;
        if (mainExits(state, symbol, s.main, s)) {
          const id = `m${++mainSeq}`;
          pending.set(id, { layer: 'm', symbol });
          orders.push({ side: 'sell', symbol, qty: s.main.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          s.mainCooldown = M_COOLDOWN;
        }
      }
      if (s.filler !== null && fillerExits(state, symbol, s.filler, s)) {
        const id = `f${++fillerSeq}`;
        pending.set(id, { layer: 'f', symbol });
        orders.push({ side: 'sell', symbol, qty: s.filler.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        s.fillerCooldown = F_COOLDOWN;
      }
    }

    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol) || !TRADE.has(symbol)) continue;
      if (orders.length >= caps.max_orders_per_bar) break;
      const s = syms.get(symbol)!;
      const close = state.close(symbol);
      if (close === null) continue;
      const c = Number(close);
      const trendUp =
        s.ema20.value !== null &&
        s.ema60.value !== null &&
        s.ema20.value > s.ema60.value &&
        (gapBps(s.ema20.value, s.ema60.value, c) ?? 0) >= M_TREND_MIN_BPS;

      // Main entry: fast above slow, slow trend up and wide, fast gap wide,
      // the trend still rising, and the trend gap up for 10 bars and still
      // widening: a bounce off a downtrend (gap negative 10 bars ago) is not
      // a trend to ride.
      if (s.main === null && s.mainCooldown === 0) {
        const g = gapBps(s.ema8.value, s.ema21.value, c);
        const rising = s.prevEma20 !== null && s.ema20.value !== null && s.ema20.value > s.prevEma20;
        const gap10 = s.trendGapHist.length === 11 ? s.trendGapHist[0] : null;
        const widening =
          gap10 !== null && gap10 > 0 && s.trendGapHist.length === 11 && s.trendGapHist[10] > gap10;
        if (trendUp && rising && widening && g !== null && g >= M_MIN_GAP_BPS) {
          let slice = (BigInt(MAIN_BPS) * state.equity) / BPS;
          const room = state.weightRoom(symbol);
          if (room < slice) slice = room;
          if (cash < slice) slice = cash;
          if (slice > 0n && slice >= BigInt(fees.min_notional_quote_units)) {
            const id = `m${++mainSeq}`;
            pending.set(id, { layer: 'm', symbol });
            orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
            cash -= slice;
          }
        }
      }

      // Filler entry: fast momentum up while the slow trend is up.
      if (s.filler === null && s.fillerCooldown === 0 && orders.length < caps.max_orders_per_bar) {
        const g = gapBps(s.ema5.value, s.ema13.value, c);
        if (trendUp && g !== null && g >= F_MIN_GAP_BPS) {
          let slice = (BigInt(FILLER_BPS) * state.equity) / BPS;
          const room = state.weightRoom(symbol);
          if (room < slice) slice = room;
          if (cash < slice) slice = cash;
          if (slice > 0n && slice >= BigInt(fees.min_notional_quote_units)) {
            const id = `f${++fillerSeq}`;
            pending.set(id, { layer: 'f', symbol });
            orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
            cash -= slice;
          }
        }
      }
    }
    return orders.slice(0, caps.max_orders_per_bar);
  },
});
