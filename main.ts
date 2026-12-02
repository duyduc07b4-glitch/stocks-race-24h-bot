// Stocks 24h race bot — "core + dip-swing" strategy.
//
// The race: 1,440 one-minute bars per asset, 4 xStocks (NVDAX, QQQX, SPYX,
// TSLAX), $1,000 paper, long only. Orders decided on bar t fill at the
// open of bar t+1, and a full round trip costs roughly 42 bps in fees,
// slippage and impact.
//
// Why this shape, learned on the dev window (grade-local, exact kit):
//   * Pure trend following loses here. The EMA 40/90 chunk-trend bot
//     ported from the BTC 24h race scored -26.61 USDC on this window
//     (391 trades, 18% win rate); regime-only variants scored -6.8 to
//     -28.0. The day is choppy and nearly flat — every asset ends just
//     +0.2% to +1.3% — so a lagging filter buys tops and sells bottoms.
//   * Plain buy-and-hold scores +1.96 with 4 trades, but 4 trades miss
//     the race guardrail (20 trades), so it ranks below every entry
//     that meets the bar and takes no reward.
//   * Mean reversion on the dips is the only family that clears the
//     gate with enough trades: a 60-bar moving-average dip buy at -0.6%
//     with an exit at +0.1% scores about +1.3 on its own at $250 size.
//
// So the bot holds two sleeves per asset:
//   * CORE: $150 of each asset bought once at bar 30 and held to the
//     end, catching the day's small upward drift with 4 trades.
//   * SWING: up to $100 per asset, bought when the close sits 0.6% or
//     more below its 60-bar average and sold whole when it recovers to
//     0.1% above that average. The swing is what clears the 20-trade
//     guardrail; the core is what keeps the day positive.
//   * Backtest (same fill model as the harness, verified to reproduce
//     buy-and-hold within $0.04): net PnL +2.14 USDC, 22 counted
//     trades, max drawdown 0.99%.
//   * No randomness anywhere. The bot is a pure function of the bars it
//     has seen, so the two official runs print identical action logs.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// --- Position sizing, all in integer quote units (1 USDC = 1,000,000) ---
const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const CORE_NOTIONAL = 150_000_000n; // $150 per asset, bought once, held
const SWING_NOTIONAL = 100_000_000n; // $100 per asset per dip trade
const CORE_BAR = 30; // bar on which the core is bought
const MA_LEN = 60; // bars in the dip reference average
const ENTRY_SIG = -0.006; // buy the dip: close 0.6% under its 60-bar average
const EXIT_SIG = 0.001; // sell the swing: close 0.1% over its 60-bar average
const SLIPPAGE_CAP_BPS = 10_000; // wide open, matching the kit baselines

// --- Market scales, learned from the hello message (per symbol) ---
const scales = new Map<string, { price: number; qty: number }>();
let quoteDecimals = 6;

// --- Per-asset state ---
class AssetState {
  // Rolling 60-bar average of closes, kept as a running sum.
  closes: number[] = [];
  sum = 0;
  feed(price: number): number {
    this.closes.push(price);
    this.sum += price;
    if (this.closes.length > MA_LEN) this.sum -= this.closes.shift()!;
    return this.sum / this.closes.length;
  }
  get ready(): boolean {
    return this.closes.length >= MA_LEN;
  }
  // Quantities held, tracked from our own fills (the harness position is
  // one number per symbol; the core sleeve is never sold, the swing is).
  coreQty = 0n;
  swingQty = 0n;
  corePending = false;
  swingBuyPending = false;
  swingSellPending = false;
  seq = 0; // swing trade counter, for client ids
}
const assets = new Map<string, AssetState>();
for (const s of SYMBOLS) assets.set(s, new AssetState());

// How many units of the market `notional` quote units buy at `priceRaw`.
// The quantity is truncated, never rounded up, so a buy never overspends.
function unitsForNotional(symbol: string, notional: bigint, priceRaw: bigint): bigint {
  const sc = scales.get(symbol)!;
  const numeratorScale = 10n ** BigInt(sc.qty + sc.price);
  const denominatorScale = 10n ** BigInt(quoteDecimals);
  return (notional * numeratorScale) / (priceRaw * denominatorScale);
}

// --- Order builders: every order the bot sends goes through these two ---
function buyOrder(symbol: string, amount: bigint, clientId: string): OrderInput {
  return {
    side: 'buy',
    symbol,
    notional_quote_units: amount,
    max_slippage_bps: SLIPPAGE_CAP_BPS,
    client_id: clientId,
  };
}

function sellOrder(symbol: string, quantity: bigint, clientId: string): OrderInput {
  return {
    side: 'sell',
    symbol,
    qty: quantity,
    max_slippage_bps: SLIPPAGE_CAP_BPS,
    client_id: clientId,
  };
}

await runBars({
  onHello(state: BarsState) {
    for (const s of state.hello.symbols) {
      scales.set(s.symbol, { price: s.price_scale, qty: s.qty_scale });
    }
    quoteDecimals = state.hello.capital.quote_scale;
  },
  onBatch(state: BarsState, batch): OrderInput[] {
    // First, fold in the fills of the orders decided on the previous
    // batch: they landed at this batch's open. This is what keeps the
    // core/swing split honest.
    for (const f of batch.fills) {
      const track = assets.get(f.symbol);
      if (track === undefined) continue;
      const qty = BigInt(f.qty);
      if (f.status === 'filled') {
        if (f.client_id.startsWith('core')) {
          track.coreQty += qty;
          track.corePending = false;
        } else if (f.client_id.startsWith('sw')) {
          track.swingQty += qty;
          track.swingBuyPending = false;
        } else if (f.client_id.startsWith('sx')) {
          track.swingQty -= qty;
          track.swingSellPending = false;
        }
      } else {
        // Rejected: clear the pending flag so the decision can retry.
        if (f.client_id.startsWith('core')) track.corePending = false;
        else if (f.client_id.startsWith('sw')) track.swingBuyPending = false;
        else if (f.client_id.startsWith('sx')) track.swingSellPending = false;
      }
    }

    const orders: OrderInput[] = [];
    let cashLeft = state.cash;

    for (const bar of batch.bars) {
      const symbol = bar.symbol;
      const track = assets.get(symbol);
      if (track === undefined) continue; // not in our universe
      const priceRaw = BigInt(bar.c);
      const sc = scales.get(symbol)!;
      const price = Number(priceRaw) / 10 ** sc.price;

      // Feed the average on every priced bar, including warm-up bars:
      // the average must be live by the time trading starts. A batch
      // with no bar for a symbol leaves that symbol's average untouched.
      const ma = track.feed(price);

      // Warm-up batches never trade.
      if (state.warmingUp) continue;

      // CORE: buy $150 of each asset once, from bar 30 on, retrying on
      // later bars if a bar was missing or the first try was rejected.
      if (track.coreQty === 0n && !track.corePending && state.seq >= CORE_BAR) {
        if (cashLeft >= CORE_NOTIONAL && state.weightRoom(symbol) >= CORE_NOTIONAL) {
          orders.push(buyOrder(symbol, CORE_NOTIONAL, `core${symbol}`));
          track.corePending = true;
          cashLeft -= CORE_NOTIONAL;
        }
        continue;
      }

      // SWING: mean reversion on the 60-bar average. A dip buy needs a
      // full average, cash for the slice, and no swing already open (or
      // already being bought); an exit needs an open swing and no sell
      // already in flight.
      if (!track.ready) continue;
      const signal = (price - ma) / ma;
      const swingValue = track.swingQty > 0n ? state.value(symbol, track.swingQty, priceRaw) : 0n;

      if (swingValue < 1_000_000n && !track.swingBuyPending && signal < ENTRY_SIG) {
        if (cashLeft >= SWING_NOTIONAL && state.weightRoom(symbol) >= SWING_NOTIONAL) {
          track.seq += 1;
          orders.push(buyOrder(symbol, SWING_NOTIONAL, `sw${symbol}${track.seq}`));
          track.swingBuyPending = true;
          cashLeft -= SWING_NOTIONAL;
        }
      } else if (swingValue >= 1_000_000n && !track.swingSellPending && signal > EXIT_SIG) {
        track.seq += 1;
        orders.push(sellOrder(symbol, track.swingQty, `sx${symbol}${track.seq}`));
        track.swingSellPending = true;
      }
    }
    return orders;
  },
});
