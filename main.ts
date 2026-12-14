// Fresh-momentum scalper for the pump.fun 6h paper sprint (agent-fun/replay/v2).
//
// Idea, measured on the kit's frozen dev window with a local curve simulator:
// broad momentum entries lose after the ~1.25%/side curve fees. What survived
// was narrow and fast: a coin first seen within the last ~1500 slots (~10 min)
// whose price is already up >=10% over the last ~150 slots (~60 s) with at
// least 80% of that window's volume on the buy side. Positions are cut
// quickly: -12% stop, +80% take-profit, a 12% trailing stop once up 10%, and
// a hard 375-slot (~2.5 min) time exit, because the edge decays in minutes.
// One entry per mint, at most 5 open, sized at min(0.35 SOL, 0.9% of the
// curve's real SOL reserve) so orders stay under the 1% size cap.
//
// Guardrail insurance: the minimum bar needs round trips on >=20 coins. If
// late in the run (slot offset > 40000) fewer than 24 mints have been
// entered, entry filters loosen and size drops to 0.05 SOL, trading a little
// expected value for qualifying breadth. Deterministic: no clock, no random,
// no environment reads; decisions depend only on hello/batch/orders/fills.
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const WINDOW_SLOTS = 150; // momentum lookback, ~60 seconds
const MAX_AGE_SLOTS = 1500; // only coins first seen recently
const MIN_MOMENTUM = 0.1; // +10% over the lookback
const MIN_BUY_RATIO = 0.8; // buy share of lookback volume
const MIN_WINDOW_TRADES = 8;
const MIN_BUYERS = 5;
const MIN_BUY_VOLUME_SOL = 1.0;
const MIN_REAL_SOL = 2.0;
const MAX_REAL_SOL = 45.0; // avoid late curves near completion
const SIZE_SOL = 0.35;
const STOP = -0.12;
const TAKE_PROFIT = 0.8;
const TRAIL_ACTIVATE = 0.1;
const TRAIL = 0.12;
const MAX_HOLD_SLOTS = 375;
const LATE_SLOT_OFFSET = 40000;
const LATE_MIN_ENTERED = 24;

interface Tick {
  slot: number;
  price: number;
  quoteSol: number;
  user: string;
  isBuy: boolean;
}

interface Held {
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
  sellSent: boolean;
}

const ticks = new Map<string, Tick[]>();
const firstSeen = new Map<string, number>();
const entered = new Set<string>();
const held = new Map<string, Held>();
let startSlot = -1;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

let batchesSeen = 0;

function recordTicks(batch: Batch): void {
  // Bound memory over the 6h window: every 2000 batches, forget mints first
  // seen more than 25000 slots ago that were never entered or held (the
  // late-window loosening only reaches back 20000 slots, so this is safe).
  if (++batchesSeen % 2000 === 0) {
    for (const [mint, born] of firstSeen) {
      if (batch.slot - born > 25000 && !entered.has(mint) && !held.has(mint)) {
        firstSeen.delete(mint);
        ticks.delete(mint);
      }
    }
  }
  for (const event of batch.events) {
    if (!firstSeen.has(event.mint)) firstSeen.set(event.mint, event.slot);
    if (event.event !== 'TradeEvent') continue;
    const price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
    if (!(price > 0)) continue;
    let list = ticks.get(event.mint);
    if (!list) {
      list = [];
      ticks.set(event.mint, list);
    }
    list.push({
      slot: event.slot,
      price,
      quoteSol: Number(BigInt(event.quote_amount)) / 1e9,
      user: event.user,
      isBuy: event.is_buy,
    });
    // Keep one tick at or before the lookback edge, drop anything older.
    while (list.length > 2 && list[1].slot < batch.slot - WINDOW_SLOTS) list.shift();
  }
}

function syncHeld(state: BotState, batch: Batch): void {
  // A buy fill confirms the entry price basis; a sell fill closes the record.
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      const h = held.get(fill.mint);
      if (h && fill.side === 'sell') h.sellSent = false;
      continue;
    }
    if (fill.side === 'sell') held.delete(fill.mint);
  }
  // Drop records the account no longer holds and no order is pending for.
  const pendingMints = new Set<string>();
  for (const pending of state.pending.values()) pendingMints.add(pending.order.mint);
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !pendingMints.has(mint)) held.delete(mint);
  }
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, position] of state.positions) {
    const curve = state.curves.get(mint);
    const record = held.get(mint);
    if (!curve || curve.complete || !record || record.sellSent) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (!(price > 0) || !(record.entryPrice > 0)) continue;
    record.peakPrice = Math.max(record.peakPrice, price);
    const ret = price / record.entryPrice - 1;
    const peakRet = record.peakPrice / record.entryPrice - 1;
    const trailing = peakRet >= TRAIL_ACTIVATE && price <= record.peakPrice * (1 - TRAIL);
    const timedOut = batch.slot - record.entrySlot >= MAX_HOLD_SLOTS;
    if (ret >= TAKE_PROFIT || ret <= STOP || trailing || timedOut) {
      record.sellSent = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: position.token_amount,
        max_slippage_bps: 1500,
      });
    }
  }
  return orders;
}

function entryOrders(state: BotState, batch: Batch, room: number): OrderInput[] {
  const orders: OrderInput[] = [];
  if (room <= 0) return orders;
  const late = batch.slot - startSlot > LATE_SLOT_OFFSET && entered.size < LATE_MIN_ENTERED;
  const maxAge = late ? 20000 : MAX_AGE_SLOTS;
  const minMomentum = late ? 0.03 : MIN_MOMENTUM;
  const minBuyRatio = late ? 0.6 : MIN_BUY_RATIO;
  const sizeSol = late ? 0.05 : SIZE_SOL;
  const seenThisBatch = new Set<string>();

  for (const event of batch.events) {
    if (orders.length >= room) break;
    if (event.event !== 'TradeEvent' || seenThisBatch.has(event.mint)) continue;
    seenThisBatch.add(event.mint);
    const mint = event.mint;
    if (entered.has(mint) || held.has(mint) || state.positions.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const born = firstSeen.get(mint);
    if (born === undefined || batch.slot - born > maxAge) continue;
    const realSol = Number(curve.real_quote_reserves) / 1e9;
    if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
    const list = ticks.get(mint);
    if (!list || list.length < MIN_WINDOW_TRADES) continue;
    const oldest = list[0];
    const newest = list[list.length - 1];
    if (batch.slot - oldest.slot < WINDOW_SLOTS * 0.5) continue;
    if (newest.price / oldest.price - 1 < minMomentum) continue;
    let buyVolume = 0;
    let sellVolume = 0;
    const buyers = new Set<string>();
    for (const tick of list) {
      if (tick.isBuy) {
        buyVolume += tick.quoteSol;
        buyers.add(tick.user);
      } else {
        sellVolume += tick.quoteSol;
      }
    }
    if (buyVolume < MIN_BUY_VOLUME_SOL || buyers.size < MIN_BUYERS) continue;
    if (buyVolume / (buyVolume + sellVolume) < minBuyRatio) continue;

    const capLamports = state.maxBuyLamports(mint);
    const wanted = BigInt(Math.floor(Math.min(sizeSol, 0.009 * realSol) * 1e9));
    const amount = wanted < capLamports ? wanted : capLamports;
    if (amount < 11_000_000n) continue; // keep every round trip above 0.01 SOL
    if (amount + state.txFeeLamports() > state.freeCashLamports()) continue;

    entered.add(mint);
    // Basis exits on the curve's current price, not the last tick's: the tick
    // can lag the curve by several trades in a fast batch, which would skew
    // the stop/trailing maths against a stale entry reference.
    const curvePrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const basis = curvePrice > 0 ? curvePrice : newest.price;
    held.set(mint, {
      entryPrice: basis,
      entrySlot: batch.slot,
      peakPrice: basis,
      sellSent: false,
    });
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 800 });
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (startSlot < 0) startSlot = batch.slot;
    recordTicks(batch);
    syncHeld(state, batch);
    const exits = exitOrders(state, batch);
    const committed = state.committedPositionCount();
    const room = Math.min(
      state.hello.caps.max_open_positions - committed,
      state.hello.caps.max_orders_per_batch - exits.length,
    );
    return [...exits, ...entryOrders(state, batch, room)];
  },
});
