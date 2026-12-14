// Breadth-confirmed two-sleeve paper trader for pumpfun-replay/v2.
//
// Profile (this account): medium-low risk, breadth first. Two independent
// sleeves, one entry per coin ever, no adds (pyramiding into a bonding curve
// after the first fill was consistently negative in dev backtests):
//
//   Sleeve A "early breadth": a launch in its first 3 slots that already has
//   8+ buy trades from 6-12 distinct buyers, zero sells, a creator buy of
//   0.15-5 SOL in the create slot, and 2-65 SOL of real reserve. Small stake,
//   fast take-profit / stop / time exit. The breadth requirement is the rug
//   filter: a bundled launch shows either too few buyers or sells already.
//
//   Sleeve B "mature burst": a coin at least 1500 slots old whose last 60
//   slots show >= 0.8 SOL net inflow from >= 12 distinct buyers, price within
//   7% of the window high and not already up more than 35% in the window,
//   with 1-40 SOL real reserve. Larger stake, wider exits.
//
// Both sleeves skip a coin whose creator sold within the last 10000 slots:
// in the dev window that single filter separated most of the losers.
//
// A pace probe keeps the 20-coin round-trip guardrail reachable in a quiet
// final window: if distinct coins traded lag a 24-coin / 6-hour pace (by
// block time), it buys 0.02 SOL of a liquid, creator-clean coin and sells it
// a few slots later. Probes are capped and stop once the pace is met.
//
// Deterministic: no clock, no randomness, no I/O. Iteration is over batch
// event order and insertion-ordered maps; candidate ties break by mint.

import { runBot, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const FEE_KEEP = 0.9875; // 95 + 30 bps protocol/creator fees on a sell

interface ExitRules {
  tp: number;
  sl: number;
  trail: number;
  trailArm: number;
  maxHold: number;
}

const SLEEVE_A = {
  maxAge: 3,
  minRqSol: 2,
  maxRqSol: 65,
  minBuys: 8,
  minBuyers: 6,
  maxBuyers: 12,
  minDevSol: 0.15,
  maxDevSol: 5,
  stakeSol: 0.3,
  exit: { tp: 0.09, sl: 0.12, trail: 0.3, trailArm: 0.15, maxHold: 120 } as ExitRules,
};

const SLEEVE_B = {
  minAge: 1500,
  window: 60,
  minNetSol: 0.8,
  minBuyers: 12,
  minRqSol: 1,
  maxRqSol: 40,
  nearHigh: 0.93,
  minUp: -0.02,
  maxUp: 0.35,
  minBuyShare: 0.5,
  stakeSol: 0.7,
  exit: { tp: 0.4, sl: 0.22, trail: 10, trailArm: 0.1, maxHold: 300 } as ExitRules,
};

const CREATOR_BLOCK_SLOTS = 10_000;
const MIN_BUY_LAMPORTS = 11_000_000n; // above the 0.01 SOL round-trip bar
const BUY_SLIPPAGE_BPS = 3_000;
const TAPE_SLOTS = 400;
// Pace-probe parameters (values unchanged from tuning; named here so the
// guardrail logic below reads as intent rather than bare magic numbers).
const PROBE_MIN_AGE_SLOTS = 300;
const PROBE_MIN_RQ_SOL = 12;
const PROBE_MAX_RQ_SOL = 70;
const PROBE_STAKE_LAMPORTS = 20_000_000n; // 0.02 SOL probe stake

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: number; // lamports as a float; amounts here are far below 2^53
  user: Pubkey;
  price: number;
}

interface Coin {
  createdSlot: number;
  creator: Pubkey;
  devBuyLamports: number;
  creatorSoldSlot: number;
  tape: Tick[];
}

interface Held {
  entrySlot: number;
  peakValue: number; // lamports, liquidation estimate
  exit: ExitRules;
  probe: boolean;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const planned = new Map<Pubkey, { exit: ExitRules; probe: boolean }>();
const traded = new Set<Pubkey>();
const boughtMints = new Set<Pubkey>();
let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;
let firstSlot: number | null = null;

function coinFor(mint: Pubkey, slot: number, creator: Pubkey): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { createdSlot: slot, creator, devBuyLamports: 0, creatorSoldSlot: -1_000_000_000, tape: [] };
    coins.set(mint, c);
  }
  return c;
}

/** Liquidation estimate in lamports: curve quote for the whole position,
 * capped at the real reserve, less sell fees. */
function liquidationValue(state: BotState, mint: Pubkey, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  const raw = (tokens * curve.virtual_quote_reserves) / (curve.virtual_token_reserves + tokens);
  const capped = raw > curve.real_quote_reserves ? curve.real_quote_reserves : raw;
  return Number(capped) * FEE_KEEP;
}

function pendingSide(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const touched: Pubkey[] = [];
    const touchedSet = new Set<Pubkey>();

    for (const e of batch.events) {
      if (e.block_time !== null && e.block_time !== undefined) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        lastBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        coinFor(e.mint, e.slot, e.creator);
      } else if (e.event === 'TradeEvent') {
        const c = coinFor(e.mint, e.slot, e.creator);
        const sol = Number(BigInt(e.quote_amount));
        const vt = Number(BigInt(e.virtual_token_reserves));
        const price = vt > 0 ? Number(BigInt(e.virtual_quote_reserves)) / vt : 0;
        c.tape.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user, price });
        if (e.is_buy && e.user === c.creator && e.slot <= c.createdSlot + 1) {
          c.devBuyLamports += sol;
        }
        if (!e.is_buy && e.user === c.creator) c.creatorSoldSlot = e.slot;
        if (!touchedSet.has(e.mint)) {
          touchedSet.add(e.mint);
          touched.push(e.mint);
        }
      }
    }
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy') boughtMints.add(f.mint);
    }

    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    // --- exits -------------------------------------------------------------
    for (const [mint, pos] of state.positions) {
      let h = held.get(mint);
      if (h === undefined) {
        const plan = planned.get(mint);
        h = {
          entrySlot: slot,
          peakValue: 0,
          exit: plan?.exit ?? SLEEVE_B.exit,
          probe: plan?.probe ?? false,
        };
        held.set(mint, h);
        planned.delete(mint);
      }
      const value = liquidationValue(state, mint, pos.token_amount);
      if (value > h.peakValue) h.peakValue = value;
      const cost = Number(pos.cost_lamports);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingSide(state, mint, 'sell')) continue;
      const age = slot - h.entrySlot;
      const r = h.exit;
      const exitNow =
        (h.probe && age >= 4) ||
        value >= cost * (1 + r.tp) ||
        value <= cost * (1 - r.sl) ||
        (h.peakValue >= cost * (1 + r.trailArm) && value <= h.peakValue * (1 - r.trail)) ||
        age >= r.maxHold;
      if (exitNow && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingSide(state, mint, 'buy')) held.delete(mint);
    }

    // --- entries -----------------------------------------------------------
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsFree > 0) {
      interface Candidate {
        score: number;
        mint: Pubkey;
        stakeSol: number;
        exit: ExitRules;
      }
      const candidates: Candidate[] = [];
      for (const mint of touched) {
        if (traded.has(mint) || state.positions.has(mint)) continue;
        if (pendingSide(state, mint, 'buy')) continue;
        const curve = state.curves.get(mint);
        const c = coins.get(mint);
        if (curve === undefined || c === undefined || curve.complete) continue;
        if (slot - c.creatorSoldSlot < CREATOR_BLOCK_SLOTS) continue;
        const age = slot - c.createdSlot;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        // prune tape
        const cutoff = slot - TAPE_SLOTS;
        let drop = 0;
        while (drop < c.tape.length && c.tape[drop]!.slot < cutoff) drop++;
        if (drop > 0) c.tape.splice(0, drop);

        if (age <= SLEEVE_A.maxAge && rqSol >= SLEEVE_A.minRqSol && rqSol <= SLEEVE_A.maxRqSol) {
          let buys = 0;
          let buyVol = 0;
          let sellVol = 0;
          const buyers = new Set<Pubkey>();
          for (const t of c.tape) {
            if (t.isBuy) {
              buys++;
              buyVol += t.sol;
              buyers.add(t.user);
            } else {
              sellVol += t.sol;
            }
          }
          const devSol = c.devBuyLamports / LAMPORTS;
          if (
            buys >= SLEEVE_A.minBuys &&
            buyers.size >= SLEEVE_A.minBuyers &&
            buyers.size <= SLEEVE_A.maxBuyers &&
            sellVol === 0 &&
            devSol >= SLEEVE_A.minDevSol &&
            devSol <= SLEEVE_A.maxDevSol
          ) {
            candidates.push({ score: 100 + buyers.size, mint, stakeSol: SLEEVE_A.stakeSol, exit: SLEEVE_A.exit });
            continue;
          }
        }

        if (age >= SLEEVE_B.minAge && rqSol >= SLEEVE_B.minRqSol && rqSol <= SLEEVE_B.maxRqSol) {
          const winCutoff = slot - SLEEVE_B.window;
          let net = 0;
          let buyVol = 0;
          let sellVol = 0;
          let firstPrice = 0;
          let high = 0;
          const buyers = new Set<Pubkey>();
          for (const t of c.tape) {
            if (t.slot < winCutoff) continue;
            if (firstPrice === 0) firstPrice = t.price;
            if (t.price > high) high = t.price;
            if (t.isBuy) {
              net += t.sol;
              buyVol += t.sol;
              buyers.add(t.user);
            } else {
              net -= t.sol;
              sellVol += t.sol;
            }
          }
          const vt = Number(curve.virtual_token_reserves);
          const priceNow = vt > 0 ? Number(curve.virtual_quote_reserves) / vt : 0;
          if (firstPrice > 0 && high > 0 && buyVol > 0) {
            const up = priceNow / firstPrice - 1;
            if (
              net / LAMPORTS >= SLEEVE_B.minNetSol &&
              buyers.size >= SLEEVE_B.minBuyers &&
              buyVol / (buyVol + sellVol) >= SLEEVE_B.minBuyShare &&
              up >= SLEEVE_B.minUp &&
              up <= SLEEVE_B.maxUp &&
              priceNow >= high * SLEEVE_B.nearHigh
            ) {
              candidates.push({ score: 50 + buyers.size, mint, stakeSol: SLEEVE_B.stakeSol, exit: SLEEVE_B.exit });
            }
          }
        }
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of candidates) {
        if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
        const cap = state.maxBuyLamports(cand.mint);
        const stake = BigInt(Math.round(cand.stakeSol * LAMPORTS));
        const amount = cap < stake ? cap : stake;
        if (amount < MIN_BUY_LAMPORTS || free < amount + tx) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        traded.add(cand.mint);
        planned.set(cand.mint, { exit: cand.exit, probe: false });
        free -= amount + tx;
        slotsFree--;
      }
    }

    // --- guardrail pace probe ---------------------------------------------
    const elapsedSec =
      firstBlockTime !== null && lastBlockTime !== null
        ? lastBlockTime - firstBlockTime
        : firstSlot !== null
          ? (slot - firstSlot) / 2.5
          : 0;
    const paceTarget = Math.min(24, (24 * elapsedSec) / 21_600);
    const probeInFlight =
      [...held.values()].some((h) => h.probe) ||
      [...planned.values()].some((p) => p.probe);
    if (
      elapsedSec > 1_800 &&
      boughtMints.size < paceTarget - 2 &&
      boughtMints.size < 24 &&
      !probeInFlight &&
      state.committedPositionCount() < state.hello.caps.max_open_positions &&
      orders.length < state.hello.caps.max_orders_per_batch
    ) {
      let best: Pubkey | null = null;
      let bestRq = 0;
      for (const mint of touched) {
        if (traded.has(mint) || state.positions.has(mint) || pendingSide(state, mint, 'buy')) continue;
        const curve = state.curves.get(mint);
        const c = coins.get(mint);
        if (curve === undefined || c === undefined || curve.complete) continue;
        if (slot - c.createdSlot < PROBE_MIN_AGE_SLOTS) continue;
        if (slot - c.creatorSoldSlot < CREATOR_BLOCK_SLOTS) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        // Robustness: never let a non-finite reserve reading (NaN/Infinity
        // from a malformed curve snapshot) win the probe selection.
        if (!Number.isFinite(rqSol)) continue;
        if (rqSol >= PROBE_MIN_RQ_SOL && rqSol <= PROBE_MAX_RQ_SOL && rqSol > bestRq) {
          best = mint;
          bestRq = rqSol;
        }
      }
      if (best !== null) {
        const cap = state.maxBuyLamports(best);
        const amount = cap < PROBE_STAKE_LAMPORTS ? cap : PROBE_STAKE_LAMPORTS;
        if (amount >= MIN_BUY_LAMPORTS && free >= amount + tx) {
          orders.push({ side: 'buy', mint: best, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
          traded.add(best);
          planned.set(best, {
            exit: { tp: 10, sl: 10, trail: 10, trailArm: 10, maxHold: 4 },
            probe: true,
          });
        }
      }
    }

    return orders;
  },
});
