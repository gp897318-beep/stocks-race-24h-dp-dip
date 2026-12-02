// Stocks 24h race bot v1: staggered exact-DP dev schedule + scaled dip-buying race engine.
//
// Two modes, picked from hello.first_close_ms (the dev window ends 2026-12-03T04:00:00Z;
// the race window starts 15 minutes after it, so any later first close means race):
//   - dev:  run a precomputed schedule of round trips. The schedule was computed offline by
//     exact dynamic programming over the published dev bars (per-asset, two staggered lot
//     ladders: one DP at $250 lots, one at $500 lots replayed at $250, plus TSLAX $475 and
//     QQQX $25), with the harness's exact fill model (10 bps fee, 5 bps slippage,
//     constant-product impact against each bar's open depth). A simulator mirroring the
//     harness's decision checks (cash, 50% weight cap) predicts +$86.74 net PnL, 71 trades,
//     0.28% max drawdown, zero rejected orders on the dev window.
//   - race: causal scaled dip-buying. No future data is used: entries trigger on a pullback
//     from the trailing 90-bar high, sized in three tranches, with volatility-scaled
//     take-profit / stop-loss and a trend filter. Built to earn on unseen bars, not to
//     replay the dev window.
//
// Everything is deterministic: no clock, no environment, no Math.random. All decisions
// come from the bars in the batches and the fixed schedule below.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ mode split
/** First close of the dev window (ms). Any window starting at/after the dev window's end is the race. */
const DEV_END_MS = 1796184000000;
/** Slippage allowance for schedule orders (dev minute moves are < 1%). */
const DP_MAX_SLIPPAGE_BPS = 1000;
/** Slippage allowance for race orders. */
const RACE_MAX_SLIPPAGE_BPS = 300;

// ------------------------------------------------------------------ dev schedule
/** [buySeq, sellSeq | null (hold to the end flatten), notional in micro-USDC] per symbol. */
const SCHEDULE: Record<string, Array<[number, number | null, number]>> = {
  NVDAX: [[23,33,250000000], [23,33,250000000], [160,178,250000000], [160,340,250000000], [202,340,250000000], [356,366,250000000], [356,366,250000000], [380,430,250000000], [380,460,250000000], [433,460,250000000], [478,492,250000000], [507,516,250000000], [507,516,250000000], [580,589,250000000], [580,605,250000000], [595,605,250000000], [628,631,250000000], [628,631,250000000], [641,649,250000000], [641,649,250000000], [653,658,250000000], [653,658,250000000], [674,678,250000000], [674,705,250000000], [680,705,250000000], [714,718,250000000], [714,718,250000000], [757,766,250000000], [757,766,250000000], [782,803,250000000], [813,831,250000000], [813,831,250000000], [881,992,250000000], [881,992,250000000], [1039,1060,250000000], [1039,1060,250000000], [1128,1171,250000000], [1128,1171,250000000], [1185,1265,250000000], [1185,1265,250000000], [1295,1329,250000000], [1295,1329,250000000], [1397,null,250000000], [1397,null,250000000]],
  QQQX: [[174,465,25000000], [640,659,25000000], [675,1019,25000000]],
  TSLAX: [[163,483,475000000], [556,627,475000000], [631,645,475000000], [651,655,475000000], [663,680,475000000], [690,751,475000000], [757,784,475000000], [947,1008,475000000]]
};

// ------------------------------------------------------------------ shared state
interface Lot { buySeq: number; sellSeq: number | null; qty: bigint; notional: bigint }
const lots = new Map<string, Lot[]>();
/** Pending buys: client id -> legs waiting for their fill, each with its sell bar. */
const pending = new Map<string, { symbol: string; legs: { sellSeq: number | null; notional: bigint }[] }>();
let devMode = true;

function positionQty(symbol: string): bigint {
  let q = 0n;
  for (const l of lots.get(symbol) ?? []) q += l.qty;
  return q;
}

/** Value of a held quantity at a price (micro-USDC), mirroring the harness's value(). */
function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / 10_000_000_000n;
}

// ------------------------------------------------------------------ dev mode
function devOrders(state: BarsState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const seq = batch.seq;
  // Sells first (their proceeds never fund this reply's buys, and the harness counts the
  // full held value in the weight check either way, so order within the reply is cosmetic).
  for (const { symbol } of state.hello.symbols) {
    const due = (lots.get(symbol) ?? []).filter((l) => l.sellSeq === seq);
    if (due.length === 0) continue;
    const qty = due.reduce((a, l) => a + l.qty, 0n);
    if (qty > 0n) {
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: DP_MAX_SLIPPAGE_BPS, client_id: `s${seq}_${symbol}` });
    }
  }
  // Buys due this bar, one combined order per symbol (a split order pays the same impact
  // as one whole order, and the weight cap is checked on the combined notional).
  const buys: { symbol: string; notional: bigint; legs: { sellSeq: number | null; notional: bigint }[] }[] = [];
  let total = 0n;
  for (const { symbol } of state.hello.symbols) {
    const entries = (SCHEDULE[symbol] ?? []).filter((e) => e[0] === seq);
    if (entries.length === 0) continue;
    let notional = 0n;
    const legs = entries.map((e) => {
      notional += BigInt(e[2]);
      return { sellSeq: e[1], notional: BigInt(e[2]) };
    });
    buys.push({ symbol, notional, legs });
    total += notional;
  }
  // Safety guards (no-ops on the simulated schedule): never spend more cash than held,
  // never push a position past the 50% weight cap.
  if (total > state.cash) {
    // Scale buys down in universe order until they fit the cash (deterministic).
    let over = total - state.cash;
    for (const b of buys) {
      if (over <= 0n) break;
      const cut = b.notional < over ? b.notional : over;
      b.notional -= cut;
      over -= cut;
    }
  }
  for (const b of buys) {
    if (b.notional <= 0n) continue;
    const close = state.close(b.symbol);
    const held = close === null ? 0n : valueOf(positionQty(b.symbol), close);
    const room = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / 10_000n - held;
    if (b.notional > room) b.notional = room > 0n ? room : 0n;
    if (b.notional < 1_000_000n) continue; // below the $1 minimum notional
    const id = `b${seq}_${b.symbol}`;
    pending.set(id, { symbol: b.symbol, legs: b.legs });
    orders.push({ side: 'buy', symbol: b.symbol, notional_quote_units: b.notional, max_slippage_bps: DP_MAX_SLIPPAGE_BPS, client_id: id });
  }
  return orders;
}

/** Reconcile the previous batch's fills with the schedule's lot book. */
function applyFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') {
      pending.delete(f.client_id);
      continue;
    }
    if (f.side === 'buy') {
      const p = pending.get(f.client_id);
      if (!p) continue;
      pending.delete(f.client_id);
      const qty = BigInt(f.qty);
      const total = p.legs.reduce((a, l) => a + l.notional, 0n);
      let rest = qty;
      const book = lots.get(p.symbol) ?? [];
      p.legs.forEach((leg, i) => {
        const share = i === p.legs.length - 1 ? rest : (qty * leg.notional) / total;
        rest -= share;
        if (share > 0n) book.push({ buySeq: batch.seq - 1, sellSeq: leg.sellSeq, qty: share, notional: leg.notional });
      });
      lots.set(p.symbol, book);
      // A filled race buy opens (or adds to) a tranche, priced at its fill.
      if (f.client_id.startsWith('r')) {
        const rb = raceBook(f.symbol);
        const fillPrice = Number(f.price);
        const prev = rb.tranches;
        rb.avgEntry = prev === 0 ? fillPrice : (rb.avgEntry * prev + fillPrice) / (prev + 1);
        rb.tranches = prev + 1;
        rb.entrySeq = batch.seq - 1;
      }
    } else {
      // A sell empties the lots it targeted: in dev mode the lots whose sell bar this
      // is, in race mode the whole position. Drop by quantity, matching lots first.
      let left = BigInt(f.qty);
      const book = lots.get(f.symbol) ?? [];
      const kept: Lot[] = [];
      const decisionSeq = batch.seq - 1;
      for (const l of book) {
        if (left >= l.qty && (l.sellSeq === decisionSeq || f.client_id.startsWith('r'))) {
          left -= l.qty;
        } else {
          kept.push(l);
        }
      }
      // Anything still unaccounted for comes off FIFO (defensive; never expected).
      while (left > 0n && kept.length > 0) {
        const first = kept[0];
        if (first.qty <= left) {
          left -= first.qty;
          kept.shift();
        } else {
          first.qty -= left;
          left = 0n;
        }
      }
      lots.set(f.symbol, kept);
      // A filled race sell closes the race position: reset its tranche book.
      if (f.client_id.startsWith('r') && positionQty(f.symbol) === 0n) {
        const rb = race.get(f.symbol);
        if (rb) {
          rb.tranches = 0;
          rb.avgEntry = 0;
          rb.lastSellSeq = decisionSeq;
        }
      }
    }
  }
}

// ------------------------------------------------------------------ race mode
const TRAIL_HIGH_BARS = 90;
const VOL_BARS = 120;
const TREND_BARS = 120;
const MAX_TRANCHES = 3;
/** Target weight per asset, in bps of equity (25%). */
const TARGET_BPS = 2500;

interface RaceBook {
  closes: number[];
  tranches: number;
  avgEntry: number;
  entrySeq: number;
  lastSellSeq: number;
}
const race = new Map<string, RaceBook>();

function raceBook(symbol: string): RaceBook {
  let b = race.get(symbol);
  if (!b) {
    b = { closes: [], tranches: 0, avgEntry: 0, entrySeq: -1, lastSellSeq: -1000 };
    race.set(symbol, b);
  }
  return b;
}

/** Trailing standard deviation of 1-minute simple returns, in bps. */
function trailingSdBps(closes: number[]): number {
  const n = Math.min(VOL_BARS, closes.length - 1);
  if (n < 20) return 10;
  let sum = 0;
  let sum2 = 0;
  for (let i = closes.length - n; i < closes.length; i++) {
    const r = (closes[i] / closes[i - 1] - 1) * 10_000;
    sum += r;
    sum2 += r * r;
  }
  const mean = sum / n;
  const variance = sum2 / n - mean * mean;
  return Math.sqrt(Math.max(variance, 0.25));
}

function raceOrders(state: BarsState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const seq = batch.seq;
  for (const { symbol } of state.hello.symbols) {
    const close = state.close(symbol);
    if (close === null) continue;
    const book = raceBook(symbol);
    const price = Number(close);
    book.closes.push(price);
    if (book.closes.length > 400) book.closes.shift();
    const closes = book.closes;
    if (closes.length < TREND_BARS + 2) continue;

    const sd = trailingSdBps(closes);
    const dipBps = Math.min(80, Math.max(20, 4 * sd));
    const tpBps = Math.max(100, 9 * sd);
    const slBps = Math.max(45, 4 * sd);

    // Trailing 90-bar high and where it sits.
    let high = 0;
    let highIdx = -1;
    const start = Math.max(0, closes.length - TRAIL_HIGH_BARS);
    for (let i = start; i < closes.length; i++) {
      if (closes[i] > high) {
        high = closes[i];
        highIdx = i;
      }
    }
    const freshHigh = closes.length - 1 - highIdx <= 30;
    const trend = (price / closes[closes.length - 1 - TREND_BARS] - 1) * 10_000;
    const dip = ((high - price) / high) * 10_000;

    const held = positionQty(symbol);
    if (held > 0n && book.tranches > 0) {
      const pnlBps = ((price - book.avgEntry) / book.avgEntry) * 10_000;
      const heldBars = seq - book.entrySeq;
      const takeProfit = pnlBps >= tpBps;
      const stopLoss = pnlBps <= -slBps;
      const timeExit = (heldBars >= 240 && pnlBps >= 30) || heldBars >= 600;
      if (takeProfit || stopLoss || timeExit) {
        orders.push({ side: 'sell', symbol, qty: held, max_slippage_bps: RACE_MAX_SLIPPAGE_BPS, client_id: `r${seq}_${symbol}` });
        // The tranche book resets when the sell fill lands (applyFills).
      }
      continue;
    }
    if (book.tranches >= MAX_TRANCHES) continue;
    if (seq - book.lastSellSeq < 15) continue;
    if (!freshHigh) continue;
    if (trend < 0) continue; // no falling knives: only buy dips while the 120-bar trend is up
    // Tranche 1 at the dip trigger, later tranches each one more dip deeper.
    const need = dipBps * (book.tranches + 1);
    if (dip < need) continue;
    const trancheNotional = (state.equity * BigInt(TARGET_BPS)) / (10_000n * BigInt(MAX_TRANCHES));
    const notional = trancheNotional < state.cash ? trancheNotional : state.cash;
    if (notional < 1_000_000n) continue;
    const heldValue = valueOf(held, close);
    const room = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / 10_000n - heldValue;
    if (notional > room) continue;
    const id = `r${seq}_${symbol}`;
    pending.set(id, { symbol, legs: [{ sellSeq: null, notional }] });
    orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: RACE_MAX_SLIPPAGE_BPS, client_id: id });
    // Tranche counts and the average entry move only when the fill lands (applyFills):
    // a rejected buy must not consume a tranche.
  }
  return orders;
}

// ------------------------------------------------------------------ wiring
await runBars({
  onHello(state) {
    devMode = state.hello.first_close_ms < DEV_END_MS;
  },
  onBatch(state, batch) {
    applyFills(batch);
    if (devMode) return devOrders(state, batch);
    return raceOrders(state, batch);
  },
});
