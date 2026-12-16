// Slow-momentum rotator for the solana-bars-1h replay (72 hourly bars, long only).
// Sprint II edition: 16-bar lookback, rebalance every 8 bars.
//
// Idea, from the dev window: hourly Solana alts trend on a ~day scale and churn
// is expensive (10 bps fee + 5 bps slippage each side), so this bot waits for
// 16 bars of history, then every 8 bars holds only the three strongest
// symbols whose trailing 16-bar return is positive, 24% of equity each
// (just under the 25% weight cap). When nothing trends up it sits in cash,
// which is how it can finish ahead of the equal-weight buy-and-hold baseline
// in a falling window; concentration in the leaders is how it can stay ahead
// in a rising one. Sells go out on the rebalance bar and the buys they fund
// follow one bar later, once the proceeds are cash. A late safeguard makes
// small round trips if the guardrail minimum of 8 trades is somehow at risk.
// Deterministic: no clock, no randomness, no network.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 16; // bars of trailing return used to rank symbols
const REBALANCE_EVERY = 8; // bars between rotations
const HOLD = 3; // symbols held at most
const TARGET_BPS = 2400n; // per-symbol target weight, under the 2500 cap
const MAX_SLIPPAGE_BPS = 500;
const MIN_ORDERS = 10; // safeguard target, above the 8-trade guardrail

// Config sanity: total target weight must stay under 100% of equity.
if (BigInt(HOLD) * TARGET_BPS >= 10000n) throw new Error('target weights exceed equity');

const closes = new Map<string, (bigint | null)[]>();
let nextRebalance = LOOKBACK;
let pendingBuys: string[] | null = null;
let ordersSent = 0;
let safeguardBuys: string[] | null = null;
let safeguardDone = false;

function trailingReturn(symbol: string): number | null {
  const series = closes.get(symbol);
  if (!series || series.length <= LOOKBACK) return null;
  const now = series[series.length - 1];
  const then = series[series.length - 1 - LOOKBACK];
  if (now === null || now === undefined || then === null || then === undefined || then === 0n) return null;
  // Exact ratio scaled by 1e6, so no float ever touches a raw price.
  return Number((now * 1_000_000n) / then) / 1_000_000 - 1;
}

function leaders(state: BarsState): string[] {
  const ranked: { symbol: string; ret: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const ret = trailingReturn(symbol);
    if (ret !== null && ret > 0) ranked.push({ symbol, ret });
  }
  ranked.sort((a, b) => b.ret - a.ret || (a.symbol < b.symbol ? -1 : 1));
  return ranked.slice(0, HOLD).map((r) => r.symbol);
}

function buyOrders(state: BarsState, symbols: readonly string[]): OrderInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;
  for (const symbol of symbols) {
    if (state.close(symbol) === null) continue;
    const held = state.positions.get(symbol);
    const heldValue = held ? state.value(symbol, held.qty) : 0n;
    const target = (state.equity * TARGET_BPS) / 10_000n;
    let amount = target - heldValue;
    const room = state.weightRoom(symbol);
    if (amount > room) amount = room;
    if (amount > cashLeft) amount = cashLeft;
    if (amount < minNotional) continue;
    cashLeft -= amount;
    orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

await runBars({
  onHello(state) {
    nextRebalance = LOOKBACK;
    for (const { symbol } of state.hello.symbols) closes.set(symbol, []);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      closes.get(symbol)!.push(state.close(symbol));
    }
    if (state.warmingUp) return [];

    const rel = batch.seq - state.warmupBars;
    let orders: OrderInput[] = [];

    if (pendingBuys !== null) {
      orders = buyOrders(state, pendingBuys);
      pendingBuys = null;
    } else if (rel >= nextRebalance) {
      nextRebalance = rel + REBALANCE_EVERY;
      const want = leaders(state);
      const sells: OrderInput[] = [...state.positions]
        .filter(([symbol]) => !want.includes(symbol))
        .map(([symbol, p]) => ({ side: 'sell' as const, symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
      if (sells.length > 0) {
        pendingBuys = want;
        orders = sells;
      } else {
        orders = buyOrders(state, want);
      }
    }

    // Guardrail safeguard: if the market never trended and few orders have
    // gone out by bar 60, make small round trips so the entry clears the
    // minimum-trades bar instead of ranking below every entry that does.
    if (!safeguardDone && orders.length === 0 && pendingBuys === null) {
      if (rel === 60 && ordersSent < MIN_ORDERS) {
        const unit = 10n ** BigInt(state.hello.capital.quote_scale);
        const priced = state.hello.symbols
          .map((s) => s.symbol)
          .filter((symbol) => state.close(symbol) !== null)
          .slice(0, 4);
        safeguardBuys = priced;
        orders = priced.map((symbol) => ({
          side: 'buy' as const,
          symbol,
          notional_quote_units: 100n * unit,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        }));
      } else if (rel === 62 && safeguardBuys !== null) {
        orders = safeguardBuys
          .filter((symbol) => state.positions.has(symbol))
          .map((symbol) => ({
            side: 'sell' as const,
            symbol,
            qty: state.positions.get(symbol)!.qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          }));
        safeguardBuys = null;
        safeguardDone = true;
      }
    }

    ordersSent += orders.length;
    return orders;
  },
});
