// Pump.fun 6H paper sprint bot.
//
// Idea: pump.fun bonding curves either die in minutes or run hard on a wave
// of fresh buyers. This bot only buys into a wave that is already visible:
// many distinct buyers, buy volume dominating sell volume over a short
// recent window, price trending up, and enough real SOL in the curve that
// the position can actually be sold again. It never snipes a brand-new
// curve blind and never averages down.
//
// Exits are mechanical: a hard stop, a first take-profit that banks half,
// a trailing stop once a trade has run, and a time stop so capital keeps
// rotating into fresh coins (the guardrail also wants 20+ coins traded).
// Everything is deterministic: decisions depend only on batch contents.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry filters -------------------------------------------------------
const MIN_REAL_SOL = 1.5; // curve must hold at least this much real SOL
const MAX_REAL_SOL = 18; // past this the easy multiple is usually gone
const WINDOW_SLOTS = 180; // flow window (~72 seconds of slots)
const MIN_BUYS = 5; // buy trades inside the window
const MIN_BUYERS = 4; // distinct buyer wallets inside the window
const MIN_BUY_SHARE = 0.65; // buy volume / (buy + sell volume)
const MIN_NET_INFLOW_SOL = 0.5; // buy volume minus sell volume
const MIN_PRICE_RISE = 1.03; // price now vs price at window start
const MAX_PRICE_RISE = 1.9; // already vertical: too late to chase
const MAX_AGE_SLOTS = 900; // only young curves (~6 minutes old)

// ---- sizing --------------------------------------------------------------
const TARGET_SOL = 0.03; // intended spend per position: small and many
const MIN_SPEND_SOL = 0.02; // below this the fees eat the trade
const MAX_POSITIONS = 5; // harness cap is also 5

// ---- exits ---------------------------------------------------------------
const STOP_LOSS = 0.9; // sell all at -10% vs entry
const TAKE_HALF = 1.4; // sell half at +40%
const TAKE_ALL = 2.2; // sell the rest at +120%
const TRAIL_ARM = 1.2; // trailing stop arms after +20%
const TRAIL_GIVEBACK = 0.78; // ...and exits on a 22% fall from the peak
const TIME_STOP_SLOTS = 1500; // hard exit after ~10 minutes
const STALE_SLOTS = 360; // exit sooner if it went nowhere
const STALE_MAX_GAIN = 1.04;
const COOLDOWN_SLOTS = 3000; // no re-entry into a coin just exited

const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 3000;

interface Flow {
  buys: number;
  sells: number;
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  priceAtStart: number;
  firstSlot: number;
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  tookHalf: boolean;
}

const flows = new Map<string, Flow>();
const held = new Map<string, Held>();
const cooldownUntil = new Map<string, number>();
const pendingSell = new Set<string>();

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function realSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / SOL : 0;
}

// Fold this batch's trades into the rolling per-coin flow window.
function observe(state: BotState, batch: Batch): void {
  for (const event of batch.events) {
    if (event.event !== 'TradeEvent') continue;
    let flow = flows.get(event.mint);
    if (!flow || batch.slot - flow.firstSlot > WINDOW_SLOTS) {
      flow = {
        buys: 0,
        sells: 0,
        buySol: 0,
        sellSol: 0,
        buyers: new Set(),
        priceAtStart: priceOf(state, event.mint),
        firstSlot: batch.slot,
      };
      flows.set(event.mint, flow);
    }
    const sol = Number(event.quote_amount) / SOL;
    if (event.is_buy) {
      flow.buys += 1;
      flow.buySol += sol;
      flow.buyers.add(event.user);
    } else {
      flow.sells += 1;
      flow.sellSol += sol;
    }
  }
  // Drop windows for coins nobody is trading any more.
  if (flows.size > 4000) {
    for (const [mint, flow] of flows) {
      if (batch.slot - flow.firstSlot > WINDOW_SLOTS * 4) flows.delete(mint);
    }
  }
}

function waveIsReal(state: BotState, mint: string, slot: number): boolean {
  const flow = flows.get(mint);
  const curve = state.curves.get(mint);
  if (!flow || !curve || curve.complete) return false;
  if (curve.created_slot !== null && slot - curve.created_slot > MAX_AGE_SLOTS) return false;
  const real = realSol(state, mint);
  if (real < MIN_REAL_SOL || real > MAX_REAL_SOL) return false;
  if (flow.buys < MIN_BUYS || flow.buyers.size < MIN_BUYERS) return false;
  const total = flow.buySol + flow.sellSol;
  if (total <= 0 || flow.buySol / total < MIN_BUY_SHARE) return false;
  if (flow.buySol - flow.sellSol < MIN_NET_INFLOW_SOL) return false;
  const now = priceOf(state, mint);
  if (flow.priceAtStart > 0 && now < flow.priceAtStart * MIN_PRICE_RISE) return false;
  if (flow.priceAtStart > 0 && now > flow.priceAtStart * MAX_PRICE_RISE) return false;
  return true;
}

// Decide exits for everything currently held; returns sell orders.
function exits(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, position] of state.positions) {
    if (pendingSell.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    let info = held.get(mint);
    if (!info) {
      info = { entrySlot: batch.slot, peakRatio: 1, tookHalf: false };
      held.set(mint, info);
    }
    const entryPrice = Number(position.cost_lamports) / Number(position.token_amount);
    const ratio = entryPrice > 0 ? priceOf(state, mint) / entryPrice : 1;
    if (ratio > info.peakRatio) info.peakRatio = ratio;
    const age = batch.slot - info.entrySlot;

    let sellAll = false;
    if (ratio <= STOP_LOSS) sellAll = true;
    else if (ratio >= TAKE_ALL) sellAll = true;
    else if (info.peakRatio >= TRAIL_ARM && ratio <= info.peakRatio * TRAIL_GIVEBACK) sellAll = true;
    else if (age >= TIME_STOP_SLOTS) sellAll = true;
    else if (age >= STALE_SLOTS && ratio < STALE_MAX_GAIN) sellAll = true;

    if (sellAll) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: position.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pendingSell.add(mint);
      cooldownUntil.set(mint, batch.slot + COOLDOWN_SLOTS);
      held.delete(mint);
    } else if (!info.tookHalf && ratio >= TAKE_HALF) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: position.token_amount / 2n,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      info.tookHalf = true;
    }
  }
  // Forget bookkeeping for positions that are gone.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }
  for (const mint of [...pendingSell]) {
    if (!state.positions.has(mint)) pendingSell.delete(mint);
  }
  return orders;
}

// Take the strongest qualifying waves we are not already in, up to `room`.
function entry(state: BotState, batch: Batch, room: number): OrderInput[] {
  if (room <= 0) return [];
  const committed = new Set<string>(state.positions.keys());
  for (const pending of state.pending.values()) committed.add(pending.order.mint);

  const candidates: { mint: string; score: number }[] = [];
  for (const mint of flows.keys()) {
    if (committed.has(mint)) continue;
    if ((cooldownUntil.get(mint) ?? 0) > batch.slot) continue;
    if (!waveIsReal(state, mint, batch.slot)) continue;
    const flow = flows.get(mint)!;
    // Rank waves by net inflow, with a bonus for broad participation.
    const score = (flow.buySol - flow.sellSol) * (1 + flow.buyers.size / 20);
    candidates.push({ mint, score });
  }
  candidates.sort((a, b) => b.score - a.score);

  const orders: OrderInput[] = [];
  let freeSol = Number(state.freeCashLamports()) / SOL;
  for (const { mint } of candidates.slice(0, room)) {
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    const spendSol = Math.min(TARGET_SOL, capSol, freeSol - 0.05);
    if (spendSol < MIN_SPEND_SOL) continue;
    freeSol -= spendSol;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(spendSol * SOL)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    observe(state, batch);
    const orders = exits(state, batch);
    const room = Math.min(MAX_POSITIONS, state.hello.caps.max_open_positions) -
      state.committedPositionCount();
    orders.push(...entry(state, batch, room));
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
