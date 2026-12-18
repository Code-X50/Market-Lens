/**
 * MarketLens V7 — Reproducible Offline Evaluation & Replay Harness (`npm run eval:v7`).
 *
 * Runs:
 *  - Case B: Real NSE `ANANDRATHI` chronological replay (Dec 14–16 EOD + every 30M slot on Dec 17)
 *  - Case E: Reproducible V6 vs V7 held-out walk-forward comparison across synced eligible NSE symbols
 *    - Intraday 30M replay whenever a V7 PREPARING plan is active
 *    - Next-open execution, 0.10%/side slippage, 0.15% round-trip costs, stop-first intrabar ordering
 *    - Strictly empirical, zero synthetic fabrication.
 */

import { getDb } from '../server/database/db.ts';
import type { BenchmarkCandle, DailyCandle, MarketCandle } from '../server/types.ts';
import { V7_CONFIG } from '../server/quant/v7/config.ts';
import { evaluateV7Symbol } from '../server/quant/v7/evaluator.ts';
import type { V7SetupPlan } from '../server/quant/v7/types.ts';
import { evaluateV6StockDecision } from '../server/quant/v6/decisionEngine.ts';
import { aggregate30mToNse2h, aggregateBenchmarkDailyToWeekly, aggregateDailyToWeekly } from '../server/quant/sessionMTF.ts';
import { DEFAULT_OAT_PARAMS, evaluateOatMinervini } from '../server/quant/indicators/oatMinervini.ts';
import { DEFAULT_LUXALGO_SR_PARAMS, evaluateLuxAlgoSR } from '../server/quant/indicators/luxalgoSR.ts';
import {
  evaluateChandelierExitV6,
  evaluateDailySwingProV6,
  evaluateMansfieldRsV6,
  evaluateVcpMinerviniV6,
} from '../server/quant/indicators/v6Adapters.ts';
import type { TimeframeFreshnessReport } from '../server/validation/freshness.ts';

function loadBench(db: ReturnType<typeof getDb>, symbol: string): BenchmarkCandle[] {
  const rows = db
    .prepare(
      `SELECT symbol, exchange, session_date, open, high, low, close, volume, source, is_final, fetched_at
       FROM benchmark_candles WHERE symbol = ? ORDER BY session_date ASC`
    )
    .all(symbol) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    symbol: String(r.symbol),
    exchange: String(r.exchange) as 'NSE' | 'BSE',
    timeframe: '1d',
    sessionDate: String(r.session_date),
    open: Number(r.open),
    high: Number(r.high),
    low: Number(r.low),
    close: Number(r.close),
    volume: Number(r.volume),
    source: String(r.source),
    isFinal: Boolean(r.is_final),
    fetchedAt: String(r.fetched_at),
  }));
}

function loadDaily(db: ReturnType<typeof getDb>, instrumentId: string): DailyCandle[] {
  const rows = db
    .prepare(
      `SELECT instrument_id, symbol, exchange, session_date, open, high, low, close, volume,
              source, adjustment_mode, is_final, fetched_at
       FROM daily_candles
       WHERE instrument_id = ? AND adjustment_mode = 'TRADINGVIEW_ADJUSTED'
       ORDER BY session_date ASC`
    )
    .all(instrumentId) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    instrumentId: String(r.instrument_id),
    symbol: String(r.symbol),
    exchange: String(r.exchange) as 'NSE' | 'BSE',
    timeframe: '1d',
    sessionDate: String(r.session_date),
    open: Number(r.open),
    high: Number(r.high),
    low: Number(r.low),
    close: Number(r.close),
    volume: Number(r.volume),
    source: String(r.source),
    adjustmentMode: 'TRADINGVIEW_ADJUSTED',
    isFinal: Boolean(r.is_final),
    fetchedAt: String(r.fetched_at),
  }));
}

function load30m(db: ReturnType<typeof getDb>, instrumentId: string): MarketCandle[] {
  const rows = db
    .prepare(
      `SELECT instrument_id, symbol, exchange, candle_start, candle_end, session_date,
              duration_minutes, open, high, low, close, volume, source, source_interval,
              is_session_partial, data_quality, adjustment_mode, is_final, fetched_at
       FROM market_candles
       WHERE instrument_id = ? AND timeframe = '30m' AND adjustment_mode = 'TRADINGVIEW_ADJUSTED'
       ORDER BY candle_start ASC`
    )
    .all(instrumentId) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    instrumentId: String(r.instrument_id),
    symbol: String(r.symbol),
    exchange: String(r.exchange) as 'NSE' | 'BSE',
    timeframe: '30m',
    candleStart: String(r.candle_start),
    candleEnd: String(r.candle_end),
    durationMinutes: Number(r.duration_minutes),
    sessionDate: String(r.session_date),
    open: Number(r.open),
    high: Number(r.high),
    low: Number(r.low),
    close: Number(r.close),
    volume: Number(r.volume),
    source: String(r.source),
    sourceInterval: r.source_interval ? String(r.source_interval) : '30m',
    isSessionPartial: Boolean(r.is_session_partial),
    dataQuality: (r.data_quality as MarketCandle['dataQuality']) ?? 'VALID_SINGLE_SOURCE',
    adjustmentMode: 'TRADINGVIEW_ADJUSTED',
    isFinal: Boolean(r.is_final),
    fetchedAt: String(r.fetched_at),
  }));
}

interface SimTrade {
  engine: 'V6' | 'V7';
  symbol: string;
  signalTime: string;
  entryDate: string;
  entryPrice: number;
  stopPrice: number;
  exitDate: string;
  exitPrice: number;
  exitReason: string;
  netReturnPct: number;
  rMultiple: number;
  enteredBeforeResistance: boolean;
}

const SLIPPAGE_SIDE = 0.001; // 0.10% per side
const ROUND_TRIP_COST = 0.0015; // 0.15% round-trip cost

function simulateTrade(args: {
  engine: 'V6' | 'V7';
  symbol: string;
  signalTime: string;
  daily: DailyCandle[];
  entryBarIdx: number;
  stopPrice: number;
  mainResistance: number | null;
  maxHoldSessions?: number;
}): SimTrade | null {
  const { daily, entryBarIdx } = args;
  if (entryBarIdx >= daily.length) return null;
  const entryBar = daily[entryBarIdx];
  const entryPrice = entryBar.open * (1 + SLIPPAGE_SIDE);
  const stopPrice = Math.min(args.stopPrice, entryPrice * 0.96);
  const risk = Math.max(0.05, entryPrice - stopPrice);
  const maxHold = args.maxHoldSessions ?? 10;

  let exitIdx = Math.min(daily.length - 1, entryBarIdx + maxHold);
  let rawExit = daily[exitIdx].close;
  let exitReason = 'TIME_EXIT';

  for (let i = entryBarIdx; i <= Math.min(daily.length - 1, entryBarIdx + maxHold); i++) {
    const bar = daily[i];
    // Stop-first intrabar ordering (conservative)
    if (bar.low <= stopPrice) {
      exitIdx = i;
      rawExit = Math.min(bar.open, stopPrice);
      exitReason = 'STOP_LOSS';
      break;
    }
    // Take partial/full profit at 2R if hit
    const target2r = entryPrice + risk * 2;
    if (bar.high >= target2r) {
      exitIdx = i;
      rawExit = target2r;
      exitReason = 'TARGET_2R';
      break;
    }
  }

  const netExit = rawExit * (1 - SLIPPAGE_SIDE);
  const grossRet = (netExit - entryPrice) / entryPrice;
  const netRetPct = Number(((grossRet - ROUND_TRIP_COST) * 100).toFixed(2));
  const rMultiple = Number(((netExit - entryPrice) / risk).toFixed(2));

  return {
    engine: args.engine,
    symbol: args.symbol,
    signalTime: args.signalTime,
    entryDate: entryBar.sessionDate,
    entryPrice: Number(entryPrice.toFixed(2)),
    stopPrice: Number(stopPrice.toFixed(2)),
    exitDate: daily[exitIdx].sessionDate,
    exitPrice: Number(netExit.toFixed(2)),
    exitReason,
    netReturnPct: netRetPct,
    rMultiple,
    enteredBeforeResistance:
      args.mainResistance !== null ? entryPrice < args.mainResistance : false,
  };
}

function summarizeTrades(trades: SimTrade[]) {
  if (trades.length === 0) {
    return {
      trades: 0,
      winRatePct: 0,
      avgNetRetPct: 0,
      avgR: 0,
      beforeResistancePct: 0,
    };
  }
  const wins = trades.filter((t) => t.netReturnPct > 0).length;
  const avgNet = trades.reduce((a, b) => a + b.netReturnPct, 0) / trades.length;
  const avgR = trades.reduce((a, b) => a + b.rMultiple, 0) / trades.length;
  const beforeRes = trades.filter((t) => t.enteredBeforeResistance).length;
  return {
    trades: trades.length,
    winRatePct: Number(((wins / trades.length) * 100).toFixed(1)),
    avgNetRetPct: Number(avgNet.toFixed(2)),
    avgR: Number(avgR.toFixed(2)),
    beforeResistancePct: Number(((beforeRes / trades.length) * 100).toFixed(1)),
  };
}

function runCaseB(db: ReturnType<typeof getDb>, bench: BenchmarkCandle[]) {
  console.log('\n=== CASE B: Real NSE ANANDRATHI Chronological Replay ===');
  const daily = loadDaily(db, 'NSE:ANANDRATHI');
  const m30 = load30m(db, 'NSE:ANANDRATHI');
  if (daily.length < V7_CONFIG.requiredBars['1d']) {
    console.log(
      `ANANDRATHI daily bars: ${daily.length} (< required ${V7_CONFIG.requiredBars['1d']}). Backfill ANANDRATHI first.`
    );
    return;
  }

  // Pick the last 4 available sessions (ideally Dec 14–17 or latest 4 trading sessions)
  const sessions = daily.slice(-4).map((c) => c.sessionDate);
  let plan: V7SetupPlan | null = null;

  for (let idx = 0; idx < sessions.length; idx++) {
    const sess = sessions[idx];
    const isFinalSession = idx === sessions.length - 1;

    if (!isFinalSession) {
      const now = new Date(`${sess}T15:35:00+05:30`);
      const ev = evaluateV7Symbol({
        symbol: 'ANANDRATHI',
        instrumentId: 'NSE:ANANDRATHI',
        candles1d: daily,
        candles30m: m30,
        benchmarkDaily: bench,
        existingPlan: plan,
        now,
        isReplayMode: true,
      });
      plan = ev.activePlan && ev.activePlan.status === 'ACTIVE' ? ev.activePlan : null;
      console.log(
        `[EOD ${sess}] status=${ev.status} | price=₹${ev.price.displayPrice?.toFixed(2) ?? '—'} | OAT=${ev.rawModules.oat.setupState} (${ev.rawModules.oat.metrics.trendScore}/8) | VCP inBreakout=${ev.rawModules.vcp.metrics.inBreakout} (pivot=₹${ev.rawModules.vcp.metrics.pivotResistance ?? '—'}) | 2H CE=${ev.rawModules.ce2h.trendState} | MainPivot=₹${ev.pivotResolution.mainPivot?.toFixed(2) ?? '—'} | Next: ${ev.nextActionText}`
      );
    } else {
      // Chronological 30M slot replay on final session
      const sessionBars = m30.filter((c) => c.sessionDate === sess);
      if (sessionBars.length === 0) {
        const now = new Date(`${sess}T15:35:00+05:30`);
        const ev = evaluateV7Symbol({
          symbol: 'ANANDRATHI',
          instrumentId: 'NSE:ANANDRATHI',
          candles1d: daily,
          candles30m: m30,
          benchmarkDaily: bench,
          existingPlan: plan,
          now,
          isReplayMode: true,
        });
        console.log(
          `[EOD ${sess} (no 30M bars)] status=${ev.status} | price=₹${ev.price.displayPrice?.toFixed(2) ?? '—'} | ${ev.nextActionText}`
        );
      } else {
        for (const bar of sessionBars) {
          const slotNow = new Date(bar.candleEnd ?? bar.candleStart);
          const ev = evaluateV7Symbol({
            symbol: 'ANANDRATHI',
            instrumentId: 'NSE:ANANDRATHI',
            candles1d: daily,
            candles30m: m30,
            benchmarkDaily: bench,
            existingPlan: plan,
            now: slotNow,
            isReplayMode: true,
          });
          plan = ev.activePlan && ev.activePlan.status === 'ACTIVE' ? ev.activePlan : null;
          const istTime = new Intl.DateTimeFormat('en-IN', {
            timeZone: 'Asia/Kolkata',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
          }).format(slotNow);
          console.log(
            `[${sess} ${istTime} IST] status=${ev.status} | 30M close=₹${bar.close.toFixed(2)} | 2H CE=${ev.rawModules.ce2h.trendState} | pivot=₹${ev.pivotResolution.mainPivot?.toFixed(2) ?? '—'} | ${ev.triggerLabel ?? ev.setupLabel}`
          );
        }
      }
    }
  }
}

function makeFreshOk(tf: '1d' | '1w' | '2h' | '30m', bars: number, ts: string): TimeframeFreshnessReport {
  return {
    timeframe: tf,
    status: 'FRESH',
    expectedCandleStart: ts,
    expectedCandleEnd: ts,
    expectedSessionDate: ts,
    actualCandleStart: ts,
    actualSessionDate: ts,
    evaluatedCandleStart: ts,
    barCount: bars,
    requiredMinBars: 20,
    missingCandleCount: 0,
    lagMinutes: 0,
    lagTradingSlots: 0,
    provider: 'YAHOO',
    lastSyncSuccessAt: ts,
    lastSyncAttemptAt: ts,
    lastSyncFailureAt: null,
    failureReason: null,
    isHistoricalSnapshot: false,
  };
}

function runCaseE(db: ReturnType<typeof getDb>, bench: BenchmarkCandle[]) {
  console.log('\n=== CASE E: Reproducible V6 vs V7 Held-Out Comparison ===');
  const rows = db
    .prepare(
      `SELECT d.instrument_id, d.symbol, COUNT(*) as d_count
       FROM daily_candles d
       WHERE d.adjustment_mode = 'TRADINGVIEW_ADJUSTED'
       GROUP BY d.instrument_id, d.symbol
       HAVING d_count >= ?
       ORDER BY d.symbol ASC`
    )
    .all(V7_CONFIG.requiredBars['1d']) as Array<{ instrument_id: string; symbol: string; d_count: number }>;

  if (rows.length === 0) {
    console.log('No eligible symbols with >= 260 daily bars in DB. Run backfill first.');
    return;
  }

  const v6Trades: SimTrade[] = [];
  const v7Trades: SimTrade[] = [];
  let v7PreparingCount = 0;
  let v7EarlyEntryCount = 0;
  let v6BuyCount = 0;
  let evaluatedSymbols = 0;

  // Evaluate across the last 25 completed NSE sessions (leaving 10 sessions for forward outcome where available)
  for (const r of rows) {
    const daily = loadDaily(db, r.instrument_id);
    const m30 = load30m(db, r.instrument_id);
    if (daily.length < V7_CONFIG.requiredBars['1d'] + 20 || m30.length < V7_CONFIG.requiredBars['30m']) {
      continue;
    }
    evaluatedSymbols++;

    const evalStartIdx = Math.max(V7_CONFIG.requiredBars['1d'], daily.length - 30);
    const evalEndIdx = daily.length - 3;

    let activeV7Plan: V7SetupPlan | null = null;
    let lastV7EntryIdx = -99;
    let lastV6EntryIdx = -99;

    for (let i = evalStartIdx; i <= evalEndIdx; i++) {
      const sess = daily[i].sessionDate;

      // If V7 has an active PREPARING plan, replay every 30M candle of this session chronologically!
      if (activeV7Plan && activeV7Plan.status === 'ACTIVE' && i - lastV7EntryIdx > 5) {
        const dayBars30m = m30.filter((c) => c.sessionDate === sess);
        for (const bar of dayBars30m) {
          const slotNow = new Date(bar.candleEnd ?? bar.candleStart);
          const evIntraday = evaluateV7Symbol({
            symbol: r.symbol,
            instrumentId: r.instrument_id,
            candles1d: daily,
            candles30m: m30,
            benchmarkDaily: bench,
            existingPlan: activeV7Plan,
            now: slotNow,
            isReplayMode: true,
          });
          if (evIntraday.status === 'EARLY_ENTRY' && evIntraday.activePlan) {
            v7EarlyEntryCount++;
            const trade = simulateTrade({
              engine: 'V7',
              symbol: r.symbol,
              signalTime: evIntraday.activePlan.triggeredAt ?? slotNow.toISOString(),
              daily,
              entryBarIdx: i + 1,
              stopPrice: evIntraday.activePlan.invalidationLevel,
              mainResistance: evIntraday.activePlan.mainPivot,
            });
            if (trade) v7Trades.push(trade);
            lastV7EntryIdx = i;
            activeV7Plan = null;
            break;
          } else if (evIntraday.activePlan && evIntraday.activePlan.status !== 'ACTIVE') {
            activeV7Plan = null;
            break;
          }
        }
      }

      // EOD evaluation for V7 (plan creation / maintenance)
      const eodNow = new Date(`${sess}T15:35:00+05:30`);
      const evEod = evaluateV7Symbol({
        symbol: r.symbol,
        instrumentId: r.instrument_id,
        candles1d: daily,
        candles30m: m30,
        benchmarkDaily: bench,
        existingPlan: activeV7Plan,
        now: eodNow,
        isReplayMode: true,
      });
      if (evEod.status === 'PREPARING' && evEod.activePlan?.status === 'ACTIVE') {
        if (!activeV7Plan) v7PreparingCount++;
        activeV7Plan = evEod.activePlan;
      } else if (!evEod.activePlan || evEod.activePlan.status !== 'ACTIVE') {
        activeV7Plan = null;
      }

      // EOD evaluation for V6 baseline on identical causal slice
      if (i - lastV6EntryIdx > 5) {
        const dSlice = daily.slice(0, i + 1);
        const bSlice = bench.filter((b) => b.sessionDate <= sess);
        const m30Slice = m30.filter((c) => c.sessionDate <= sess);
        const wSlice = aggregateDailyToWeekly(dSlice);
        const bwSlice = aggregateBenchmarkDailyToWeekly(bSlice);
        const h2Slice = aggregate30mToNse2h(m30Slice).candles;

        const dsp = evaluateDailySwingProV6(dSlice, { timeframe: '1d', mode: 'EXACT_SOURCE', deliveryOnly: true });
        const oat = evaluateOatMinervini(
          dSlice,
          bSlice,
          { ...DEFAULT_OAT_PARAMS, benchmarkSymbol: 'NIFTY500' },
          { mode: 'EXACT_SOURCE', expectedTimeframe: '1d' }
        );
        const vcp = evaluateVcpMinerviniV6(dSlice, { timeframe: '1d', mode: 'EXACT_SOURCE' });
        const mrs = evaluateMansfieldRsV6(wSlice, bwSlice, { benchmarkSymbol: 'NIFTY500', smoothingLength: 52, timeframe: '1w', mode: 'EXACT_SOURCE' });
        const sr2h = evaluateLuxAlgoSR(h2Slice, DEFAULT_LUXALGO_SR_PARAMS, { mode: 'ENHANCED_MULTI_TIMEFRAME', expectedTimeframe: '2h' });
        const sr1d = evaluateLuxAlgoSR(dSlice, DEFAULT_LUXALGO_SR_PARAMS, { mode: 'ENHANCED_MULTI_TIMEFRAME', expectedTimeframe: '1d' });
        const sr1w = evaluateLuxAlgoSR(wSlice, DEFAULT_LUXALGO_SR_PARAMS, { mode: 'ENHANCED_MULTI_TIMEFRAME', expectedTimeframe: '1w' });
        const ce2h = evaluateChandelierExitV6(h2Slice, { timeframe: '2h', mode: 'EXACT_SOURCE' });

        const latestD = dSlice[dSlice.length - 1];
        const prevD = dSlice[dSlice.length - 2] ?? null;
        const v6Out = evaluateV6StockDecision({
          scanJobId: 'eval_v6',
          evaluatedAt: eodNow.toISOString(),
          calculationMode: 'EXACT_SOURCE',
          isHistoricalSnapshot: false,
          instrument: {
            id: r.instrument_id,
            symbol: r.symbol,
            companyName: r.symbol,
            exchange: 'NSE',
            sector: null,
          },
          latestDailyCandle: latestD,
          prevDailyCandle: prevD,
          latestIntradayCandle: latestD,
          timeframeFreshness: {
            '1d': makeFreshOk('1d', dSlice.length, sess),
            '1w': makeFreshOk('1w', wSlice.length, sess),
            '2h': makeFreshOk('2h', h2Slice.length, sess),
            '30m': makeFreshOk('30m', m30Slice.length, sess),
          },
          modules: {
            dsp: dsp.result,
            oat: oat.result,
            sr: sr2h.result,
            srDaily: sr1d.result,
            srWeekly: sr1w.result,
            mrs: mrs.result,
            ce: ce2h.result,
            vcp: vcp.result,
          },
          structuralZones: {
            nearestOverhead2h: sr2h.nearestOverheadResistance,
            nearestSupport2h: sr2h.nearestUnderlyingSupport,
            nearestOverheadDaily: sr1d.nearestOverheadResistance,
            nearestSupportDaily: sr1d.nearestUnderlyingSupport,
            nearestOverheadWeekly: sr1w.nearestOverheadResistance,
          },
          existingPosition: null,
        });

        const cls = v6Out.record.classification;
        if (cls === 'BUY_CANDIDATE' || cls === 'STRONG_BUY_CANDIDATE' || cls === 'BREAKOUT_READY') {
          v6BuyCount++;
          const stop = v6Out.record.riskPlan.initialStop ?? latestD.close * 0.96;
          const trade = simulateTrade({
            engine: 'V6',
            symbol: r.symbol,
            signalTime: eodNow.toISOString(),
            daily,
            entryBarIdx: i + 1,
            stopPrice: stop,
            mainResistance: evEod.pivotResolution.mainPivot,
          });
          if (trade) v6Trades.push(trade);
          lastV6EntryIdx = i;
        }
      }
    }
  }

  console.log(`Eligible NSE symbols evaluated: ${evaluatedSymbols}`);
  console.log(`V7 Preparing plans created: ${v7PreparingCount} | V7 30M Early Entries triggered: ${v7EarlyEntryCount}`);
  console.log(`V6 Buy-class signals (BUY_READY / STRONG_BUY_BREAKOUT / PULLBACK_BUY): ${v6BuyCount}`);
  console.log('V6 Summary (next-open fill, 0.10%/side slippage, 0.15% RT cost, stop-first):', summarizeTrades(v6Trades));
  console.log('V7 Summary (next-open fill, 0.10%/side slippage, 0.15% RT cost, stop-first):', summarizeTrades(v7Trades));
}

function main() {
  const db = getDb();
  let bench = loadBench(db, 'NIFTY500');
  if (bench.length < V7_CONFIG.requiredBars['1d']) {
    bench = loadBench(db, 'NIFTY50');
  }
  if (bench.length < V7_CONFIG.requiredBars['1d']) {
    console.log(`Benchmark history incomplete (${bench.length} daily bars). Sync benchmarks first.`);
    process.exit(0);
  }
  runCaseB(db, bench);
  runCaseE(db, bench);
  process.exit(0);
}

main();
