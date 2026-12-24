// Solana 1H paper bot: volatility-filtered trend rotation.
//
// Buy-and-hold owns every asset equally through every tape. This bot
// instead ranks the seven assets every 12 hours by a volatility-
// normalised multi-horizon trend (3/6/12/24h log returns divided by
// realised hourly volatility, so a calm steady climber outranks a wild
// spike), keeps only the top four with a positive score, and scales
// total exposure by market breadth: when most trends point down the
// book is mostly cash, which is where the edge over buy-and-hold in a
// falling 72h final comes from. A volatility gate drops any asset
// whose hourly volatility is more than 2.2x the universe median -
// those names gap through stops and their pool impact eats the fee
// budget. Bar 0 has no history (the final has no warm-up), so it opens
// a 40% equal basket and lets the first rotation at bar 12 prune it.
// Turnover brakes: a 6% rebalance band, buys skipped above 150bp
// estimated pool impact, and a -7% stop on holdings whose trend score
// has turned negative. Deterministic, past closes only, paper money.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12;
const BAND = 0.06;
const SLIPPAGE_BPS = 300;
const TOP_N = 4;

const history = new Map<string, number[]>();
let target = new Map<string, number>();
let lastRebalance = -10;

function logRet(values: number[], hours: number): number {
  if (values.length <= hours) return 0;
  return Math.log(values[values.length - 1] / values[values.length - 1 - hours]);
}

function realisedVol(values: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, values.length - 24); i < values.length; i++) {
    rets.push(Math.log(values[i] / values[i - 1]));
  }
  if (rets.length < 6) return 0.004;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  return Math.max(0.0008, Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length));
}

function trendScore(values: number[]): number {
  const vol = realisedVol(values);
  const horizons: Array<[number, number]> = [[3, 1], [6, 1.5], [12, 2], [24, 2]];
  let score = 0;
  for (const [hours, weight] of horizons) {
    score += (weight * logRet(values, hours)) / (vol * Math.sqrt(hours));
  }
  return score;
}

function plan(state: BarsState): Map<string, number> {
  const symbols = state.hello.symbols
    .map((s) => s.symbol)
    .filter((s) => (history.get(s)?.length ?? 0) >= 13);
  const vols = new Map(symbols.map((s) => [s, realisedVol(history.get(s)!)]));
  const sortedVols = [...vols.values()].sort((a, b) => a - b);
  const medianVol = sortedVols[Math.floor(sortedVols.length / 2)] ?? 0.004;
  const scored = symbols
    .map((s) => ({ symbol: s, score: trendScore(history.get(s)!), vol: vols.get(s)! }))
    .sort((a, b) => b.score - a.score);
  const breadth = scored.filter((x) => x.score > 0).length / Math.max(1, scored.length);
  // Breadth-scaled exposure: all trends down -> 15% invested, all up -> 95%.
  const exposure = 0.1 + 0.7 * breadth;
  const cap = state.hello.caps.max_weight_bps / 10000 - 0.01;
  const picked = scored
    .filter((x) => x.score > 0 && x.vol <= 2.2 * medianVol)
    .slice(0, TOP_N);
  const weights = new Map<string, number>();
  if (picked.length === 0) {
    // Nothing trending up calmly: park a small slice in the calmest name
    // so the book still participates if the tape turns.
    const calmest = [...scored].sort((a, b) => a.vol - b.vol)[0];
    if (calmest) weights.set(calmest.symbol, Math.min(cap, 0.15));
    return weights;
  }
  const totalScore = picked.reduce((a, x) => a + x.score, 0);
  for (const pick of picked) {
    weights.set(pick.symbol, Math.min(cap, (exposure * pick.score) / totalScore));
  }
  return weights;
}

function execute(state: BarsState): OrderInput[] {
  const equity = Number(state.equity);
  const orders: OrderInput[] = [];
  const buys: Array<{ symbol: string; amount: bigint }> = [];
  for (const { symbol } of state.hello.symbols) {
    const pos = state.positions.get(symbol);
    const held = pos ? Number(state.value(symbol, pos.qty)) : 0;
    const diff = (target.get(symbol) ?? 0) * equity - held;
    if (Math.abs(diff) < BAND * equity) continue;
    if (diff < 0 && pos && pos.qty > 0n) {
      const qty = -diff >= held * 0.98
        ? pos.qty
        : (pos.qty * BigInt(Math.floor(-diff))) / BigInt(Math.max(1, Math.floor(held)));
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
    } else if (diff > 0) {
      buys.push({ symbol, amount: BigInt(Math.floor(diff)) });
    }
  }
  let cashLeft = state.cash;
  for (const buy of buys) {
    const amount = buy.amount < cashLeft ? buy.amount : cashLeft;
    if (amount < BigInt(state.hello.fees.min_notional_quote_units)) continue;
    const impact = state.impactBps(buy.symbol, amount);
    if (impact !== null && impact > 150n) continue;
    orders.push({ side: 'buy', symbol: buy.symbol, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_BPS });
    cashLeft -= amount;
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
      const list = history.get(bar.symbol) ?? [];
      list.push(Number(BigInt(bar.c)) / 10 ** scale);
      history.set(bar.symbol, list);
    }
    if (state.warmingUp) return [];
    const seq = state.seq - state.warmupBars;
    if (seq === 0) {
      const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      target = new Map(symbols.map((s) => [s, 0.4 / symbols.length]));
      lastRebalance = seq;
      return execute(state);
    }
    if (seq >= REBALANCE_EVERY && seq % REBALANCE_EVERY === 0) {
      target = plan(state);
      lastRebalance = seq;
      return execute(state);
    }
    const stops: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      const values = history.get(symbol) ?? [];
      if (pos.cost > 0n && Number(state.value(symbol, pos.qty)) < 0.93 * Number(pos.cost)
        && values.length >= 13 && trendScore(values) < 0) {
        stops.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        target.delete(symbol);
      }
    }
    if (stops.length > 0) return stops;
    if (seq === lastRebalance + 1) return execute(state);
    return [];
  },
});
