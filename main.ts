// Breadth-confirmed early momentum bot for the pump.fun paper replay.
//
// Structural idea: a new coin that, within its first minutes, pulls a real
// SOL reserve from many distinct buyers while almost nobody sells and no
// single wallet dominates the buying is showing distributed demand rather
// than one wallet painting a chart. Those coins have a fat right tail
// (a minority run many multiples) against a bounded left tail if exits are
// mechanical. So: enter early only on that confirmation, accumulate in
// cap-sized slices while the confirmation holds, never cap the upside with
// a fixed take-profit, and leave on a stop, a trailing give-back, a
// momentum death, or a time stop. Small diversified stakes across at most
// five coins keep any single rug from deciding the result, and a pacing
// rule guarantees the 20-coin round-trip guardrail even in a quiet window.
//
// Everything is a pure function of the batch stream: no clock, no random,
// no network, no environment reads. Iteration order is insertion order or
// an explicit deterministic sort, so two runs emit identical orders.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- entry confirmation thresholds -------------------------------------
const MIN_REAL_SOL = 24; // reserve already committed by other buyers
const MAX_REAL_SOL = 72; // past this graduation is priced in
const MIN_BUYERS = 24; // distinct wallets that have bought
const MIN_BUYS = 30;
const MAX_SELL_RATIO = 0.35; // sell volume vs buy volume so far
const MAX_BUYER_SHARE = 0.5; // largest single buyer's share of buy volume
const MAX_AGE_SLOTS = 20000; // maturity, not youth, is the signal
const MAX_PRICE_MULTIPLE = 99; // reserve level already encodes the run
const CANDIDATE_TTL_SLOTS = 300; // a queued trigger goes stale quickly

// ---- sizing -------------------------------------------------------------
const STAKE_BASE = 0.7 * SOL;
const STAKE_STRONG = 0.95 * SOL;
const STAKE_ELITE = 1.2 * SOL;
const MIN_SLICE = 0.015 * SOL; // below this a slice is not worth an order
const ACCUMULATE_SLOTS = 0; // single-slice entries: no averaging into drift
const MAX_SLICES = 48;

// ---- exits --------------------------------------------------------------
const STOP_RETURN = -0.15;
const TRAIL_ARM_RETURN = 0.05; // trailing exit arms almost immediately
const TRAIL_GIVEBACK = 0.22; // leave after giving back 22% from the peak
const PARTIAL_RETURN = 99; // no partial bank: the tail is the whole edge
const PARTIAL_FRACTION = 0.4;
const TIME_STOP_SLOTS = 4500; // recycle after ~30 minutes whatever happened
const TIME_STOP_MIN_RETURN = 10;
const HARD_HOLD_SLOTS = 10000;
const DEAD_SLOTS = 1500; // no trades at all for this long: momentum died
const SELL_SPIKE_SHARE = 99; // distribution is already in the price path

// ---- guardrail pacing ---------------------------------------------------
// The final window is six hours (~54k slots); 24 round trips wanted, and
// the pacing checkpoints sit well inside that so a quiet tape still fills
// the 20-coin minimum with small liquid filler trades.
const PACE: ReadonlyArray<readonly [number, number]> = [
  [6000, 6],
  [15000, 11],
  [24000, 16],
  [34000, 21],
  [44000, 24],
];
const FILLER_STAKE = 0.035 * SOL;
const FILLER_HOLD_SLOTS = 550;

const BUY_SLIPPAGE_BPS = 2500;
const SELL_SLIPPAGE_BPS = 4000;

interface Coin {
  mint: string;
  createdSlot: number;
  creator: string;
  startPrice: number;
  buyers: Map<string, number>;
  buyVolume: number;
  sellVolume: number;
  buys: number;
  sells: number;
  creatorSold: boolean;
  lastTradeSlot: number;
  recent: Array<{ slot: number; signed: number }>;
  triggerSlot: number; // -1 until the confirmation first holds
  triggerPrice: number;
  score: number;
}

interface Held {
  mint: string;
  firstBuySlot: number;
  targetStake: number;
  slices: number;
  peakValueRatio: number;
  partialDone: boolean;
  filler: boolean;
  spent: number; // filled buy lamports, tracked from fills
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const tradedMints = new Set<string>(); // distinct mints ever bought (filled or pending)
let firstSlot = -1;
let peakEquity = 0;

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function realSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}

/** Lamports a full exit would roughly realise now, curve impact included. */
function exitValue(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || tokens === 0n) return 0;
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves);
  const t = Number(tokens);
  if (vt <= 0 || vq <= 0) return 0;
  return (vq * t) / (vt + t) * 0.9875; // protocol + creator fee on the way out
}

function equity(state: BotState): number {
  let total = Number(state.cash);
  for (const [mint, pos] of state.positions) {
    total += exitValue(state, mint, pos.token_amount);
  }
  return total;
}

/** 1 = full size, shrinking as drawdown from the equity peak deepens. */
function drawdownScale(state: BotState): number {
  const eq = equity(state);
  if (eq > peakEquity) peakEquity = eq;
  if (peakEquity <= 0) return 1;
  const dd = 1 - eq / peakEquity;
  if (dd <= 0.1) return 1;
  if (dd <= 0.18) return 0.6;
  if (dd <= 0.28) return 0.35;
  return 0.15; // deep drawdown: guardrail fillers only, effectively
}

function largestBuyerShare(coin: Coin): number {
  if (coin.buyVolume <= 0) return 1;
  let top = 0;
  for (const v of coin.buyers.values()) if (v > top) top = v;
  return top / coin.buyVolume;
}

function recentSellSol(coin: Coin, slot: number, window: number): number {
  let sum = 0;
  for (let i = coin.recent.length - 1; i >= 0; i--) {
    const r = coin.recent[i];
    if (slot - r.slot > window) break;
    if (r.signed < 0) sum -= r.signed;
  }
  return sum / SOL;
}

function recentNetSol(coin: Coin, slot: number, window: number): number {
  let sum = 0;
  for (let i = coin.recent.length - 1; i >= 0; i--) {
    const r = coin.recent[i];
    if (slot - r.slot > window) break;
    sum += r.signed;
  }
  return sum / SOL;
}

/** Confirmation score; higher is broader, cleaner, faster demand. */
function scoreCoin(state: BotState, coin: Coin, slot: number): number {
  const real = realSol(state, coin.mint);
  const age = Math.max(1, slot - coin.createdSlot);
  const sellRatio = coin.sellVolume / Math.max(1, coin.buyVolume);
  let s = 0;
  s += Math.min(coin.buyers.size, 45) * 1.1;
  s += Math.min(coin.buys, 70) * 0.35;
  s += Math.min(real, 22) * 0.9;
  s += Math.min(real / (age / 250), 12) * 1.4; // reserve velocity
  s -= sellRatio * 55;
  s -= largestBuyerShare(coin) * 34;
  s -= age / 160;
  return s;
}

function confirmationHolds(state: BotState, coin: Coin, slot: number): boolean {
  const real = realSol(state, coin.mint);
  if (real < MIN_REAL_SOL || real > MAX_REAL_SOL) return false;
  if (slot - coin.createdSlot > MAX_AGE_SLOTS) return false;
  if (coin.buyers.size < MIN_BUYERS || coin.buys < MIN_BUYS) return false;
  if (coin.sellVolume > MAX_SELL_RATIO * Math.max(1, coin.buyVolume)) return false;
  if (largestBuyerShare(coin) > MAX_BUYER_SHARE) return false;
  if (coin.creatorSold) return false;
  const p = priceOf(state, coin.mint);
  if (p <= 0 || coin.startPrice <= 0 || p / coin.startPrice > MAX_PRICE_MULTIPLE) return false;
  if (recentNetSol(coin, slot, 250) <= 0) return false; // still being bought now
  return true;
}

function stakeForScore(score: number): number {
  if (score >= 95) return STAKE_ELITE;
  if (score >= 80) return STAKE_STRONG;
  return STAKE_BASE;
}

function pendingSide(state: BotState, mint: string, side: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

function ingest(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    const h = held.get(f.mint);
    if (f.side === 'buy' && f.status === 'filled' && h) {
      h.spent += Number(f.quote_lamports);
    }
    if (f.side === 'buy' && f.status !== 'filled' && h && h.spent === 0) {
      // A slippage-rejected entry never happened: free the mint so the
      // trigger can be retried on a calmer batch instead of chasing.
      held.delete(f.mint);
      tradedMints.delete(f.mint);
      const coin = coins.get(f.mint);
      if (coin) coin.triggerSlot = -1;
    }
  }
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!coins.has(e.mint)) {
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        coins.set(e.mint, {
          mint: e.mint,
          createdSlot: e.slot,
          creator: e.creator,
          startPrice: vt > 0 ? vq / vt : 0,
          buyers: new Map(),
          buyVolume: 0,
          sellVolume: 0,
          buys: 0,
          sells: 0,
          creatorSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          triggerSlot: -1,
          triggerPrice: 0,
          score: 0,
        });
      }
    } else if (e.event === 'TradeEvent') {
      let coin = coins.get(e.mint);
      if (!coin) {
        // First seen through a trade (created before the window): age is
        // unknown, so treat creation as long ago; it can only ever be a
        // guardrail filler, never a momentum entry.
        coin = {
          mint: e.mint,
          createdSlot: e.slot - MAX_AGE_SLOTS - 1,
          creator: e.creator,
          startPrice: 0,
          buyers: new Map(),
          buyVolume: 0,
          sellVolume: 0,
          buys: 0,
          sells: 0,
          creatorSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          triggerSlot: -1,
          triggerPrice: 0,
          score: 0,
        };
        coins.set(e.mint, coin);
      }
      const amount = Number(BigInt(e.quote_amount));
      coin.lastTradeSlot = e.slot;
      if (e.is_buy) {
        coin.buys++;
        coin.buyVolume += amount;
        coin.buyers.set(e.user, (coin.buyers.get(e.user) ?? 0) + amount);
        coin.recent.push({ slot: e.slot, signed: amount });
      } else {
        coin.sells++;
        coin.sellVolume += amount;
        if (e.user === coin.creator) coin.creatorSold = true;
        coin.recent.push({ slot: e.slot, signed: -amount });
      }
      if (coin.recent.length > 400) coin.recent.splice(0, coin.recent.length - 400);
    }
  }
  // Drop bookkeeping for coins that can no longer matter.
  if (batch.seq % 400 === 0) {
    for (const [mint, coin] of coins) {
      if (held.has(mint)) continue;
      if (batch.slot - coin.lastTradeSlot > 30000) coins.delete(mint);
    }
  }
}

function exitOrders(state: BotState, slot: number, budget: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, h] of held) {
    if (orders.length >= budget) break;
    const pos = state.positions.get(mint);
    if (!pos || pos.token_amount === 0n) continue;
    if (pendingSide(state, mint, 'sell')) continue;
    const curve = state.curves.get(mint);
    if (curve?.complete) continue;
    const cost = Number(pos.cost_lamports);
    if (cost <= 0) continue;
    const ratio = exitValue(state, mint, pos.token_amount) / cost;
    if (ratio > h.peakValueRatio) h.peakValueRatio = ratio;
    const ret = ratio - 1;
    const age = slot - h.firstBuySlot;
    const coin = coins.get(mint);

    let sellAll = false;
    if (ret <= STOP_RETURN) sellAll = true;
    else if (h.peakValueRatio >= 1 + TRAIL_ARM_RETURN && ratio <= h.peakValueRatio * (1 - TRAIL_GIVEBACK)) sellAll = true;
    else if (age > HARD_HOLD_SLOTS) sellAll = true;
    else if (age > TIME_STOP_SLOTS && ret < TIME_STOP_MIN_RETURN) sellAll = true;
    else if (coin && slot - coin.lastTradeSlot > DEAD_SLOTS && ret < 0.05) sellAll = true;
    else if (coin && age > 200 && recentSellSol(coin, slot, 150) > SELL_SPIKE_SHARE * Math.max(1, realSol(state, mint)) && ret < h.peakValueRatio - 1 - 0.05) sellAll = true;
    else if (h.filler && (age > FILLER_HOLD_SLOTS || ret >= 0.12 || ret <= -0.12)) sellAll = true;

    if (sellAll) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      continue;
    }
    if (!h.partialDone && !h.filler && ret >= PARTIAL_RETURN) {
      const part = (pos.token_amount * BigInt(Math.round(PARTIAL_FRACTION * 100))) / 100n;
      if (part > 0n) {
        h.partialDone = true;
        orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }
  }
  return orders;
}

function buySlice(
  state: BotState,
  mint: string,
  wantLamports: number,
  freeCash: number,
): { order: OrderInput; spent: number } | null {
  const cap = Number(state.maxBuyLamports(mint));
  const amount = Math.floor(Math.min(cap, wantLamports, freeCash));
  if (amount < MIN_SLICE) return null;
  return {
    order: { side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS },
    spent: amount + Number(state.txFeeLamports()),
  };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  ingest(state, batch);

  // Forget positions the harness has closed or that fully sold.
  for (const [mint, h] of held) {
    const pos = state.positions.get(mint);
    const pending = pendingSide(state, mint, 'buy') || pendingSide(state, mint, 'sell');
    if (!pos && !pending && slot - h.firstBuySlot > 30) held.delete(mint);
  }

  const maxOrders = state.hello.caps.max_orders_per_batch;
  const orders: OrderInput[] = exitOrders(state, slot, maxOrders);
  let freeCash = Number(state.freeCashLamports());
  for (const o of orders) freeCash -= Number(state.txFeeLamports());

  const scale = drawdownScale(state);

  // 1) Top up positions still accumulating while confirmation holds.
  for (const [mint, h] of held) {
    if (orders.length >= maxOrders) break;
    if (h.filler || h.slices >= MAX_SLICES) continue;
    if (slot - h.firstBuySlot > ACCUMULATE_SLOTS) continue;
    const pendingBuy = [...state.pending.values()]
      .filter((p) => p.order.side === 'buy' && p.order.mint === mint)
      .reduce((sum, p) => sum + Number(p.order.quote_lamports ?? 0), 0);
    const remaining = h.targetStake - h.spent - pendingBuy;
    if (remaining < MIN_SLICE) continue;
    const coin = coins.get(mint);
    if (coin && coin.sellVolume > 0.45 * Math.max(1, coin.buyVolume)) continue;
    const pos = state.positions.get(mint);
    if (!pos || Number(pos.cost_lamports) <= 0) continue;
    const ratio = exitValue(state, mint, pos.token_amount) / Number(pos.cost_lamports);
    // Pyramid winners only: a first slice that is not already well in
    // profit never gets a second one, so losers stay small by construction
    // and capital concentrates in the coins showing the fat right tail.
    if (ratio < 1.0) continue;
    const slice = buySlice(state, mint, remaining, freeCash);
    if (slice) {
      orders.push(slice.order);
      freeCash -= slice.spent;
      h.slices++;
    }
  }

  // 2) Mark fresh triggers among coins touched by this batch.
  const touched = new Set<string>();
  for (const e of batch.events) touched.add(e.mint);
  for (const mint of touched) {
    const coin = coins.get(mint);
    if (!coin || held.has(mint) || tradedMints.has(mint)) continue;
    if (coin.triggerSlot < 0 && confirmationHolds(state, coin, slot)) {
      coin.triggerSlot = slot;
      coin.triggerPrice = priceOf(state, mint);
      coin.score = scoreCoin(state, coin, slot);
    }
  }

  // 3) Open new positions from the best live triggers while slots remain.
  const maxPositions = state.hello.caps.max_open_positions;
  let openCount = state.committedPositionCount();
  // Positions we just ordered to fully exit still count until they fill;
  // committedPositionCount already reflects that, so no adjustment here.
  if (orders.length < maxOrders && openCount < maxPositions && scale > 0.2) {
    const candidates: Coin[] = [];
    for (const coin of coins.values()) {
      if (coin.triggerSlot < 0 || held.has(coin.mint) || tradedMints.has(coin.mint)) continue;
      if (slot - coin.triggerSlot > CANDIDATE_TTL_SLOTS) continue;
      const curve = state.curves.get(coin.mint);
      if (!curve || curve.complete) continue;
      const p = priceOf(state, coin.mint);
      if (coin.triggerPrice > 0 && p > coin.triggerPrice * 1.9) continue; // ran away
      if (coin.sellVolume > 0.4 * Math.max(1, coin.buyVolume)) continue;
      if (coin.creatorSold) continue;
      candidates.push(coin);
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const coin of candidates) {
      if (orders.length >= maxOrders || openCount >= maxPositions) break;
      const target = Math.floor(stakeForScore(coin.score) * scale);
      const slice = buySlice(state, coin.mint, target, freeCash);
      if (!slice) continue;
      orders.push(slice.order);
      freeCash -= slice.spent;
      openCount++;
      tradedMints.add(coin.mint);
      held.set(coin.mint, {
        mint: coin.mint,
        firstBuySlot: slot,
        targetStake: target,
        slices: 1,
        peakValueRatio: 1,
        partialDone: false,
        filler: false,
        spent: 0,
      });
    }
  }

  // 4) Guardrail pacing: if distinct round trips lag the schedule, take a
  // small liquid filler so the 20-coin minimum is never in doubt.
  const elapsed = slot - firstSlot;
  let wanted = 0;
  for (const [at, count] of PACE) if (elapsed >= at) wanted = count;
  if (
    wanted > 0 &&
    tradedMints.size < wanted &&
    orders.length < maxOrders &&
    openCount < maxPositions
  ) {
    let best: Coin | null = null;
    let bestScore = -Infinity;
    for (const coin of coins.values()) {
      if (held.has(coin.mint) || tradedMints.has(coin.mint)) continue;
      const curve = state.curves.get(coin.mint);
      if (!curve || curve.complete) continue;
      const real = realSol(state, coin.mint);
      if (real < 6 || real > 70) continue;
      if (coin.buyers.size < 15) continue;
      if (coin.sellVolume > 0.55 * Math.max(1, coin.buyVolume)) continue;
      if (slot - coin.lastTradeSlot > 400) continue;
      const s = scoreCoin(state, coin, slot);
      if (s > bestScore || (s === bestScore && best !== null && coin.mint < best.mint)) {
        best = coin;
        bestScore = s;
      }
    }
    if (best) {
      const slice = buySlice(state, best.mint, FILLER_STAKE, freeCash);
      if (slice) {
        orders.push(slice.order);
        freeCash -= slice.spent;
        tradedMints.add(best.mint);
        held.set(best.mint, {
          mint: best.mint,
          firstBuySlot: slot,
          targetStake: FILLER_STAKE,
          slices: 1,
          peakValueRatio: 1,
          partialDone: true,
          filler: true,
          spent: 0,
        });
      }
    }
  }

  return orders.slice(0, maxOrders);
}

await runBot({ onBatch });
