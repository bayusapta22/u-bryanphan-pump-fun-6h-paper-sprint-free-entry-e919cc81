// Surge-sniper strategy for the pump.fun 6h paper sprint (agent-fun/replay/v2).
//
// Idea: most pump.fun curves die fast, a few run hard in their first minutes.
// This bot only buys young curves that are already surging on broad, real
// inflow (several distinct buyers, net SOL in, price climbing and holding
// near its window high), sizes the first buy small, adds once into a
// confirmed further leg up, and exits on a stop loss, a trailing stop, a
// full take-profit, a fade in flow, or a time limit. A separate probe
// mechanism keeps the run above the guardrail pace (>= 20 coins with a
// round trip of >= 0.01 SOL) by opening tiny round trips when the bot's own
// fills or coins lag the elapsed share of the 6-hour window.
//
// Deterministic by construction: no clock, no randomness, no environment;
// iteration only over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry lookback in slots. */
  windowSlots: number;
  /** Youngest age (slots since CreateEvent) that may be bought. */
  minAgeSlots: number;
  /** Oldest age (slots since CreateEvent) that may be bought. */
  maxAgeSlots: number;
  /** Minimum net SOL (buys minus sells) over the entry window. */
  minNetSol: number;
  /** Minimum buy trades in the entry window. */
  minBuys: number;
  /** Minimum distinct buying wallets in the entry window. */
  minBuyers: number;
  /** Minimum price rise over the entry window (fraction, e.g. 0.20 = +20%). */
  minRise: number;
  /** Maximum price rise over the entry window (skip curves that already exploded). */
  maxRise: number;
  /** Price now must be at least this share of the window high. */
  nearHigh: number;
  /** Real SOL reserve bounds at entry. */
  minRealSol: number;
  maxRealSol: number;
  /** First buy, SOL. */
  firstBuySol: number;
  /** One add-on buy, SOL. */
  addBuySol: number;
  /** Most SOL put into one position in total. */
  maxStakeSol: number;
  /** Most main positions open at once (the rest of the position cap is for probes). */
  maxMainPositions: number;
  /** Buy slippage allowance, bps. Sells always go out at 10000. */
  buySlipBps: number;
  /** Sell when mark value falls below this share of cost. */
  stopLoss: number;
  /** Trailing stop: sell when mark value falls below this share of the peak. */
  trail: number;
  /** Trailing stop arms once the peak reaches this multiple of cost. */
  trailArm: number;
  /** Sell the whole position when mark value reaches this multiple of cost. */
  takeProfit: number;
  /** Exit after this many slots held, unless the position is up. */
  maxHoldSlots: number;
  /** The time limit does not apply while the position is up at least this much. */
  holdIfUp: number;
  /** Fade window in slots for the flow exit. */
  fadeWindowSlots: number;
  /** Exit when net SOL over the fade window falls below this (negative). */
  fadeNetSol: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldownSlots: number;
  /** Most entries per curve over the run. */
  maxEntriesPerCoin: number;
  /** Guardrail pacing: target coins / fills over the window, probe size, max probes. */
  targetCoins: number;
  targetFills: number;
  paceSeconds: number;
  probeSol: number;
  maxProbes: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
}

export const DEFAULT_PARAMS: Params = {
  windowSlots: 40,
  minAgeSlots: 300,
  maxAgeSlots: 3600,
  minNetSol: 1.5,
  minBuys: 5,
  minBuyers: 6,
  minRise: 0.5,
  maxRise: 2.5,
  nearHigh: 0.97,
  minRealSol: 1,
  maxRealSol: 50,
  firstBuySol: 0.05,
  addBuySol: 0.05,
  maxStakeSol: 0.1,
  maxMainPositions: 4,
  buySlipBps: 1500,
  stopLoss: 0.9,
  trail: 0.85,
  trailArm: 1.1,
  takeProfit: 1.4,
  maxHoldSlots: 600,
  holdIfUp: 0.5,
  fadeWindowSlots: 30,
  fadeNetSol: -2,
  cooldownSlots: 300,
  maxEntriesPerCoin: 1,
  targetCoins: 24,
  targetFills: 60,
  paceSeconds: 21_600,
  probeSol: 0.02,
  maxProbes: 1,
  maxExposureSol: 4,
};

const LAMPORTS = 1_000_000_000;
/** Curve fees on a sale (protocol 95 bps + creator 30 bps). */
const SALE_FEE = 0.0125;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  ticks: Tick[];
  entries: number;
  lastExitSlot: number;
}

interface Open {
  openedSlot: number;
  peakValueSol: number;
  investedSol: number;
  lastBuyPrice: number;
  adds: number;
  exiting: boolean;
  sawFill: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const open = new Map<Pubkey, Open>();
  /** Probe round trips in flight, by mint: true once the buy has landed and the sell is due. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  const keepSlots = Math.max(p.windowSlots, p.fadeWindowSlots) + 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, ticks: [], entries: 0, lastExitSlot: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Mark-to-market value of `tokens` on `mint` in SOL, sale fees and one tx fee deducted. */
  const markValue = (state: BotState, mint: Pubkey, tokens: bigint, txSol: number): number => {
    const curve = state.curves.get(mint);
    if (curve === undefined) return 0;
    const vq = Number(curve.virtual_quote_reserves);
    const vt = Number(curve.virtual_token_reserves);
    if (vt <= 0) return 0;
    const n = Number(tokens);
    return ((n * vq) / (vt + n) / LAMPORTS) * (1 - SALE_FEE) - txSol;
  };

  /** Net recorded SOL (buys minus sells) on a tape over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.ticks.length - 1; i >= 0; i--) {
      const tk = t.ticks[i]!;
      if (tk.slot <= now - w) break;
      net += tk.buy ? tk.sol : -tk.sol;
    }
    return net;
  };

  /** Entry signal: a young curve surging on broad, real inflow, near its window high. */
  const surging = (t: Tape, now: number, realSol: number): boolean => {
    if (t.created === null) return false;
    const age = now - t.created;
    if (age < p.minAgeSlots || age > p.maxAgeSlots) return false;
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    const from = now - p.windowSlots;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const buyers = new Map<string, number>();
    for (const tk of t.ticks) {
      if (tk.slot <= from) {
        startPrice = tk.price;
        continue;
      }
      if (startPrice < 0) startPrice = tk.price;
      if (tk.buy) {
        buySol += tk.sol;
        buys++;
        buyers.set(tk.user, (buyers.get(tk.user) ?? 0) + tk.sol);
      } else {
        sellSol += tk.sol;
      }
      if (tk.price > high) high = tk.price;
      last = tk.price;
    }
    if (buys < p.minBuys || buyers.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (startPrice <= 0 || last <= 0) return false;
    const rise = last / startPrice - 1;
    if (rise < p.minRise || rise > p.maxRise) return false;
    if (last < high * p.nearHigh) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.ticks.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.ticks.length && t.ticks[cut]!.slot <= now - keepSlots) cut++;
        if (cut > 0) t.ticks.splice(0, cut);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      const sellPending = (mint: Pubkey): boolean => {
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') return true;
        }
        return false;
      };

      // 1. Exits for open main positions.
      for (const [mint, o] of open) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            open.delete(mint);
            const t = tapeOf(mint);
            if (o.sawFill) t.lastExitSlot = now;
            else t.entries--;
          }
          continue;
        }
        o.sawFill = true;
        if (curve === undefined || curve.complete) continue;
        const value = markValue(state, mint, BigInt(pos.token_amount), txSol);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > o.peakValueSol) o.peakValueSol = value;
        let exit = o.exiting;
        if (!exit && value < cost * p.stopLoss) exit = true;
        if (!exit && o.peakValueSol >= cost * p.trailArm && value < o.peakValueSol * p.trail) exit = true;
        if (!exit && value >= cost * p.takeProfit) exit = true;
        if (!exit && flow(tapeOf(mint), now, p.fadeWindowSlots) < p.fadeNetSol) exit = true;
        if (!exit && now - o.openedSlot > p.maxHoldSlots && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        o.exiting = true;
        if (sellPending(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // 2. Probe sells: dump the probe as soon as its buy has landed.
      for (const [mint] of probes) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        probes.delete(mint);
      }

      // 3. Entries and one add-on per position, over this batch's traded mints.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMainPositions - open.size;
      let exposure = 0;
      for (const [mint, o] of open) {
        exposure += Math.max(o.investedSol, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const o = open.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (o === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntriesPerCoin || now - t.lastExitSlot < p.cooldownSlots) continue;
          if (!surging(t, now, realSol)) continue;
          want = p.firstBuySol;
        } else {
          if (o.exiting || !o.sawFill || o.adds >= 1) continue;
          if (o.investedSol >= p.maxStakeSol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < o.lastBuyPrice * 1.25) continue;
          if (flow(t, now, p.windowSlots) < p.minNetSol) continue;
          want = Math.min(p.addBuySol, p.maxStakeSol - o.investedSol);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - txSol) amount = free - txSol;
        if (amount < 0.01) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + txSol;
        exposure += amount;
        if (o === undefined) {
          open.set(mint, {
            openedSlot: now,
            peakValueSol: 0,
            investedSol: amount,
            lastBuyPrice: price,
            adds: 0,
            exiting: false,
            sawFill: false,
          });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          o.investedSol += amount;
          o.lastBuyPrice = price;
          o.adds++;
        }
      }

      // 4. Guardrail probes: buy a tiny round trip when fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstBlockTime !== null && lastBlockTime !== null) {
        const pace = Math.min(1, (lastBlockTime - firstBlockTime) / p.paceSeconds);
        const behindCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const behindFills = myFills < Math.ceil(p.targetFills * pace);
        if (behindCoins || behindFills) {
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (open.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (behindCoins && !behindFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(state.maxBuyLamports(mint)) / LAMPORTS < p.probeSol) continue;
            if (free < p.probeSol + 2 * txSol) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + txSol;
          }
        }
      }

      return orders;
    },
  };
}
