// Hourly Solana momentum bot for agent-fun/bars-replay/v1.
//
// Strategy in one paragraph: score every symbol by volatility-normalised
// multi-lookback momentum (3/6/12/24/48h log returns, 12h weighted most),
// let market breadth decide total exposure (full when most symbols trend up,
// mostly cash when they trend down), concentrate that exposure in the top
// four positive scores under the per-symbol weight cap and a pool-impact
// cap derived from reported depth, rebalance every six hours with hysteresis
// so fees stay small, and exit hourly when a held position's momentum breaks.
// A drawdown brake cuts exposure well before the 25% guardrail, and small
// scheduled probe trades guarantee the minimum-trade guardrail in a flat or
// falling market where the bot would otherwise sit in cash.
//
// The wire protocol is implemented here directly: JSON lines in, exactly one
// reply line per batch out, nothing else on stdout. No clock, environment or
// randomness is read, so two runs over the same bars are byte-identical.

import { createInterface } from 'node:readline';

interface SymbolInfo { symbol: string; priceScale: number; qtyScale: number }
interface Held { qty: bigint; costUsd: number }
interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}
interface Signal {
  symbol: string;
  price: number;
  score: number;
  r3: number;
  r6: number;
  r12: number;
  vol: number;
  impactPerUsd: number; // fractional price impact per USDC traded, from pool depth
}

// ---- tuning constants (fractions unless noted) ----
const REBALANCE_EVERY = 12;         // hours between full rebalances
const TOP_N = 4;                    // concentrated winners, 4 x ~24.5% = full
const WEIGHT_CAP = 0.245;           // stay a hair under the 25% cap
const MIN_TRADE_FRAC = 0.05;        // ignore target drifts under 5% of equity
const TOPUP_FRAC = 0.06;            // top up underweights above 6% of equity
const MAX_IMPACT = 0.0035;          // cap one order's pool impact near 35 bps
const BUY_SLIP_BPS = 450;           // tolerate a 4.5% adverse gap on entries
const SELL_SLIP_BPS = 600;          // exits matter more: tolerate 6%
const STOP_SLIP_BPS = 900;          // momentum-break exits: get out
const PROBE_FRAC = 0.015;           // guardrail probe size, 1.5% of equity
const LAST_BUY_ELAPSED = 68;        // a buy decided later barely gets to run

let symbols: SymbolInfo[] = [];
let quoteScale = 6;
let warmupBars = 0;
let maxOrders = 16;
let minNotionalUsd = 1;
const closes = new Map<string, number[]>();
const latestDepth = new Map<string, number[]>(); // USDC per hop
const peakWhileHeld = new Map<string, number>();
const probeQty = new Map<string, bigint>();
let orderSeq = 0;
let filledTrades = 0;
let pendingOrders = 0;
let equityPeak = 0;
let lastProbeElapsed = -100;
let crashTrimElapsed = -100;
const med6History: number[] = [];
const lastStopElapsed = new Map<string, number>();

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function logRet(hist: number[], hours: number): number | null {
  if (hist.length <= hours) return null;
  const now = hist[hist.length - 1]!;
  const then = hist[hist.length - 1 - hours]!;
  if (now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

function hourlyVol(hist: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, hist.length - 24); i < hist.length; i++) {
    const a = hist[i - 1]!;
    const b = hist[i]!;
    if (a > 0 && b > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 4) return 0.006;
  const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
  const varSum = rets.reduce((s, x) => s + (x - mean) * (x - mean), 0);
  const sd = Math.sqrt(varSum / rets.length);
  return Math.min(0.03, Math.max(0.0025, sd));
}

function signalFor(info: SymbolInfo): Signal | null {
  const hist = closes.get(info.symbol);
  if (!hist || hist.length === 0) return null;
  const price = hist[hist.length - 1]!;
  const vol = hourlyVol(hist);
  // Weighted, horizon-normalised momentum; missing lookbacks (short history)
  // simply drop out and the remaining weights renormalise.
  const legs: Array<[number, number]> = [[3, 0.2], [6, 0.55], [12, 1.0], [24, 0.85], [48, 0.35]];
  let num = 0;
  let den = 0;
  for (const [h, w] of legs) {
    const r = logRet(hist, h);
    if (r !== null) { num += w * (r / Math.sqrt(h)); den += w; }
  }
  let score = den > 0 ? num / den / vol : 0;
  const r3 = logRet(hist, 3) ?? 0;
  const r6 = logRet(hist, 6) ?? r3;
  const r12 = logRet(hist, 12) ?? r6;
  // A name far below its 24h high with a falling 6h leg is a broken trend,
  // not a dip to buy: halve its score so it drops out of the top ranks.
  const window24 = hist.slice(-25);
  const high24 = Math.max(...window24);
  if (high24 > 0 && price < high24 * 0.92 && r6 < 0) score *= 0.5;
  const depth = latestDepth.get(info.symbol) ?? [];
  let impactPerUsd = 0;
  for (const d of depth) if (d > 0) impactPerUsd += 1 / d;
  return { symbol: info.symbol, price, score, r3, r6, r12, vol, impactPerUsd };
}

interface Plan { targets: Map<string, number>; exposure: number; signals: Signal[] }

function buildPlan(held: Map<string, Held>, investedFrac: number, elapsed: number): Plan {
  const signals: Signal[] = [];
  for (const info of symbols) {
    const s = signalFor(info);
    if (s) signals.push(s);
  }
  const targets = new Map<string, number>();
  if (signals.length === 0) return { targets, exposure: 0, signals };

  const positive = signals.filter((s) => s.score > 0).length;
  const med6 = median(signals.map((s) => s.r6));
  const medVol = median(signals.map((s) => s.vol));

  // Breadth gate: the fraction of the book we are willing to have at risk.
  const byBreadth = [0.05, 0.2, 0.45, 0.7, 0.9, 1, 1, 1];
  let exposure = byBreadth[Math.min(positive, byBreadth.length - 1)]!;
  if (med6 < -0.025) exposure *= 0.3;
  else if (med6 < -0.01) exposure *= 0.55;
  else if (med6 > 0.01 && positive >= 4) exposure = 1;
  // Fast re-entry: a broad 6h surge after a downtrend means the regime has
  // already flipped even if the slow 48h leg still drags scores down.
  const surge = med6 > 0.012;
  if (surge && positive >= 3) exposure = 1;
  else if (surge) exposure = Math.max(exposure, 0.85);
  // Weak-trend cap: when even the best score is feeble there is no trend
  // worth full exposure; half a book loses half as much to whipsaw.
  const bestScore = Math.max(...signals.map((s) => s.score));
  if (!surge && bestScore < 0.5) exposure = Math.min(exposure, 0.5);
  else if (!surge && bestScore < 1.0) exposure = Math.min(exposure, 0.8);
  // Chop cap: if the median 6h trend keeps flipping sign, momentum entries
  // are systematically late; run a smaller book until it settles.
  let flips = 0;
  for (let i = 1; i < med6History.length; i++) {
    if ((med6History[i - 1]! > 0) !== (med6History[i]! > 0)) flips++;
  }
  if (flips >= 3) exposure = Math.min(exposure, 0.7);
  if (medVol > 0.02) exposure *= 0.6;
  else if (medVol > 0.012) exposure *= 0.8;
  // Hysteresis: do not churn the whole book for a small exposure wobble.
  // Only a decisive regime change (or a near-cash book) moves exposure.
  if (investedFrac > 0.2 && Math.abs(exposure - investedFrac) < 0.18) {
    exposure = investedFrac;
  }

  // Rank with an incumbency bonus so a held name is not swapped out for a
  // rival that is only marginally stronger (each swap pays fees + impact).
  const ranked = [...signals].sort((a, b) => {
    // In a surge, rank partly by the fresh 6h leg: the slow score still
    // rewards whoever fell least in the old regime, not who leads the new.
    const key = (s: Signal): number =>
      (s.score + (surge ? 0.6 * (s.r6 / Math.sqrt(6)) / s.vol : 0)) *
      (held.has(s.symbol) ? 1.35 : 1);
    const sa = key(a);
    const sb = key(b);
    if (sb !== sa) return sb - sa;
    return a.symbol < b.symbol ? -1 : 1;
  });
  // During a broad surge a name whose slow legs still score negative but
  // whose 6h leg has turned up is eligible: waiting for the 48h leg to
  // forgive the old downtrend would miss the new one.
  const picks = ranked
    .filter((s) => s.score > 0 || (surge && s.r6 > 0))
    // Stop cooldown: a name we just exited for a broken trend is not bought
    // back for 12h unless its score is overwhelming. This is the main
    // defence against buy-stop-buy churn in a chopping tape.
    .filter((s) => held.has(s.symbol) || s.score > 2 ||
      elapsed - (lastStopElapsed.get(s.symbol) ?? -100) >= 12)
    .slice(0, TOP_N);
  if (picks.length === 0 || exposure <= 0) return { targets, exposure: 0, signals };

  // Weight by sqrt(score): reward strength without letting one name's noisy
  // score swallow the book; then cap and redistribute the overflow once.
  const raw = picks.map((s) => Math.sqrt(Math.max(s.score, 0) + 0.25));
  const rawSum = raw.reduce((a, b) => a + b, 0);
  let weights = raw.map((r) => (exposure * r) / rawSum);
  for (let pass = 0; pass < 3; pass++) {
    let overflow = 0;
    weights = weights.map((w) => {
      if (w > WEIGHT_CAP) { overflow += w - WEIGHT_CAP; return WEIGHT_CAP; }
      return w;
    });
    if (overflow <= 0) break;
    const room = weights.reduce((s, w) => s + Math.max(0, WEIGHT_CAP - w), 0);
    if (room <= 0) break;
    weights = weights.map((w) => w + (overflow * Math.max(0, WEIGHT_CAP - w)) / room);
  }
  picks.forEach((s, i) => targets.set(s.symbol, weights[i]!));
  return { targets, exposure, signals };
}

function decide(batch: Record<string, unknown>): Order[] {
  const seq = typeof batch.seq === 'number' ? batch.seq : 0;
  const elapsed = seq - warmupBars;
  const account = (batch.account ?? {}) as Record<string, unknown>;
  const unit = 10 ** quoteScale;
  const cashUsd = Number(BigInt(String(account.cash_quote_units ?? '0'))) / unit;
  const equityUsd = Number(BigInt(String(account.equity_quote_units ?? '0'))) / unit;
  if (equityUsd <= 0) return [];
  if (elapsed >= 0 && equityUsd > equityPeak) equityPeak = equityUsd;
  const drawdown = equityPeak > 0 ? 1 - equityUsd / equityPeak : 0;

  const held = new Map<string, Held>();
  const positions = Array.isArray(account.positions) ? account.positions : [];
  for (const p of positions as Array<Record<string, unknown>>) {
    const qty = BigInt(String(p.qty ?? '0'));
    if (qty > 0n) {
      held.set(String(p.symbol), {
        qty,
        costUsd: Number(BigInt(String(p.cost_quote_units ?? '0'))) / unit,
      });
    }
  }
  // Track each held name's peak close for the trailing exit; forget flat names.
  for (const info of symbols) {
    const hist = closes.get(info.symbol);
    if (!hist || hist.length === 0) continue;
    const price = hist[hist.length - 1]!;
    if (held.has(info.symbol)) {
      const prev = peakWhileHeld.get(info.symbol);
      if (prev === undefined || price > prev) peakWhileHeld.set(info.symbol, price);
    } else {
      peakWhileHeld.delete(info.symbol);
    }
  }

  // Invested fraction at latest closes, for exposure hysteresis. Prices are
  // read straight from history here because the plan (and its signals) is
  // what this fraction feeds into.
  let investedUsd = 0;
  for (const [symbol, h] of held) {
    const hist = closes.get(symbol);
    const info = symbols.find((x) => x.symbol === symbol);
    if (hist && hist.length > 0 && info) {
      investedUsd += (Number(h.qty) / 10 ** info.qtyScale) * hist[hist.length - 1]!;
    }
  }
  const plan = buildPlan(held, equityUsd > 0 ? investedUsd / equityUsd : 0, elapsed);
  med6History.push(median(plan.signals.map((s) => s.r6)));
  if (med6History.length > 36) med6History.splice(0, med6History.length - 36);
  const sigBy = new Map(plan.signals.map((s) => [s.symbol, s]));
  const valueOf = (symbol: string): number => {
    const h = held.get(symbol);
    const s = sigBy.get(symbol);
    if (!h || !s) return 0;
    const info = symbols.find((x) => x.symbol === symbol)!;
    return (Number(h.qty) / 10 ** info.qtyScale) * s.price;
  };

  const orders: Order[] = [];
  const soldThisBar = new Set<string>();
  const pushSell = (symbol: string, fracBps: number, slipBps: number): void => {
    const h = held.get(symbol);
    if (!h || soldThisBar.has(symbol) || orders.length >= maxOrders) return;
    let qty = (h.qty * BigInt(Math.max(0, Math.min(10000, Math.round(fracBps))))) / 10000n;
    if (qty <= 0n) return;
    if (qty > h.qty) qty = h.qty;
    orders.push({
      side: 'sell', client_id: `o${++orderSeq}`, symbol,
      qty: qty.toString(), max_slippage_bps: slipBps,
    });
    soldThisBar.add(symbol);
  };
  const pushBuy = (symbol: string, usd: number, slipBps: number): number => {
    if (orders.length >= maxOrders) return 0;
    const s = sigBy.get(symbol);
    if (!s) return 0;
    let amount = usd;
    // Pool-impact cap: never pay more than ~35 bps of impact on one order.
    if (s.impactPerUsd > 0) amount = Math.min(amount, MAX_IMPACT / s.impactPerUsd);
    // Weight cap room, with the current position counted at latest close.
    amount = Math.min(amount, WEIGHT_CAP * equityUsd - valueOf(symbol));
    if (amount < Math.max(minNotionalUsd, 5)) return 0;
    const units = BigInt(Math.floor(amount * unit));
    if (units <= 0n) return 0;
    orders.push({
      side: 'buy', client_id: `o${++orderSeq}`, symbol,
      notional_quote_units: units.toString(), max_slippage_bps: slipBps,
    });
    return amount;
  };

  // --- hourly risk exits, checked every bar regardless of rebalance timing
  for (const [symbol, h] of held) {
    const s = sigBy.get(symbol);
    if (!s) continue;
    const peak = peakWhileHeld.get(symbol) ?? s.price;
    const trail = Math.max(0.055, Math.min(0.1, 6 * s.vol));
    const brokenTrail = peak > 0 && s.price < peak * (1 - trail) && s.r6 < -0.005;
    const value = valueOf(symbol);
    const deepLoss = h.costUsd > 0 && value < h.costUsd * 0.92 && s.score < 0;
    if (brokenTrail || deepLoss) {
      pushSell(symbol, 10000, STOP_SLIP_BPS);
      lastStopElapsed.set(symbol, elapsed);
    }
  }

  // Portfolio drawdown brake: de-risk hard long before the 25% guardrail.
  if (drawdown > 0.18) {
    for (const symbol of held.keys()) pushSell(symbol, 10000, STOP_SLIP_BPS);
    return orders;
  }

  const isRebalance = elapsed >= 0 && elapsed % REBALANCE_EVERY === 0;
  // A fast broad crash between rebalances: halve everything once, then let
  // the next rebalance (or a breadth recovery top-up) decide re-entry.
  const med3 = median(plan.signals.map((s) => s.r3));
  if (!isRebalance && med3 < -0.025 && elapsed - crashTrimElapsed >= 8 && held.size > 0) {
    crashTrimElapsed = elapsed;
    for (const symbol of held.keys()) pushSell(symbol, 5000, STOP_SLIP_BPS);
    return orders;
  }

  if (isRebalance) {
    // Sells first: names out of the target set, or overweight by >3% equity.
    // (Their proceeds cannot fund buys in this same reply; the top-up rule
    // below deploys that cash on the following bars.)
    for (const symbol of held.keys()) {
      if (soldThisBar.has(symbol)) continue;
      const target = (plan.targets.get(symbol) ?? 0) * equityUsd;
      const value = valueOf(symbol);
      if (value - target > MIN_TRADE_FRAC * equityUsd && value > 0) {
        pushSell(symbol, ((value - target) / value) * 10000, SELL_SLIP_BPS);
      }
    }
    // Buys with cash already on hand, strongest target first.
    let cashLeft = cashUsd * 0.995;
    const wants = [...plan.targets.entries()]
      .map(([symbol, w]) => ({ symbol, need: w * equityUsd - valueOf(symbol) }))
      .filter((x) => x.need > MIN_TRADE_FRAC * equityUsd)
      .sort((a, b) => b.need - a.need || (a.symbol < b.symbol ? -1 : 1));
    if (elapsed <= LAST_BUY_ELAPSED) {
      for (const want of wants) {
        if (cashLeft <= 0) break;
        cashLeft -= pushBuy(want.symbol, Math.min(want.need, cashLeft), BUY_SLIP_BPS);
      }
    }
  } else if (elapsed > 0 && elapsed <= LAST_BUY_ELAPSED && drawdown <= 0.12 &&
             (elapsed % REBALANCE_EVERY <= 2 || cashUsd > 0.35 * equityUsd)) {
    // Top-up: deploy idle cash (rotation proceeds that just landed, or a
    // mostly-cash book after a regime flip) into underweight targets.
    // Restricted to just after a rebalance, or when cash is clearly idle,
    // so it does not become hourly churn.
    let cashLeft = cashUsd * 0.995;
    if (cashLeft > TOPUP_FRAC * equityUsd) {
      const wants = [...plan.targets.entries()]
        .map(([symbol, w]) => ({ symbol, need: w * equityUsd - valueOf(symbol) }))
        .filter((x) => x.need > TOPUP_FRAC * equityUsd && !soldThisBar.has(x.symbol))
        .sort((a, b) => b.need - a.need || (a.symbol < b.symbol ? -1 : 1));
      for (const want of wants) {
        if (cashLeft <= 0) break;
        cashLeft -= pushBuy(want.symbol, Math.min(want.need, cashLeft), BUY_SLIP_BPS);
      }
    }
  }

  // --- minimum-trade guardrail: if a flat/falling tape kept us in cash and
  // filled trades are still short late in the window, run small probe round
  // trips on the strongest names. 1.5% probes risk almost nothing versus a
  // buy-and-hold book, but each filled leg counts as a trade.
  const projected = filledTrades + pendingOrders + orders.length;
  if (elapsed >= 36 && elapsed <= 63 && projected < 10 && elapsed - lastProbeElapsed >= 9) {
    const probeUsd = PROBE_FRAC * equityUsd;
    const ranked = [...plan.signals].sort((a, b) =>
      b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    let placed = 0;
    // Cash already committed to buys in this same reply is not probe money:
    // sell proceeds do not fund buys, and neither does double-counted cash.
    let probeCash = cashUsd * 0.995;
    for (const o of orders) {
      if (o.side === 'buy' && o.notional_quote_units) {
        probeCash -= Number(BigInt(o.notional_quote_units)) / unit;
      }
    }
    for (const s of ranked) {
      if (placed >= 3 || projected + placed >= 10) break;
      if (soldThisBar.has(s.symbol)) continue;
      const spent = pushBuy(s.symbol, Math.min(probeUsd, probeCash), BUY_SLIP_BPS);
      probeCash -= spent;
      if (spent > 0) {
        const info = symbols.find((x) => x.symbol === s.symbol)!;
        const qty = BigInt(Math.floor((spent / s.price) * 10 ** info.qtyScale));
        probeQty.set(s.symbol, (probeQty.get(s.symbol) ?? 0n) + qty);
        placed++;
      }
    }
    if (placed === 0 && held.size > 0) {
      // No cash for probes: shave a probe-sized slice off the largest holding.
      const largest = [...held.keys()].sort((a, b) => valueOf(b) - valueOf(a))[0]!;
      const value = valueOf(largest);
      if (value > 0) pushSell(largest, (probeUsd / value) * 10000, SELL_SLIP_BPS);
    }
    if (orders.length > 0) lastProbeElapsed = elapsed;
  } else if (elapsed >= 54 && elapsed <= 68 && probeQty.size > 0 && filledTrades + pendingOrders >= 8) {
    // Close probe increments once the guardrail is safely met, unless the
    // name is a genuine target holding we want to keep anyway.
    for (const [symbol, qty] of [...probeQty.entries()]) {
      const h = held.get(symbol);
      if (!h || soldThisBar.has(symbol)) { probeQty.delete(symbol); continue; }
      if ((plan.targets.get(symbol) ?? 0) > 0.05) { probeQty.delete(symbol); continue; }
      const sellQty = qty < h.qty ? qty : h.qty;
      if (sellQty > 0n && orders.length < maxOrders) {
        orders.push({
          side: 'sell', client_id: `o${++orderSeq}`, symbol,
          qty: sellQty.toString(), max_slippage_bps: SELL_SLIP_BPS,
        });
        soldThisBar.add(symbol);
      }
      probeQty.delete(symbol);
    }
  }

  return orders;
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === '') continue;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (msg.type === 'hello') {
      const list = Array.isArray(msg.symbols) ? msg.symbols : [];
      symbols = (list as Array<Record<string, unknown>>).map((s) => ({
        symbol: String(s.symbol),
        priceScale: Number(s.price_scale ?? 0),
        qtyScale: Number(s.qty_scale ?? 0),
      }));
      const capital = (msg.capital ?? {}) as Record<string, unknown>;
      quoteScale = Number(capital.quote_scale ?? 6);
      warmupBars = typeof msg.warmup_bars === 'number' ? msg.warmup_bars : 0;
      const caps = (msg.caps ?? {}) as Record<string, unknown>;
      if (typeof caps.max_orders_per_bar === 'number') maxOrders = caps.max_orders_per_bar;
      const fees = (msg.fees ?? {}) as Record<string, unknown>;
      if (typeof fees.min_notional_quote_units === 'string') {
        minNotionalUsd = Number(BigInt(fees.min_notional_quote_units)) / 10 ** quoteScale;
      }
      for (const s of symbols) closes.set(s.symbol, []);
    } else if (msg.type === 'batch') {
      const fills = Array.isArray(msg.fills) ? msg.fills : [];
      let resolved = 0;
      for (const f of fills as Array<Record<string, unknown>>) {
        resolved++;
        if (f.status === 'filled') filledTrades++;
      }
      pendingOrders = Math.max(0, pendingOrders - resolved);
      const bars = Array.isArray(msg.bars) ? msg.bars : [];
      for (const b of bars as Array<Record<string, unknown>>) {
        const symbol = String(b.symbol);
        const info = symbols.find((x) => x.symbol === symbol);
        if (!info) continue;
        const close = Number(BigInt(String(b.c ?? '0'))) / 10 ** info.priceScale;
        if (close > 0) {
          const hist = closes.get(symbol) ?? [];
          hist.push(close);
          if (hist.length > 200) hist.splice(0, hist.length - 200);
          closes.set(symbol, hist);
        }
        const depth = Array.isArray(b.c_depth) ? b.c_depth : [];
        latestDepth.set(symbol, (depth as unknown[]).map(
          (d) => Number(BigInt(String(d))) / 1_000_000));
      }
      const seq = typeof msg.seq === 'number' ? msg.seq : 0;
      let orders: Order[] = [];
      if (seq >= warmupBars) {
        try {
          orders = decide(msg);
        } catch {
          orders = [];
        }
      }
      pendingOrders += orders.length;
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
    } else if (msg.type === 'done') {
      break;
    }
  }
}

void main();
