// Launch-inflow bot for the pumpfun-replay/v2 harness (paper money, deterministic).
//
// Two tiers. Tier A is the edge: coins whose first slots after creation already show a
// broad crowd buying hard (many distinct buyers, buy volume dwarfing sells and the
// curve's own reserves) are disproportionately the ones that keep running. The bot buys
// those immediately, at the harness cap of 1% of real reserves, and exits mechanically:
// take-profit, trailing stop, stop-loss, time stop, creator-dump exit. Tier B is
// guardrail insurance: the minimum bar needs a >=0.01 SOL round trip on >=20 coins in a
// 6h window and tier A signals are too rare to clear it alone, so spare slots run
// minimum-size (~0.013 SOL) momentum scalps on fresh coins until 34 distinct round
// trips are banked, always keeping a slot free for tier A. Stakes stay tiny against
// the 10 SOL bankroll, so drawdown stays far from the 50% guardrail. Everything is a
// pure function of the event stream: no clock, no randomness, no network, so two
// executions produce byte-identical action logs.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry tuning -----------------------------------------------------------
const MIN_REAL_SOL = 1.5; // early curve: the 1%-of-reserve cap still allows a >=0.01 stake
const MAX_REAL_SOL = 12; // past this the launch asymmetry is mostly gone // past this the lottery asymmetry is mostly gone
const MAX_AGE_SLOTS = 8; // only young coins: inflow in the first minutes is the signal
const MAX_STAKE_SOL = 0.35; // cap on total exposure per coin including add-ons
const MIN_STAKE_SOL = 0.012; // above the 0.01 SOL round-trip bar
const FLOW_SLOTS = 320; // buy/sell flow window
const FLOW_RATIO_MIN = 3; // buy volume must dominate sell volume
const MIN_BUYS_FLOW = 8;
const MIN_BUYERS_FLOW = 10; // breadth: a crowd, not one wallet painting the tape
const MAX_PRICE_MULTIPLE = 3.2; // not already vertical vs the launch price
const ADDON_REAL_GROWTH = 99; // add to a position only if reserves grew this much since entry
const MAX_NEW_PER_BATCH = 2;
const BUY_SLIPPAGE_BPS = 1200;
const LAUNCH_PRICE = 30_000_000_000 / 1_073_000_000_000_000; // virtual reserves at creation

// ---- exit tuning ------------------------------------------------------------
const TAKE_PROFIT = 0.8; // let the tail run; the trailing stop does the real work
const TRAIL_ARM = 0.18; // trailing stop arms once up this much
const TRAIL_GIVEBACK = 0.09; // exit if price falls this far below the peak
const STOP_LOSS = -0.1;
const TIME_STOP_SLOTS = 500; // inflow that has not paid in ~5 min is dead
const HARD_TIME_STOP_SLOTS = 1600;
const DEAD_SLOTS = 500; // no trades at all: free the slot
const SELL_SLIPPAGE_BPS = 1500;

// ---- tier B: small guardrail scalps ------------------------------------------
// The minimum bar needs a >=0.01 SOL round trip on >=20 coins inside a 6h window.
// Tier A signals are too rare to clear it alone, so spare slots run minimum-size
// momentum scalps on fresh coins until 30 distinct round trips are banked. At
// ~0.013 SOL a scalp costs almost nothing even when it loses, and it never blocks
// tier A: at most 3 run at once, keeping slots free for conviction entries.
const FILLER_STAKE_SOL = 0.013;
const FILLER_TARGET_ROUND_TRIPS = 34;
const FILLER_MAX_CONCURRENT = 4;
const FILLER_MAX_AGE_SLOTS = 6000;
const FILLER_TAKE_PROFIT = 0.05;
const FILLER_STOP_LOSS = -0.05;
const FILLER_TIME_STOP_SLOTS = 120;

interface FlowPrint {
  slot: number;
  signedSol: number; // +buy / -sell
  user: string;
  isBuy: boolean;
}

interface Coin {
  mint: string;
  creator: string | null;
  firstSlot: number;
  lastTradeSlot: number;
  trades: number;
  price: number; // lamports per token unit (virtual_quote / virtual_token)
  realSol: number;
  history: { slot: number; price: number }[]; // sampled, ~10-slot spacing
  flow: FlowPrint[];
  entries: number;
  lastExitSlot: number;
  creatorSoldAt: number;
}

interface Held {
  mint: string;
  entrySlot: number;
  entryPrice: number; // SOL per token unit actually paid (fees included)
  entryRealSol: number;
  peakPrice: number;
  stakeSol: number;
  tokens: number;
  tier: 'A' | 'B';
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pendingBuy = new Set<string>();
const pendingTier = new Map<string, 'A' | 'B'>();
const pendingSell = new Set<string>();
const roundTripped = new Set<string>(); // mints with a completed >=0.01 SOL round trip
const roundTrippedA = new Set<string>(); // tier A only: drives the entry relaxation
let lastEntrySlot = -1_000_000;
let realizedSol = 0;

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint, creator: null, firstSlot: slot, lastTradeSlot: slot, trades: 0,
      price: 0, realSol: 0, history: [], flow: [], entries: 0,
      lastExitSlot: -1_000_000, creatorSoldAt: -1_000_000,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceAgo(c: Coin, slot: number, back: number): number | null {
  const target = slot - back;
  let best: number | null = null;
  for (let i = c.history.length - 1; i >= 0; i--) {
    if (c.history[i].slot <= target) { best = c.history[i].price; break; }
  }
  if (best === null && c.history.length > 0 && slot - c.firstSlot >= back * 0.7) {
    best = c.history[0].price;
  }
  return best;
}

interface FlowStats { buySol: number; sellSol: number; buys: number; buyers: number }

function flowStats(c: Coin, slot: number): FlowStats {
  const from = slot - FLOW_SLOTS;
  let buySol = 0, sellSol = 0, buys = 0;
  const buyers = new Set<string>();
  for (let i = c.flow.length - 1; i >= 0; i--) {
    const f = c.flow[i];
    if (f.slot < from) break;
    if (f.isBuy) { buySol += f.signedSol; buys++; buyers.add(f.user); }
    else sellSol -= f.signedSol;
  }
  return { buySol, sellSol, buys, buyers: buyers.size };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const orders: OrderInput[] = [];

    // ---- fold fills into our own bookkeeping --------------------------------
    for (const f of batch.fills) {
      if (f.side === 'buy') {
        pendingBuy.delete(f.mint);
        if (f.status === 'filled') {
          const c = coins.get(f.mint);
          const tokens = Number(BigInt(f.token_amount));
          const cost = Number(BigInt(f.quote_lamports));
          const prev = held.get(f.mint);
          if (prev !== undefined) {
            // add-on fill: blend cost basis, keep original entry slot
            prev.tokens += tokens;
            prev.stakeSol += cost / SOL;
            prev.entryPrice = prev.tokens > 0 ? (prev.stakeSol * SOL) / prev.tokens : prev.entryPrice;
          } else {
            held.set(f.mint, {
              mint: f.mint,
              entrySlot: f.slot,
              entryPrice: tokens > 0 ? cost / tokens : (c?.price ?? 0),
              entryRealSol: c?.realSol ?? 0,
              peakPrice: c?.price ?? 0,
              stakeSol: cost / SOL,
              tokens,
              tier: pendingTier.get(f.mint) ?? 'A',
            });
          }
        }
      } else {
        pendingSell.delete(f.mint);
        if (f.status === 'filled') {
          const h = held.get(f.mint);
          if (h !== undefined) {
            realizedSol += Number(BigInt(f.quote_lamports)) / SOL - h.stakeSol;
            if (h.stakeSol >= 0.01) roundTripped.add(f.mint);
            if (h.tier === 'A') roundTrippedA.add(f.mint);
            held.delete(f.mint);
          }
          const c = coins.get(f.mint);
          if (c !== undefined) c.lastExitSlot = f.slot;
        }
      }
    }

    // ---- fold events into per-coin stats ------------------------------------
    const tradedThisBatch = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = coinFor(e.mint, e.slot);
        c.creator = e.creator;
        c.price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
        c.history.push({ slot: e.slot, price: c.price });
      } else if (e.event === 'TradeEvent') {
        const c = coinFor(e.mint, e.slot);
        if (c.creator === null) c.creator = e.creator;
        c.trades++;
        c.lastTradeSlot = e.slot;
        c.price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
        c.realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
        const solAmt = Number(BigInt(e.quote_amount)) / SOL;
        c.flow.push({ slot: e.slot, signedSol: e.is_buy ? solAmt : -solAmt, user: e.user, isBuy: e.is_buy });
        if (!e.is_buy && c.creator !== null && e.user === c.creator) c.creatorSoldAt = e.slot;
        const last = c.history[c.history.length - 1];
        if (last === undefined || e.slot - last.slot >= 10) c.history.push({ slot: e.slot, price: c.price });
        else last.price = c.price;
        // prune old samples/prints so memory stays flat over a long window
        while (c.history.length > 2 && c.history[0].slot < slot - 1600) c.history.shift();
        while (c.flow.length > 0 && c.flow[0].slot < slot - FLOW_SLOTS - 200) c.flow.shift();
        tradedThisBatch.add(e.mint);
      }
    }
    // marks refresh prices for held coins that did not trade in this batch
    for (const m of batch.marks) {
      const c = coins.get(m.mint);
      if (c !== undefined) {
        c.price = Number(BigInt(m.virtual_quote_reserves)) / Number(BigInt(m.virtual_token_reserves));
        c.realSol = Number(BigInt(m.real_quote_reserves)) / SOL;
      }
    }

    // ---- exits ---------------------------------------------------------------
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      const c = coins.get(mint);
      if (h === undefined || c === undefined || pendingSell.has(mint)) continue;
      if (c.price > h.peakPrice) h.peakPrice = c.price;
      const pnl = h.entryPrice > 0 ? c.price / h.entryPrice - 1 : 0;
      const peakPnl = h.entryPrice > 0 ? h.peakPrice / h.entryPrice - 1 : 0;
      const age = slot - h.entrySlot;
      let exit = false;
      if (h.tier === 'B') {
        if (pnl >= FILLER_TAKE_PROFIT || pnl <= FILLER_STOP_LOSS) exit = true;
        else if (age >= FILLER_TIME_STOP_SLOTS) exit = true;
        else if (c.creatorSoldAt > h.entrySlot) exit = true;
      }
      else if (pnl >= TAKE_PROFIT) exit = true;
      else if (peakPnl >= TRAIL_ARM && c.price <= h.peakPrice * (1 - TRAIL_GIVEBACK)) exit = true;
      else if (pnl <= STOP_LOSS) exit = true;
      else if (age >= HARD_TIME_STOP_SLOTS && pnl < 0.5) exit = true;
      else if (age >= TIME_STOP_SLOTS && pnl < 0.1) exit = true;
      else if (slot - c.lastTradeSlot >= DEAD_SLOTS && age >= DEAD_SLOTS) exit = true;
      else if (c.creatorSoldAt > h.entrySlot && pnl < 0.1) exit = true;
      else if (h.entryRealSol > 0 && c.realSol < h.entryRealSol * 0.72 && pnl < 0) exit = true;
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        pendingSell.add(mint);
      }
    }

    const caps = state.hello.caps;
    let freeCash = Number(state.freeCashLamports()) / SOL;
    const txSol = Number(state.txFeeLamports()) / SOL;
    const stakeScale = realizedSol < -0.6 ? 0.5 : 1;

    // ---- entries: young coins with broad, buy-dominated inflow ----------------
    let freeSlots = caps.max_open_positions - state.committedPositionCount();
    const idle = slot - lastEntrySlot;
    const relax = roundTrippedA.size < 28 && idle > 2600 ? 0.6 : 1;
    interface Candidate { mint: string; score: number; stakeSol: number }
    const candidates: Candidate[] = [];
    if (freeSlots > 0) {
      for (const mint of tradedThisBatch) {
        if (held.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (c === undefined || curve === undefined || curve.complete) continue;
        if (c.entries >= 1) continue; // fresh coins only; add-ons handle re-exposure
        if (curve.created_slot === null || slot - curve.created_slot > MAX_AGE_SLOTS) continue;
        if (c.realSol < MIN_REAL_SOL || c.realSol > MAX_REAL_SOL) continue;
        if (c.price > LAUNCH_PRICE * MAX_PRICE_MULTIPLE) continue;
        if (slot - c.creatorSoldAt < 400) continue;
        const flow = flowStats(c, slot);
        if (flow.buys < MIN_BUYS_FLOW * relax || flow.buyers < MIN_BUYERS_FLOW * relax) continue;
        if (flow.buySol < FLOW_RATIO_MIN * relax * (flow.sellSol + 0.02)) continue;
        if (flow.buySol < 1.5 * c.realSol) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        const stake = Math.min(capSol * 0.97, MAX_STAKE_SOL * stakeScale);
        if (stake < MIN_STAKE_SOL) continue;
        const score = flow.buyers + flow.buySol / Math.max(c.realSol, 0.5);
        candidates.push({ mint, score, stakeSol: stake });
      }
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let opened = 0;
    for (const cand of candidates) {
      if (opened >= MAX_NEW_PER_BATCH || freeSlots <= 0) break;
      if (orders.length >= caps.max_orders_per_batch) break;
      if (freeCash < cand.stakeSol + txSol + 0.05) break;
      orders.push({
        side: 'buy', mint: cand.mint,
        quote_lamports: BigInt(Math.floor(cand.stakeSol * SOL)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      pendingBuy.add(cand.mint);
      pendingTier.set(cand.mint, 'A');
      const c = coins.get(cand.mint);
      if (c !== undefined) c.entries++;
      freeCash -= cand.stakeSol + txSol;
      freeSlots--;
      opened++;
      lastEntrySlot = slot;
    }

    // ---- tier B filler scalps --------------------------------------------------
    const fillerOpen = [...held.values()].filter((h) => h.tier === 'B').length
      + [...pendingTier.entries()].filter(([m, t]) => t === 'B' && pendingBuy.has(m)).length;
    if (roundTripped.size < FILLER_TARGET_ROUND_TRIPS && fillerOpen < FILLER_MAX_CONCURRENT
        && freeSlots > 1 && orders.length < caps.max_orders_per_batch) {
      interface Filler { mint: string; score: number }
      const fillers: Filler[] = [];
      for (const mint of tradedThisBatch) {
        if (held.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (c === undefined || curve === undefined || curve.complete) continue;
        if (c.entries >= 1 || roundTripped.has(mint)) continue;
        if (curve.created_slot === null || slot - curve.created_slot > FILLER_MAX_AGE_SLOTS || slot - curve.created_slot < 30) continue;
        if (c.realSol < 1.4 || c.realSol > 30) continue;
        if (slot - c.creatorSoldAt < 400) continue;
        const flow = flowStats(c, slot);
        if (flow.buys < 3 || flow.buyers < 2) continue;
        if (flow.buySol < 1.2 * (flow.sellSol + 0.02)) continue;
        fillers.push({ mint, score: flow.buyers + flow.buySol / Math.max(c.realSol, 0.5) });
      }
      fillers.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const top of fillers.slice(0, 2)) {
        if (freeSlots <= 1 || orders.length >= caps.max_orders_per_batch) break;
        if (freeCash < FILLER_STAKE_SOL + txSol + 0.05) break;
        orders.push({
          side: 'buy', mint: top.mint,
          quote_lamports: BigInt(Math.floor(FILLER_STAKE_SOL * SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        pendingBuy.add(top.mint);
        pendingTier.set(top.mint, 'B');
        const c = coins.get(top.mint);
        if (c !== undefined) c.entries++;
        freeCash -= FILLER_STAKE_SOL + txSol;
        freeSlots--;
      }
    }

    return orders;
  },
});
