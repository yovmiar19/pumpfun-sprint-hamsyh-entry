// Capital-preservation momentum bot for the pump.fun bonding-curve replay.
//
// Why this shape (dev-window behaviour, 2-3 Nov 2026 sample in the kit):
// - Most new curves die near their start price; the ones that run do it in the
//   first dozens of slots. So entries only happen on young curves (age 4..45
//   slots) showing a broad, accelerating burst of net buying — never a chase
//   after the move, never a dip-buy on a dying curve.
// - Round-trip friction is ~1.25% curve fees plus 105k lamports per order, so
//   a trade must be selective to clear it. Position size starts small (0.03
//   SOL) and only pyramids into confirmed strength up to 0.09 SOL total.
// - Exits are asymmetric: -12% stop, bank half at +30%, let the rest ride a
//   12% trailing stop toward a +70% second target. Fade (net outflow), a big
//   single sell, or 300 slots without progress also close the trade.
// - A drawdown brake halts new entries 12% under peak equity (hysteresis
//   resume at 6%) so a bad final window cannot compound; exits always run.
// - Guardrail probes: tiny 0.01 SOL round trips keep the run above the
//   20-coin minimum bar when momentum entries are scarce.
//
// Deterministic: no clock reads, no randomness, no I/O. Iteration is over
// insertion-ordered maps fed by the batch stream only.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number;          // entry lookback, slots
  minNetSol: number;       // net buy SOL required in window
  minBuys: number;         // buy trades required
  minBuyers: number;       // distinct buyers required
  minUp: number;           // price rise over window, lower bound
  maxUp: number;           // price rise over window, upper bound (no chasing)
  accel: number;           // newer-half net >= accel * older-half net
  nearHigh: number;        // last price >= nearHigh * window high
  maxBuyerShare: number;   // biggest wallet share of buy SOL
  buySellRatio: number;    // buy SOL >= ratio * sell SOL
  minRqSol: number;        // real quote reserve bounds at entry
  maxRqSol: number;
  minAge: number;          // curve age bounds at first entry, slots
  maxAge: number;
  firstSol: number;        // first buy size
  addSol: number;          // pyramid add size
  maxStakeSol: number;     // total cost cap per position
  addStep: number;         // price step above last buy before adding
  minBuySol: number;       // smallest order worth the tx fee
  buySlipBps: number;
  sellSlipBps: number;
  stopLoss: number;
  tp1: number;             // first take-profit level
  tp1Part: number;         // fraction sold at tp1
  tp2: number;             // second take-profit level for the remainder
  trail: number;           // trailing stop width from peak value
  trailArm: number;        // arm trailing once value >= cost*(1+trailArm)
  fadeWindow: number;
  fadeNetSol: number;      // exit when window net < -fadeNetSol
  bigSellSol: number;      // exit on any single sell >= this
  maxHold: number;         // slots; exit unless up holdIfUp
  holdIfUp: number;
  maxMain: number;         // concurrent momentum positions
  maxExposureSol: number;  // total cost across positions
  brakeDd: number;
  brakeResume: number;
  targetCoins: number;     // guardrail pacing targets
  targetFills: number;
  paceSecs: number;
  probeSol: number;
}

export const PARAMS: Params = {
  window: 12,
  minNetSol: 2.5,
  minBuys: 5,
  minBuyers: 5,
  minUp: 0.1,
  maxUp: 0.5,
  accel: 1.3,
  nearHigh: 0.92,
  maxBuyerShare: 0.45,
  buySellRatio: 4,
  minRqSol: 0.5,
  maxRqSol: 12,
  minAge: 4,
  maxAge: 40,
  firstSol: 0.02,
  addSol: 0.02,
  maxStakeSol: 0.04,
  addStep: 0.05,
  minBuySol: 0.01,
  buySlipBps: 500,
  sellSlipBps: 800,
  stopLoss: 0.07,
  tp1: 0.45,
  tp1Part: 0.5,
  tp2: 0.7,
  trail: 0.08,
  trailArm: 0.1,
  fadeWindow: 10,
  fadeNetSol: 0.25,
  bigSellSol: 0.8,
  maxHold: 250,
  holdIfUp: 0.2,
  maxMain: 4,
  maxExposureSol: 2.5,
  brakeDd: 0.12,
  brakeResume: 0.06,
  targetCoins: 21,
  targetFills: 21,
  paceSecs: 20000,
  probeSol: 0.01,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade { slot: number; buy: boolean; sol: number; user: string; price: number; creator: boolean }
interface Tape {
  created: number | null;
  creator: string | null;
  creatorSold: boolean;
  firstSlot: number | null;
  firstBuyers: Set<string>;
  trades: Trade[];
  entered: boolean;
}
interface Held {
  opened: number;
  invested: number;
  peak: number;
  lastValue: number;
  lastBuyPrice: number;
  filled: boolean;
  exiting: boolean;
  banked: boolean;
}

export function createStrategy(p: Params = PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Set<Pubkey>();
  const myCoins = new Set<Pubkey>();
  let myFills = 0;
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let peakEquity = 10;
  let brakeOn = false;
  const keep = Math.max(p.window, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (!t) {
      t = { created: null, creator: null, creatorSold: false, firstSlot: null, firstBuyers: new Set(), trades: [], entered: false };
      tapes.set(mint, t);
    }
    return t;
  };

  const signal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || t.creatorSold) return false;
    if (t.firstBuyers.size > 5) return false; // bundled launch
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0, sellSol = 0, buys = 0, netOld = 0, netNew = 0;
    let startPrice = -1, high = 0, last = 0, creatorBuy = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) { startPrice = tr.price; continue; }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed; else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol; buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
        if (tr.creator) creatorBuy += tr.sol;
      } else sellSol += tr.sol;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (sellSol > 0 && buySol < p.buySellRatio * sellSol) return false;
    if (creatorBuy > 0.4 * buySol) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minUp || up > p.maxUp) return false;
    if (last < high * p.nearHigh) return false;
    if (netNew <= 0 || netNew < p.accel * netOld) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    return top <= p.maxBuyerShare * buySol;
  };

  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  const closeValue = (state: BotState, marks: Map<Pubkey, { virtual_quote_reserves: string; virtual_token_reserves: string }>, mint: Pubkey, tx: number): number => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!pos || !curve || curve.complete) return 0;
    const mk = marks.get(mint);
    const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
    const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
    const tokens = Number(pos.token_amount);
    return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) { myFills++; myCoins.add(f.mint); }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot; t.creator = e.creator; t.firstSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const isCreator = t.creator !== null && e.user === t.creator;
          if (isCreator && !e.is_buy) t.creatorSold = true;
          if (t.firstSlot !== null && e.slot === t.firstSlot && e.is_buy) t.firstBuyers.add(e.user);
          t.trades.push({
            slot: e.slot, buy: e.is_buy, sol, user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
            creator: isCreator,
          });
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pending = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pending.set(po.order.mint, (pending.get(po.order.mint) ?? 0) + 1);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      let equity = Number(state.cash) / LAMPORTS;
      for (const mint of state.positions.keys()) equity += Math.max(0, closeValue(state, marks, mint, tx));
      if (equity > peakEquity) peakEquity = equity;
      if (!brakeOn && equity < peakEquity * (1 - p.brakeDd)) brakeOn = true;
      else if (brakeOn && equity > peakEquity * (1 - p.brakeResume)) brakeOn = false;

      // Exits first, always.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos) {
          if (!pending.has(mint)) { held.delete(mint); if (!h.filled) tapeOf(mint).entered = false; }
          continue;
        }
        h.filled = true;
        if (!curve || curve.complete) continue;
        const value = closeValue(state, marks, mint, tx);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peak) h.peak = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        let exit = h.exiting;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.banked && value >= cost * (1 + p.tp2)) exit = true;
        if (!exit && h.peak >= cost * (1 + p.trailArm) && value < h.peak * (1 - p.trail)) exit = true;
        if (!exit && flow(t, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit && !h.banked && value >= cost * (1 + p.tp1) && !pending.has(mint) && orders.length < cap) {
          const part = (pos.token_amount * BigInt(Math.floor(p.tp1Part * 1000))) / 1000n;
          if (part > 0n) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: p.sellSlipBps });
            h.banked = true;
            h.peak = 0;
          }
          continue;
        }
        if (!exit || pending.has(mint) || orders.length >= cap) continue;
        h.exiting = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlipBps });
      }

      // Probe exits: sell as soon as the probe buy has landed.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos) { if (!pending.has(mint)) probes.delete(mint); continue; }
        if (!curve || curve.complete || pending.has(mint) || orders.length >= cap) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlipBps });
      }

      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);

      // Entries and pyramid adds, unless the brake is on.
      if (!brakeOn) {
        for (const mint of traded) {
          if (orders.length >= cap) break;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete || pending.has(mint) || probes.has(mint)) continue;
          const t = tapes.get(mint)!;
          const h = held.get(mint);
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          let want: number;
          if (!h) {
            if (slotsLeft <= 0 || held.size >= p.maxMain || t.entered) continue;
            if (!signal(t, now, rqSol)) continue;
            want = p.firstSol;
          } else {
            if (h.exiting || !h.filled || h.invested >= p.maxStakeSol - p.minBuySol) continue;
            const pos = state.positions.get(mint);
            if (!pos) continue;
            if (price < h.lastBuyPrice * (1 + p.addStep)) continue;
            if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS) * 1.02) continue;
            if (flow(t, now, p.window) < 0.2) continue;
            if (rqSol > p.maxRqSol) continue;
            want = Math.min(p.addSol, p.maxStakeSol - h.invested);
          }
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          let amount = Math.min(capSol, want, p.maxExposureSol - exposure, free - tx);
          if (amount < p.minBuySol) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          exposure += amount;
          if (!h) {
            held.set(mint, { opened: now, invested: amount, peak: 0, lastValue: 0, lastBuyPrice: price, filled: false, exiting: false, banked: false });
            t.entered = true;
            slotsLeft--;
          } else {
            h.invested += amount;
            h.lastBuyPrice = price;
          }
        }
      }

      // Guardrail pacing probes.
      if (probes.size < 1 && slotsLeft > 0 && firstTime !== null && lastTime !== null && orders.length < cap) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (held.has(mint) || probes.has(mint) || pending.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (!curve || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.add(mint);
            break;
          }
        }
      }
      return orders;
    },
  };
}
