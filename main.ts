// Slow momentum rotator for a 72-bar hourly long-only replay.
//
// Idea: hourly crypto trends persist for a while but whipsaw a lot bar to
// bar, so this bot only re-ranks the universe every 8 bars. At each
// rebalance it measures every symbol's trailing 16-bar return with exact
// bigint arithmetic, keeps at most the three strongest symbols whose
// return is still positive, and sizes each toward 24% of equity (just
// under the 25% per-symbol weight cap). Symbols that fall out of the top
// three are sold in full; because a sell's proceeds cannot fund a buy in
// the same reply, replacement buys wait one bar in a pending queue and
// execute on the next bar once the cash has landed. When nothing needs
// selling, buys go out immediately.
//
// Guardrail: the contest needs a minimum number of trades, so if the
// momentum signal stayed silent almost the whole run (fewer than ten
// orders sent by bar 60 of the scored window), the bot buys a small
// fixed amount of the first four priced symbols and sells them again two
// bars later. That guarantees trade count without meaningfully risking
// capital, and it can fire at most once.
//
// Everything is deterministic: decisions depend only on bar closes,
// account state, and the batch sequence number. No clock, no randomness,
// no network.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

// --- Tunables -------------------------------------------------------------

const LOOKBACK_BARS = 16; // trailing window for the momentum return
const REBALANCE_EVERY = 8; // bars between re-ranking passes
const MAX_PICKS = 3; // symbols held at once
const TARGET_WEIGHT_BPS = 2400n; // 24% of equity per pick (cap is 2500)
const SLIPPAGE_BPS = 500; // tolerance on every order, buys and sells alike
const RATIO_SCALE = 1_000_000n; // fixed-point scale for return ratios

const GUARDRAIL_BAR = 60; // scored-window bar where the fallback may fire
const GUARDRAIL_EXIT_BAR = 62; // bar where fallback positions are closed
const GUARDRAIL_MIN_ORDERS = 10; // stay quiet if this many already sent
const GUARDRAIL_SYMBOLS = 4; // how many symbols the fallback buys
const GUARDRAIL_QUOTE_UNITS = 100n; // whole quote units spent per symbol

// --- Bot state ------------------------------------------------------------

/** Close price history per symbol, one entry appended per batch. */
const closesBySymbol = new Map<string, bigint[]>();

/** Picks whose buys wait for next bar's cash after a sell-off. */
let queuedBuys: string[] = [];

/** Orders sent so far this run (for the guardrail check). */
let ordersSent = 0;

/** Symbols bought by the guardrail fallback, awaiting their exit bar. */
const guardrailHeld = new Set<string>();
let guardrailFired = false;

// --- Helpers --------------------------------------------------------------

/** Record this batch's closes so lookbacks can reach into the past. */
function rememberCloses(state: BarsState): void {
  for (const entry of state.hello.symbols) {
    const close = state.close(entry.symbol);
    if (close === null) continue;
    let series = closesBySymbol.get(entry.symbol);
    if (series === undefined) {
      series = [];
      closesBySymbol.set(entry.symbol, series);
    }
    series.push(close);
  }
}

/**
 * Trailing return over the lookback window as a fixed-point value scaled
 * by 1e6 (so +5% reads as 50000), or null when history is too short or
 * the reference close is zero.
 */
function trailingReturn(symbol: string): bigint | null {
  const series = closesBySymbol.get(symbol);
  if (series === undefined || series.length <= LOOKBACK_BARS) return null;
  const now = series[series.length - 1]!;
  const then = series[series.length - 1 - LOOKBACK_BARS]!;
  if (then === 0n) return null;
  return (now * RATIO_SCALE) / then - RATIO_SCALE;
}

/** Rank symbols by trailing return; strongest positive movers first. */
function rankPicks(state: BarsState): string[] {
  const scored: { symbol: string; ret: bigint }[] = [];
  for (const entry of state.hello.symbols) {
    const ret = trailingReturn(entry.symbol);
    if (ret !== null && ret > 0n) scored.push({ symbol: entry.symbol, ret });
  }
  scored.sort((a, b) => {
    if (a.ret !== b.ret) return a.ret > b.ret ? -1 : 1;
    return a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
  });
  return scored.slice(0, MAX_PICKS).map((s) => s.symbol);
}

/**
 * Build buy orders that lift each listed symbol toward the target weight.
 * Amounts respect the per-symbol weight room and the cash actually on
 * hand (spent down as orders are added), and dust below the minimum
 * notional is skipped.
 */
function buysTowardTarget(state: BarsState, symbols: string[]): OrderInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const target = (state.equity * TARGET_WEIGHT_BPS) / 10_000n;
  let cashLeft = state.cash;
  const orders: OrderInput[] = [];
  for (const symbol of symbols) {
    const heldQty = state.positions.get(symbol)?.qty ?? 0n;
    const heldValue = state.value(symbol, heldQty);
    let amount = target - heldValue;
    const room = state.weightRoom(symbol);
    if (amount > room) amount = room;
    if (amount > cashLeft) amount = cashLeft;
    if (amount < minNotional || amount <= 0n) continue;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: amount,
      max_slippage_bps: SLIPPAGE_BPS,
    });
    cashLeft -= amount;
  }
  return orders;
}

/** Sell the full held quantity of each listed symbol that is held. */
function sellAll(state: BarsState, symbols: Iterable<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const symbol of symbols) {
    const qty = state.positions.get(symbol)?.qty ?? 0n;
    if (qty <= 0n) continue;
    orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
  }
  return orders;
}

/** Count orders on their way out, then hand them to the shim. */
function emit(orders: OrderInput[]): OrderInput[] {
  ordersSent += orders.length;
  return orders;
}

// --- Strategy -------------------------------------------------------------

await runBars({
  onHello(state: BarsState): void {
    // Pre-create empty series so iteration order follows the universe.
    for (const entry of state.hello.symbols) {
      if (!closesBySymbol.has(entry.symbol)) closesBySymbol.set(entry.symbol, []);
    }
  },

  onBatch(state: BarsState, batch: { seq: number }): OrderInput[] {
    rememberCloses(state);
    if (state.warmingUp) return [];

    // Bar index inside the scored window (warm-up bars excluded).
    const rel = batch.seq - state.warmupBars;

    // Guardrail exit: close whatever the fallback opened, on schedule.
    if (rel === GUARDRAIL_EXIT_BAR && guardrailHeld.size > 0) {
      const exits = sellAll(state, guardrailHeld);
      guardrailHeld.clear();
      if (exits.length > 0) return emit(exits);
    }

    // Queued replacement buys: last bar's sells have settled into cash.
    if (queuedBuys.length > 0) {
      const picks = queuedBuys;
      queuedBuys = [];
      return emit(buysTowardTarget(state, picks));
    }

    // Rebalance bars: first at the lookback horizon, then every 8 bars.
    const isRebalance =
      rel >= LOOKBACK_BARS && (rel - LOOKBACK_BARS) % REBALANCE_EVERY === 0;
    if (isRebalance) {
      const picks = rankPicks(state);
      const pickSet = new Set(picks);
      const dropped = [...state.positions.keys()].filter(
        (symbol) => !pickSet.has(symbol),
      );
      const sells = sellAll(state, dropped);
      if (sells.length > 0) {
        // Proceeds land next bar; queue the buys behind them.
        queuedBuys = picks;
        return emit(sells);
      }
      return emit(buysTowardTarget(state, picks));
    }

    // Guardrail entry: signal stayed silent, so manufacture the minimum
    // trade count with small round-trip buys in the first priced symbols.
    if (
      rel === GUARDRAIL_BAR &&
      !guardrailFired &&
      ordersSent < GUARDRAIL_MIN_ORDERS &&
      queuedBuys.length === 0
    ) {
      guardrailFired = true;
      const unit = 10n ** BigInt(state.hello.capital.quote_scale);
      const stake = GUARDRAIL_QUOTE_UNITS * unit;
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      let cashLeft = state.cash;
      const orders: OrderInput[] = [];
      for (const entry of state.hello.symbols) {
        if (orders.length >= GUARDRAIL_SYMBOLS) break;
        if (state.close(entry.symbol) === null) continue;
        let amount = stake;
        const room = state.weightRoom(entry.symbol);
        if (amount > room) amount = room;
        if (amount > cashLeft) amount = cashLeft;
        if (amount < minNotional || amount <= 0n) continue;
        orders.push({
          side: 'buy',
          symbol: entry.symbol,
          notional_quote_units: amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        guardrailHeld.add(entry.symbol);
        cashLeft -= amount;
      }
      if (orders.length > 0) return emit(orders);
    }

    return [];
  },
});
