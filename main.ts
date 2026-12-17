// Pump.fun 6H paper sprint bot (agent-fun/replay/v2, plain JS in main.ts).
//
// Strategy: diversified, risk-managed momentum.
//  - Watch every curve's trade flow: decayed buy/sell SOL volume, distinct
//    buyers, trade count, price history, real SOL reserve (liquidity).
//  - Enter only coins with confirmed momentum: price up over ~300 slots but
//    not parabolic, buy volume dominating, many distinct buyers, no single
//    whale making the tape, creator has not sold, enough real reserve that
//    the 1%-of-reserve order cap allows a meaningful stake.
//  - Size by liquidity: stake = min(0.15 SOL, order cap), at least 0.04 SOL,
//    at most 5 concurrent positions on 10 SOL capital, so worst-case
//    exposure stays near 0.75 SOL and a full stop-out round costs under 1%
//    of capital. One entry per mint, ever: breadth (the 20-coin guardrail)
//    beats doubling down.
//  - Exit rules, checked every batch: hard stop -10%, take half at +20%,
//    sell all at +35%, trailing stop 10% below the peak once up +15%,
//    momentum-flip exit, reserve-collapse exit, creator-sell exit, and a
//    time stop (~18 min, sooner for dead money) to free slots.
//  - Circuit breaker: halve stakes after -0.6 SOL marked equity, stop new
//    buys after -1.5 SOL. Fees are ~1.25% a side plus tx, so entries need
//    a real move; the momentum filter is what pays for them.
//  - If half the window passes with too few distinct coins traded, entry
//    thresholds relax in steps so the 20 round-trip guardrail is met with
//    smaller stakes rather than missed.
// Revision after the first local dev grade (-0.61 SOL over 57 coins,
// 31.6% win rate): that bot chased extended moves too often and too big.
// Entries now need 20+ buyers, 70% buy share, 8+ SOL reserve and a
// non-parabolic 300-slot move; stake is 0.15 SOL, stop -10%, time stop
// ~18 min. Fewer, better-confirmed trades should cut fee drag.
// Deterministic: no clock, no randomness, no environment reads.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

const SOL = 1e9;
const TARGET_STAKE = 150_000_000n; // 0.15 SOL (revision: dev grade showed 0.25 overtraded)
const MIN_STAKE = 40_000_000n; // 0.04 SOL, safely over the 0.01 round-trip bar
const MAX_HOLD_SLOTS = 2700; // ~18 minutes: momentum that has not paid by then is dead
const DEAD_HOLD_SLOTS = 1800;

const stats = new Map(); // mint -> flow stats
const held = new Map(); // mint -> {entrySlot, entryReserve, peak, partial}
const tradedBefore = new Set();
let firstSlot = -1;
let orderSeq = 0;
let lastPruneSlot = 0;

function statFor(mint, slot) {
  let s = stats.get(mint);
  if (s === undefined) {
    s = {
      firstSlot: slot, firstPrice: 0, price: 0, hist: [], lastHistSlot: -99,
      trades: 0, buyers: new Set(), buyVol: 0, sellVol: 0, maxBuy: 0,
      lastDecaySlot: slot, lastTradeSlot: slot, creator: null, devSold: false,
    };
    stats.set(mint, s);
  }
  return s;
}

function priceOf(curve) {
  const vt = Number(curve.virtual_token_reserves);
  return vt > 0 ? Number(curve.virtual_quote_reserves) / vt : 0;
}

function priceAgo(s, slot, ago) {
  // Oldest sampled price at or before slot-ago (hist is slot-ordered).
  let p = 0;
  for (const [hs, hp] of s.hist) {
    if (hs > slot - ago) break;
    p = hp;
  }
  return p;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const touched = new Set();

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const s = statFor(e.mint, slot);
        s.creator = e.creator;
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const s = statFor(e.mint, slot);
      const curve = state.curves.get(e.mint);
      if (curve !== undefined) {
        s.price = priceOf(curve);
        if (s.firstPrice === 0 && s.price > 0) s.firstPrice = s.price;
        if (slot - s.lastHistSlot >= 15 && s.price > 0) {
          s.hist.push([slot, s.price]);
          s.lastHistSlot = slot;
          while (s.hist.length > 2 && s.hist[1][0] < slot - 1800) s.hist.shift();
        }
      }
      const gap = slot - s.lastDecaySlot;
      if (gap > 0) {
        const f = Math.exp(-gap / 600);
        s.buyVol *= f; s.sellVol *= f; s.maxBuy *= f;
        s.lastDecaySlot = slot;
      }
      const sol = Number(BigInt(e.sol_amount)) / SOL;
      s.trades++;
      s.lastTradeSlot = slot;
      if (e.is_buy) {
        s.buyVol += sol;
        if (sol > s.maxBuy) s.maxBuy = sol;
        if (s.buyers.size < 200) s.buyers.add(e.user);
      } else {
        s.sellVol += sol;
        if (s.creator !== null && e.user === s.creator) s.devSold = true;
      }
      touched.add(e.mint);
    }

    const orders = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const pendingSell = new Set();
    const pendingBuy = new Set();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    // ---- exits first: freeing a slot and locking profit outrank entries
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders || pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      let info = held.get(mint);
      if (info === undefined) {
        info = { entrySlot: slot, entryReserve: curve.real_quote_reserves, peak: 1, partial: false };
        held.set(mint, info);
      }
      const price = priceOf(curve);
      const value = Number(pos.token_amount) * price;
      const ratio = pos.cost_lamports > 0n ? value / Number(pos.cost_lamports) : 1;
      if (ratio > info.peak) info.peak = ratio;
      const s = stats.get(mint);
      const age = slot - info.entrySlot;
      const flip = s !== undefined && s.sellVol > 0.4 && s.sellVol > s.buyVol * 1.6;
      const reserveGone = info.entryReserve > 0n &&
        curve.real_quote_reserves * 5n < info.entryReserve * 2n;

      let sellAll = false;
      let sellHalf = false;
      if (ratio <= 0.90) sellAll = true; // hard stop (revision: -10%, not -14%)
      else if (ratio >= 1.35) sellAll = true; // take profit
      else if (info.peak >= 1.15 && ratio <= info.peak * 0.90) sellAll = true; // trailing
      else if (s !== undefined && s.devSold) sellAll = true;
      else if (reserveGone) sellAll = true;
      else if (flip && ratio < 1.05) sellAll = true;
      else if (age >= MAX_HOLD_SLOTS) sellAll = true;
      else if (age >= DEAD_HOLD_SLOTS && ratio > 0.97 && ratio < 1.03) sellAll = true;
      else if (ratio >= 1.20 && !info.partial) sellHalf = true;

      if (sellAll || sellHalf) {
        const amount = sellHalf ? pos.token_amount / 2n : pos.token_amount;
        if (amount > 0n) {
          orders.push({
            side: 'sell', mint, token_amount: amount,
            max_slippage_bps: ratio <= 0.9 ? 1500 : 800,
            client_id: 'o' + (++orderSeq),
          });
          if (sellHalf) info.partial = true;
          else held.delete(mint);
        }
      }
    }

    // ---- equity circuit breaker (marked to curve price)
    let equity = Number(state.cash);
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve !== undefined) equity += Number(pos.token_amount) * priceOf(curve);
    }
    const capital = Number(BigInt(state.hello.capital.lamports));
    const drawdown = capital - equity;
    if (drawdown > 1.5 * SOL) return orders; // protect the book, no new buys
    const stakeCap = drawdown > 0.6 * SOL ? TARGET_STAKE / 2n : TARGET_STAKE;

    // ---- entries: relax thresholds late if breadth is behind schedule
    const behind = elapsed > 20000 && tradedBefore.size < 12;
    const veryBehind = elapsed > 35000 && tradedBefore.size < 16;
    const minBuyers = veryBehind ? 8 : behind ? 12 : 20;
    const minTrades = veryBehind ? 16 : behind ? 24 : 40;
    const minMomentum = veryBehind ? 1.03 : behind ? 1.05 : 1.08;
    const minBuyShare = veryBehind ? 0.60 : behind ? 0.65 : 0.70;

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();

    // Rank touched candidates by momentum strength, best first.
    const candidates = [];
    for (const mint of touched) {
      if (tradedBefore.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
      const s = stats.get(mint);
      const curve = state.curves.get(mint);
      if (s === undefined || curve === undefined || curve.complete || s.devSold) continue;
      const age = slot - s.firstSlot;
      if (age < 50 || age > 15000) continue;
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      if (reserveSol < 8 || reserveSol > 80) continue;
      if (s.trades < minTrades || s.buyers.size < minBuyers) continue;
      const flow = s.buyVol + s.sellVol;
      if (flow < 2.5 || s.buyVol / flow < minBuyShare) continue;
      if (s.maxBuy > s.buyVol * 0.6) continue; // one-whale tape
      const past = priceAgo(s, slot, 300);
      if (past <= 0 || s.price <= 0) continue;
      const momentum = s.price / past;
      if (momentum < minMomentum || momentum > 1.35) continue; // not parabolic
      if (s.firstPrice > 0 && s.price / s.firstPrice > 2.5) continue; // already ran
      candidates.push({ mint, score: momentum * Math.min(2, s.buyVol / 3) });
    }
    candidates.sort((a, b) => b.score - a.score);

    for (const { mint } of candidates) {
      if (orders.length >= maxOrders || slotsFree <= 0) break;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < stakeCap ? cap : stakeCap;
      if (amount < MIN_STAKE || free < amount + tx) continue;
      orders.push({
        side: 'buy', mint, quote_lamports: amount,
        max_slippage_bps: 500, client_id: 'o' + (++orderSeq),
      });
      tradedBefore.add(mint);
      const curve = state.curves.get(mint);
      held.set(mint, {
        entrySlot: slot,
        entryReserve: curve === undefined ? 0n : curve.real_quote_reserves,
        peak: 1, partial: false,
      });
      free -= amount + tx;
      slotsFree--;
    }

    // ---- prune stale stats so a 6h stream stays bounded
    if (slot - lastPruneSlot > 5000) {
      lastPruneSlot = slot;
      for (const [mint, s] of stats) {
        if (!state.positions.has(mint) && slot - s.lastTradeSlot > 20000) stats.delete(mint);
      }
    }

    return orders;
  },
});
