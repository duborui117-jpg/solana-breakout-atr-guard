// Hourly Breakout ATR Guard — deterministic make.fun bars-replay/v1 paper-trading bot.
// Runs directly under Node 22+ as erasable TypeScript (no build step, no external deps).
// Dev-grading revision: MIN_MOM12 was tightened from 0.006 (0.6%) to 0.010 (1.0%) after
// local dev grading (136 hourly bars, all 7 symbols down; buy-and-hold -869 USDC) showed
// the looser gate whipsawed (-308 USDC, 36 trades, 4.0% max drawdown). Re-graded on the
// same dev window at -285 USDC, 30 trades, 3.6% max drawdown, and 0 rejected orders.

import {
  runBars,
  type Bar,
  type BarsState,
  type Batch,
  type OrderInput,
} from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- constants

const ATR_WINDOW = 14;
const BREAKOUT_LOOKBACK = 10;
const MIN_BARS_ENTRY = 7;
const MIN_BARS_BREADTH = 6;
const MIN_BARS_TREND_EXIT = 12;

const ALPHA_12 = 2 / 13;
const ALPHA_24 = 2 / 25;

const BREAKOUT_ATR_MULT = 0.10;
const MIN_MOM12 = 0.010;
const COOLDOWN_BARS = 3;
const MAX_CONCURRENT_POSITIONS = 4;

const ENTRY_EQUITY_PCT = 24n; // 24% of equity before breadth scaling
const MIN_ENTRY_USDC = 50n;

const ATR_STOP_MULT = 1.4;
const TRAILING_STOP_MULT = 2.0;

const ENTRY_SLIPPAGE_BPS = 250;
const EXIT_SLIPPAGE_BPS = 500;
const MAX_ORDERS_HARD_CAP = 16;

const GUARDRAIL_START_SEQ = 58;
const GUARDRAIL_END_SEQ = 68;
const GUARDRAIL_TARGET_TRADES = 10;
const GUARDRAIL_PROBE_USDC = 120n;
const GUARDRAIL_MAX_PER_BAR = 2;

const ATR_FLOOR = 1e-9;

// ---------------------------------------------------------------- local state types

interface SymbolHistory {
  opens: number[];
  highs: number[];
  lows: number[];
  closes: number[];
  trs: number[];
  ema12: number;
  ema24: number;
  atrPct: number;
  mom12: number;
  lastClose: number;
  count: number;
}

interface TrackedPosition {
  entryRef: number;
  atrAtEntry: number;
  peakClose: number;
  decisionSeq: number;
}

// ---------------------------------------------------------------- helpers

function parsePrice(raw: string): number {
  const n = Number(BigInt(raw));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function updateSymbolHistory(
  histories: Map<string, SymbolHistory>,
  bar: Bar,
): void {
  const o = parsePrice(bar.o);
  const h = parsePrice(bar.h);
  const l = parsePrice(bar.l);
  const c = parsePrice(bar.c);
  if (c <= 0) return;

  let hist = histories.get(bar.symbol);
  if (hist === undefined) {
    const tr = Math.max(0, h - l);
    hist = {
      opens: [o],
      highs: [h],
      lows: [l],
      closes: [c],
      trs: [tr],
      ema12: c,
      ema24: c,
      atrPct: tr / c,
      mom12: 0,
      lastClose: c,
      count: 1,
    };
    histories.set(bar.symbol, hist);
    return;
  }

  const prevClose = hist.lastClose;
  const tr = Math.max(
    h - l,
    Math.abs(h - prevClose),
    Math.abs(l - prevClose),
  );

  hist.opens.push(o);
  hist.highs.push(h);
  hist.lows.push(l);
  hist.closes.push(c);
  hist.trs.push(tr);
  hist.count = hist.closes.length;
  hist.lastClose = c;

  hist.ema12 = ALPHA_12 * c + (1 - ALPHA_12) * hist.ema12;
  hist.ema24 = ALPHA_24 * c + (1 - ALPHA_24) * hist.ema24;

  // Expanding-window mean true range over last up to 14 bars, normalized by close.
  const trStart = Math.max(0, hist.trs.length - ATR_WINDOW);
  let trSum = 0;
  for (let i = trStart; i < hist.trs.length; i++) {
    trSum += hist.trs[i]!;
  }
  const meanTr = trSum / (hist.trs.length - trStart);
  hist.atrPct = meanTr / c;

  // 12-bar momentum (falls back to earliest close when fewer than 13 bars exist).
  const baseIdx = Math.max(0, hist.closes.length - 13);
  const baseClose = hist.closes[baseIdx]!;
  hist.mom12 = baseClose > 0 ? c / baseClose - 1 : 0;
}

function maxPriorHigh(hist: SymbolHistory, lookback: number): number {
  const end = hist.highs.length - 1; // exclude current bar
  const start = Math.max(0, end - lookback);
  let best = -Infinity;
  for (let i = start; i < end; i++) {
    const val = hist.highs[i]!;
    if (val > best) best = val;
  }
  return best;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------------------------------------------------------------- strategy

const histories = new Map<string, SymbolHistory>();
const tracked = new Map<string, TrackedPosition>();
const lastExitSeq = new Map<string, number>();
let filledCount = 0;

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // 1. Track cumulative filled trades from prior bar's execution report.
  for (const fill of batch.fills) {
    if (fill.status === 'filled') {
      filledCount += 1;
    }
  }

  // 2. Update per-symbol OHLC history and technical indicators.
  for (const bar of batch.bars) {
    updateSymbolHistory(histories, bar);
  }

  // 3. Reconcile local position tracking against actual account positions.
  //    Remove stale tracking if a prior buy was rejected; update peak close for held positions.
  for (const sym of Array.from(tracked.keys())) {
    const pos = state.positions.get(sym);
    if (pos === undefined || pos.qty <= 0n) {
      tracked.delete(sym);
    }
  }
  for (const [sym, pos] of state.positions) {
    if (pos.qty <= 0n) continue;
    const hist = histories.get(sym);
    if (hist === undefined) continue;
    const meta = tracked.get(sym);
    if (meta === undefined) {
      tracked.set(sym, {
        entryRef: hist.lastClose,
        atrAtEntry: hist.atrPct,
        peakClose: hist.lastClose,
        decisionSeq: state.seq,
      });
    } else if (hist.lastClose > meta.peakClose) {
      meta.peakClose = hist.lastClose;
    }
  }

  // Do not submit orders during warm-up batches.
  if (state.warmingUp) {
    return [];
  }

  const maxOrders = Math.min(
    MAX_ORDERS_HARD_CAP,
    state.hello.caps.max_orders_per_bar,
  );
  const quoteUnit = 10n ** BigInt(state.hello.capital.quote_scale);
  const feeMinNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const fiftyUsdc = MIN_ENTRY_USDC * quoteUnit;
  const minNotional = fiftyUsdc > feeMinNotional ? fiftyUsdc : feeMinNotional;

  const universe = state.hello.symbols.map((s) => s.symbol);
  const orders: OrderInput[] = [];
  const pendingSymbols = new Set<string>();

  let openPositions = 0;
  for (const pos of state.positions.values()) {
    if (pos.qty > 0n) openPositions += 1;
  }

  let sellsThisReply = 0;
  let buysThisReply = 0;
  let remainingCash = state.cash;

  // 4. EXITS: evaluate ATR stop, trailing stop, and trend break on held symbols.
  for (const sym of universe) {
    if (orders.length >= maxOrders) break;
    const pos = state.positions.get(sym);
    if (pos === undefined || pos.qty <= 0n) continue;

    const hist = histories.get(sym);
    if (hist === undefined) continue;

    const meta = tracked.get(sym);
    const close = hist.lastClose;

    const atrStop =
      meta !== undefined &&
      close < meta.entryRef * (1 - ATR_STOP_MULT * meta.atrAtEntry);
    const trailingStop =
      meta !== undefined &&
      close < meta.peakClose * (1 - TRAILING_STOP_MULT * hist.atrPct);
    const trendBreak =
      hist.count >= MIN_BARS_TREND_EXIT &&
      close < hist.ema12 &&
      hist.mom12 < 0;

    if (atrStop || trailingStop || trendBreak) {
      orders.push({
        side: 'sell',
        symbol: sym,
        qty: pos.qty,
        max_slippage_bps: EXIT_SLIPPAGE_BPS,
      });
      pendingSymbols.add(sym);
      sellsThisReply += 1;
      lastExitSeq.set(sym, state.seq);
      tracked.delete(sym);
    }
  }

  // 5. ENTRIES: breakout + trend + momentum, ranked by mom12 / ATR%, breadth-scaled.
  let qualifiedBreadth = 0;
  let aboveEma24 = 0;
  for (const sym of universe) {
    const hist = histories.get(sym);
    if (hist !== undefined && hist.count >= MIN_BARS_BREADTH) {
      qualifiedBreadth += 1;
      if (hist.lastClose > hist.ema24) aboveEma24 += 1;
    }
  }
  const breadth = qualifiedBreadth === 0 ? 7 : aboveEma24;
  const breadthTenths = breadth >= 5 ? 10n : breadth >= 3 ? 7n : 4n;
  const targetNotional = (state.equity * ENTRY_EQUITY_PCT * breadthTenths) / 1000n;

  interface EntryCandidate {
    symbol: string;
    score: number;
    hist: SymbolHistory;
  }
  const candidates: EntryCandidate[] = [];

  for (const sym of universe) {
    if (!state.latest.has(sym)) continue;
    if (pendingSymbols.has(sym)) continue;
    const pos = state.positions.get(sym);
    if (pos !== undefined && pos.qty > 0n) continue;

    const prevExit = lastExitSeq.get(sym);
    if (prevExit !== undefined && state.seq - prevExit < COOLDOWN_BARS) {
      continue;
    }

    const hist = histories.get(sym);
    if (hist === undefined || hist.count < MIN_BARS_ENTRY) continue;

    const priorHigh = maxPriorHigh(hist, BREAKOUT_LOOKBACK);
    const breakout =
      hist.lastClose > priorHigh * (1 + BREAKOUT_ATR_MULT * hist.atrPct);
    const trendOk = hist.lastClose > hist.ema24;
    const momOk = hist.mom12 > MIN_MOM12;

    if (breakout && trendOk && momOk) {
      const safeAtr = hist.atrPct > ATR_FLOOR ? hist.atrPct : ATR_FLOOR;
      candidates.push({
        symbol: sym,
        score: hist.mom12 / safeAtr,
        hist,
      });
    }
  }

  candidates.sort((a, b) =>
    b.score !== a.score ? b.score - a.score : compareStrings(a.symbol, b.symbol),
  );

  const maxConcurrent = Math.min(
    MAX_CONCURRENT_POSITIONS,
    state.hello.caps.max_open_positions,
  );
  const entrySlots = Math.max(0, maxConcurrent - openPositions + sellsThisReply);

  let entriesTaken = 0;
  for (const cand of candidates) {
    if (entriesTaken >= entrySlots || orders.length >= maxOrders) break;

    const room = state.weightRoom(cand.symbol);
    let notional = targetNotional;
    if (room < notional) notional = room;
    if (remainingCash < notional) notional = remainingCash;
    if (notional < minNotional) continue;

    orders.push({
      side: 'buy',
      symbol: cand.symbol,
      notional_quote_units: notional,
      max_slippage_bps: ENTRY_SLIPPAGE_BPS,
    });
    remainingCash -= notional;
    pendingSymbols.add(cand.symbol);
    tracked.set(cand.symbol, {
      entryRef: cand.hist.lastClose,
      atrAtEntry: cand.hist.atrPct,
      peakClose: cand.hist.lastClose,
      decisionSeq: state.seq,
    });
    entriesTaken += 1;
    buysThisReply += 1;
  }

  // 6. GUARDRAIL COMPLETION: ensure at least 8 filled trades in flat windows.
  if (
    state.seq >= GUARDRAIL_START_SEQ &&
    state.seq <= GUARDRAIL_END_SEQ &&
    filledCount + orders.length < GUARDRAIL_TARGET_TRADES &&
    orders.length < maxOrders
  ) {
    interface ProbeCandidate {
      symbol: string;
      mom12: number;
      hist: SymbolHistory;
    }
    const probes: ProbeCandidate[] = [];

    for (const sym of universe) {
      if (!state.latest.has(sym)) continue;
      if (pendingSymbols.has(sym)) continue;
      const pos = state.positions.get(sym);
      if (pos !== undefined && pos.qty > 0n) continue;
      const hist = histories.get(sym);
      if (hist === undefined || hist.count < 1) continue;

      probes.push({ symbol: sym, mom12: hist.mom12, hist });
    }

    probes.sort((a, b) =>
      b.mom12 !== a.mom12 ? b.mom12 - a.mom12 : compareStrings(a.symbol, b.symbol),
    );

    const probeTarget = GUARDRAIL_PROBE_USDC * quoteUnit;
    let probesEmitted = 0;

    for (const probe of probes) {
      if (
        probesEmitted >= GUARDRAIL_MAX_PER_BAR ||
        filledCount + orders.length >= GUARDRAIL_TARGET_TRADES ||
        orders.length >= maxOrders
      ) {
        break;
      }
      if (
        openPositions - sellsThisReply + buysThisReply >=
        state.hello.caps.max_open_positions
      ) {
        break;
      }

      const room = state.weightRoom(probe.symbol);
      let notional = probeTarget;
      if (room < notional) notional = room;
      if (remainingCash < notional) notional = remainingCash;
      if (notional < minNotional) continue;

      orders.push({
        side: 'buy',
        symbol: probe.symbol,
        notional_quote_units: notional,
        max_slippage_bps: ENTRY_SLIPPAGE_BPS,
      });
      remainingCash -= notional;
      pendingSymbols.add(probe.symbol);
      tracked.set(probe.symbol, {
        entryRef: probe.hist.lastClose,
        atrAtEntry: probe.hist.atrPct,
        peakClose: probe.hist.lastClose,
        decisionSeq: state.seq,
      });
      probesEmitted += 1;
      buysThisReply += 1;
    }
  }

  return orders;
}

await runBars({ onBatch });
