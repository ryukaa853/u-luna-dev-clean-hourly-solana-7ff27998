// Clean hourly Solana paper bot: probe, confirm, then commit.
//
// Idea, in one line: in a 72-hour forward window the expensive mistake is
// being fully invested in the wrong direction, and the second most expensive
// is churning. So this bot starts with a small probe in every symbol, only
// adds real size to symbols whose own trend confirms (fast EMA above slow
// EMA and positive 12-bar momentum), sizes the total book by a median
// cross-sectional momentum regime, and exits a symbol back to probe size
// after its gate has been off for two consecutive 4-bar checks.
//
// Design choices that matter:
//  - Probe first (0.8% of equity per symbol at bar 0): the bot always has a
//    position to scale, never has to chase a first entry, and the probe
//    alone already produces 7 of the 8 trades the guardrail asks for.
//  - Adds only into confirmed uptrends, every 12 bars from bar 12, moving
//    70% of the way to target each time. Partial adjustment is the
//    anti-whipsaw: one noisy print cannot flip the book, but a real trend
//    still gets funded within two rebalances.
//  - Total exposure is a logistic function of the median vol-normalised
//    momentum score across the universe (8% floor, 94% cap), so a broad
//    risk-off tape keeps the bot mostly in cash while a broad risk-on tape
//    lets it commit. Composition inside the book tilts toward stronger
//    scores and lower realised volatility, capped at 24.5% per symbol.
//  - Exits are checked every 4 bars with hysteresis (two consecutive
//    gate-off checks), because hourly crypto trends stutter; selling on
//    the first soft print and rebuying 12 bars later just pays fees.
//  - No net new buying after bar 62: with a 72-bar final window, a position
//    opened in the last hours has no time to earn back its 15 bps round
//    trip. Trims and exits still run.
//  - A trade-count floor: if fewer than 11 orders have been sent by bar 62
//    (a flat tape where nothing ever confirmed), the bot rotates half of
//    its two weakest probes into its two strongest symbols, so the
//    minimum-trades guardrail is met without changing the book's shape.
//  - Buys that cannot be funded because the same reply's sells have not
//    settled yet are retried once on the next bar.
//
// Everything is deterministic: no clock, no randomness, no environment.
// Prices are tracked as ratios to each symbol's first close, so the
// per-symbol price scales in hello never enter the maths.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const PROBE = 0.008; // fraction of equity per symbol at bar 0
const FIRST_ADD = 12; // first bar that may add size
const ADD_EVERY = 12; // bars between add decisions
const CHECK_EVERY = 4; // bars between exit checks
const CONFIRM_OFF = 2; // consecutive gate-off checks before exiting to probe
const EMA_FAST = 9;
const EMA_SLOW = 27;
const MOM_BARS = 12;
const MOM_MIN = 0.0025; // 12-bar log return must clear this to add
const SCORE_FAST = 6;
const SCORE_SLOW = 18;
const EXPO_MIN = 0.08;
const EXPO_MAX = 0.94;
const REGIME_A = 1.0; // logistic slope on the median score
const REGIME_B = 0.4; // logistic offset (slight risk-on prior)
const ADJUST = 0.7; // fraction of the way to target on each add decision
const TILT = 0.45; // composition tilt toward stronger scores
const INV_VOL = 0.65; // composition tilt toward calmer symbols
const CHURN = 0.008; // ignore target changes smaller than this share of equity
const SYMBOL_CAP = 0.245; // stay under the 25% weight cap
const LAST_BUY_BAR = 62;
// Wide enough that an hourly gap never rejects an intended fill; pool
// impact at these notionals is a few bps, so this bound is not the cost.
const MAX_SLIPPAGE_BPS = 2500;

/** Normalised closes per symbol (first close = 1), one entry per batch. */
const history = new Map<string, number[]>();
const firstClose = new Map<string, bigint>();
/** Consecutive gate-off checks per symbol. */
const gateOffStreak = new Map<string, number>();
/** Target weights whose buys could not be funded yet; retried next bar. */
let pendingTarget: Map<string, number> | null = null;
let ordersSent = 0;
let floorRotated = false;

function logReturns(closes: number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < closes.length; i++) out.push(Math.log(closes[i] / closes[i - 1]));
  return out;
}

function stdev(xs: number[]): number {
  if (xs.length < 2) return 0.01;
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const varSum = xs.reduce((a, b) => a + (b - mean) * (b - mean), 0);
  return Math.sqrt(varSum / xs.length);
}

function ema(closes: number[], span: number): number {
  const alpha = 2 / (span + 1);
  let value = closes[0];
  for (let i = 1; i < closes.length; i++) value = alpha * closes[i] + (1 - alpha) * value;
  return value;
}

interface SymbolView {
  symbol: string;
  score: number; // vol-normalised blended momentum
  vol: number; // hourly realised volatility, floored
  confirmed: boolean; // trend gate for adding size
  weight: number; // current position value as a share of equity
}

function viewSymbols(state: BarsState, equityUsd: number): SymbolView[] {
  const views: SymbolView[] = [];
  for (const { symbol } of state.hello.symbols) {
    const closes = history.get(symbol) ?? [];
    const k = closes.length - 1;
    const rets = logReturns(closes);
    const vol = Math.max(stdev(rets.slice(-24)), 0.0015);
    const fast = Math.min(SCORE_FAST, k);
    const slow = Math.min(SCORE_SLOW, k);
    const momFast = Math.log(closes[k] / closes[k - fast]) / Math.sqrt(fast);
    const momSlow = Math.log(closes[k] / closes[k - slow]) / Math.sqrt(slow);
    const score = (0.55 * momFast + 0.45 * momSlow) / vol;
    const mom12 = Math.log(closes[k] / closes[k - Math.min(MOM_BARS, k)]);
    const confirmed = ema(closes, EMA_FAST) > ema(closes, EMA_SLOW) && mom12 > MOM_MIN;
    const pos = state.positions.get(symbol);
    const valueUsd = pos ? Number(state.value(symbol, pos.qty)) / 1e6 : 0;
    views.push({ symbol, score, vol, confirmed, weight: equityUsd > 0 ? valueUsd / equityUsd : 0 });
  }
  return views;
}

function median(xs: number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Full target-weight map for an add decision bar. */
function addTarget(views: SymbolView[], bar: number): Map<string, number> {
  const med = median(views.map((v) => v.score));
  const regime = 1 / (1 + Math.exp(-(REGIME_A * med + REGIME_B)));
  let exposure = EXPO_MIN + (EXPO_MAX - EXPO_MIN) * regime;
  const current = views.reduce((a, v) => a + v.weight, 0);
  if (bar > LAST_BUY_BAR) exposure = Math.min(exposure, current);

  const target = new Map<string, number>(views.map((v) => [v.symbol, PROBE]));
  const chosen = views.filter((v) => v.confirmed);
  if (chosen.length > 0) {
    const raw = chosen.map(
      (v) => Math.exp(TILT * Math.max(-2, Math.min(2, v.score - med))) * Math.pow(0.01 / v.vol, INV_VOL),
    );
    const total = raw.reduce((a, b) => a + b, 0);
    const budget = Math.max(0, exposure - PROBE * views.length);
    chosen.forEach((v, i) => {
      target.set(v.symbol, Math.min(SYMBOL_CAP, PROBE + (budget * raw[i]) / total));
    });
  }
  // Partial adjustment on the way up only; trims and exits go all the way.
  for (const v of views) {
    const want = target.get(v.symbol)!;
    if (want > v.weight) target.set(v.symbol, v.weight + ADJUST * (want - v.weight));
  }
  return target;
}

/** Turn target weights into orders, honouring cash, caps and the churn band. */
function ordersForTarget(
  state: BarsState,
  views: SymbolView[],
  target: Map<string, number>,
  equityUsd: number,
): { orders: OrderInput[]; unfunded: boolean } {
  const orders: OrderInput[] = [];
  let cashLeft = Number(state.cash) / 1e6;
  let unfunded = false;
  // Sells first in the list (order within a reply does not fund buys, but a
  // stable order keeps the action log easy to read).
  for (const v of views) {
    const diff = (target.get(v.symbol)! - v.weight) * equityUsd;
    if (diff < -CHURN * equityUsd && v.weight > 0) {
      const pos = state.positions.get(v.symbol)!;
      const frac = Math.min(1, -diff / (v.weight * equityUsd));
      const qty = (pos.qty * BigInt(Math.round(frac * 1_000_000))) / 1_000_000n;
      if (qty > 0n) orders.push({ side: 'sell', symbol: v.symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  for (const v of views) {
    const diff = (target.get(v.symbol)! - v.weight) * equityUsd;
    if (diff > CHURN * equityUsd) {
      const roomUsd = Number(state.weightRoom(v.symbol)) / 1e6;
      const spend = Math.min(diff, cashLeft, roomUsd);
      if (spend * 1e6 < Number(state.hello.fees.min_notional_quote_units)) {
        unfunded = true;
        continue;
      }
      if (spend < diff * 0.7) unfunded = true;
      cashLeft -= spend;
      orders.push({
        side: 'buy',
        symbol: v.symbol,
        notional_quote_units: BigInt(Math.round(spend * 1e6)),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }
  return { orders, unfunded };
}

await runBars({
  onBatch(state, batch) {
    const bar = batch.seq - state.warmupBars;
    for (const { symbol } of state.hello.symbols) {
      const close = state.close(symbol);
      const closes = history.get(symbol) ?? [];
      if (close !== null && !firstClose.has(symbol)) firstClose.set(symbol, close);
      const base = firstClose.get(symbol);
      closes.push(close !== null && base ? Number(close) / Number(base) : (closes[closes.length - 1] ?? 1));
      history.set(symbol, closes);
    }
    if (state.warmingUp) return [];

    const equityUsd = Number(state.equity) / 10 ** state.hello.capital.quote_scale;
    const views = viewSymbols(state, equityUsd);

    // Bar 0: the probe. Equal small slices of everything priced.
    if (bar === 0) {
      const orders: OrderInput[] = views
        .filter((v) => state.close(v.symbol) !== null)
        .map((v) => ({
          side: 'buy' as const,
          symbol: v.symbol,
          notional_quote_units: BigInt(Math.round(PROBE * equityUsd * 1e6)),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        }));
      ordersSent += orders.length;
      return orders;
    }

    // Retry buys that yesterday's unsettled sells could not fund.
    if (pendingTarget !== null) {
      const target = pendingTarget;
      pendingTarget = null;
      const { orders } = ordersForTarget(state, views, target, equityUsd);
      ordersSent += orders.length;
      return orders;
    }

    // Trade-count floor: a flat tape may never confirm an add or trigger an
    // exit, leaving only the 7 probe buys. Rotate once, late, to clear the
    // guardrail with room to spare.
    if (bar === LAST_BUY_BAR && ordersSent < 11 && !floorRotated) {
      floorRotated = true;
      const ranked = [...views].sort((a, b) => a.score - b.score);
      const weakest = ranked.slice(0, 2);
      const strongest = ranked.slice(-2);
      const target = new Map(views.map((v) => [v.symbol, v.weight]));
      for (const v of weakest) target.set(v.symbol, v.weight / 2);
      for (const v of strongest) target.set(v.symbol, Math.min(SYMBOL_CAP, v.weight + PROBE / 2));
      const { orders, unfunded } = ordersForTarget(state, views, target, equityUsd);
      if (unfunded) pendingTarget = target;
      ordersSent += orders.length;
      return orders;
    }

    if (bar < 8 || bar % CHECK_EVERY !== 0) return [];

    for (const v of views) {
      gateOffStreak.set(v.symbol, v.confirmed ? 0 : (gateOffStreak.get(v.symbol) ?? 0) + 1);
    }

    const isAddBar = bar >= FIRST_ADD && (bar - FIRST_ADD) % ADD_EVERY === 0;
    if (isAddBar) {
      const target = addTarget(views, bar);
      const { orders, unfunded } = ordersForTarget(state, views, target, equityUsd);
      if (unfunded && bar < LAST_BUY_BAR) pendingTarget = target;
      ordersSent += orders.length;
      return orders;
    }

    // Exit-only check between add bars.
    const target = new Map(views.map((v) => [v.symbol, v.weight]));
    let changed = false;
    for (const v of views) {
      if ((gateOffStreak.get(v.symbol) ?? 0) >= CONFIRM_OFF && v.weight > PROBE * 1.5) {
        target.set(v.symbol, PROBE);
        changed = true;
      }
    }
    if (!changed) return [];
    const { orders } = ordersForTarget(state, views, target, equityUsd);
    ordersSent += orders.length;
    return orders;
  },
});
