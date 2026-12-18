/**
 * MarketLens V7.1 — Reproducible Causal Evaluation & Replay Harness (`npm run eval:v7`).
 *
 * Supports CLI arguments:
 *   --symbol <SYM>         Symbol to replay (default: ANANDRATHI)
 *   --from <YYYY-MM-DD>    Start session date (inclusive)
 *   --to <YYYY-MM-DD>      End session date (inclusive)
 *   --as-of <ISO>          Single point-in-time causal evaluation timestamp
 *   --anandrathi-dated     Verify exact NSE:ANANDRATHI 2026-12-14..2026-12-17 dated replay
 *   --skip-case-e          Skip multi-symbol V6 vs V7 walk-forward comparison
 *   --json                 Emit structured JSON output
 *
 * Strict guarantees:
 *   - Common injected `now` clock passed to daily, weekly, benchmark, 2H aggregation, and V7 evaluator.
 *   - Strictly causal slicing: future candles after `now` are never visible.
 *   - `isReplayMode: true` everywhere: zero live alert emission.
 *   - Zero synthetic fabrication: if real historical bars for dated verification are unavailable,
 *     reports `UNVERIFIED` honestly with exact missing dates.
 */

import { fileURLToPath } from 'url';
import path from 'path';
import { getDb } from '../server/database/db.ts';
import type { BenchmarkCandle, DailyCandle, MarketCandle } from '../server/types.ts';
import { V7_CONFIG } from '../server/quant/v7/config.ts';
import { evaluateV7Symbol } from '../server/quant/v7/evaluator.ts';
import type { V7SetupPlan, V7Status } from '../server/quant/v7/types.ts';
import { evaluateV6StockDecision } from '../server/quant/v6/decisionEngine.ts';
import {
  aggregate30mToNse2h,
  aggregateBenchmarkDailyToWeekly,
  aggregateDailyToWeekly,
} from '../server/quant/sessionMTF.ts';
import { DEFAULT_OAT_PARAMS, evaluateOatMinervini } from '../server/quant/indicators/oatMinervini.ts';
import { DEFAULT_LUXALGO_SR_PARAMS, evaluateLuxAlgoSR } from '../server/quant/indicators/luxalgoSR.ts';
import {
  evaluateChandelierExitV6,
  evaluateDailySwingProV6,
  evaluateMansfieldRsV6,
  evaluateVcpMinerviniV6,
} from '../server/quant/indicators/v6Adapters.ts';
import type { TimeframeFreshnessReport } from '../server/validation/freshness.ts';

export const ANANDRATHI_DATED_SESSIONS = [
  '2026-12-14',
  '2026-12-15',
  '2026-12-16',
  '2026-12-17',
] as const;

export interface EvalCliOptions {
  symbol: string;
  from: string | null;
  to: string | null;
  asOf: string | null;
  anandrathiDated: boolean;
  skipCaseE: boolean;
  json: boolean;
}

export function parseEvalCliArgs(argv: string[]): EvalCliOptions {
  const opts: EvalCliOptions = {
    symbol: 'ANANDRATHI',
    from: null,
    to: null,
    asOf: null,
    anandrathiDated: false,
    skipCaseE: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--symbol' && argv[i + 1]) {
      opts.symbol = argv[++i].trim().toUpperCase().replace(/^NSE:/, '');
    } else if (arg === '--from' && argv[i + 1]) {
      opts.from = argv[++i].trim();
    } else if (arg === '--to' && argv[i + 1]) {
      opts.to = argv[++i].trim();
    } else if (arg === '--as-of' && argv[i + 1]) {
      opts.asOf = argv[++i].trim();
    } else if (arg === '--anandrathi-dated') {
      opts.anandrathiDated = true;
    } else if (arg === '--skip-case-e') {
      opts.skipCaseE = true;
    } else if (arg === '--json') {
      opts.json = true;
    }
  }

  return opts;
}

export interface ReplayStepRecord {
  timestamp: string;
  sessionDate: string;
  phase: 'EOD' | 'INTRADAY_30M' | 'AS_OF';
  status: V7Status;
  displayPrice: number | null;
  mainPivot: number | null;
  triggerPrice: number | null;
  invalidationLevel: number | null;
  maxAllowedEntryPrice: number | null;
  riskValid: boolean;
  riskRatio: number | null;
  ce2hTrend: string;
  oatState: string;
  vcpInBreakout: boolean;
  alertCandidatesCount: number;
  setupLabel: string;
  triggerLabel: string | null;
  nextActionText: string;
}

export interface DatedReplayReport {
  symbol: string;
  instrumentId: string;
  mode: 'ANANDRATHI_DATED' | 'DATE_RANGE' | 'AS_OF';
  verificationStatus: 'VERIFIED' | 'UNVERIFIED';
  unverifiedReason: string | null;
  requiredSessions: string[];
  presentDailySessions: string[];
  missingDailySessions: string[];
  finalSession30mBarCount: number;
  dailyBarCount: number;
  availableDailyRange: { first: string | null; last: string | null };
  available30mRange: { first: string | null; last: string | null };
  liveAlertsEmitted: number;
  steps: ReplayStepRecord[];
}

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

/**
 * Pure, strictly causal single-symbol replay over provided real bars.
 * Never fabricates missing candles and never emits live entry alerts.
 */
export function runCausalSymbolReplay(args: {
  symbol: string;
  instrumentId: string;
  daily: DailyCandle[];
  m30: MarketCandle[];
  bench: BenchmarkCandle[];
  requiredSessions?: readonly string[];
  from?: string | null;
  to?: string | null;
  asOf?: string | null;
  requireFinalSession30m?: boolean;
}): DatedReplayReport {
  const { symbol, instrumentId, daily, m30, bench } = args;
  const availableDailyRange = {
    first: daily[0]?.sessionDate ?? null,
    last: daily[daily.length - 1]?.sessionDate ?? null,
  };
  const available30mRange = {
    first: m30[0]?.sessionDate ?? null,
    last: m30[m30.length - 1]?.sessionDate ?? null,
  };

  if (args.asOf) {
    const asOfDate = new Date(args.asOf);
    if (!Number.isFinite(asOfDate.getTime())) {
      return {
        symbol,
        instrumentId,
        mode: 'AS_OF',
        verificationStatus: 'UNVERIFIED',
        unverifiedReason: `Invalid --as-of timestamp: ${args.asOf}`,
        requiredSessions: [],
        presentDailySessions: [],
        missingDailySessions: [],
        finalSession30mBarCount: 0,
        dailyBarCount: daily.length,
        availableDailyRange,
        available30mRange,
        liveAlertsEmitted: 0,
        steps: [],
      };
    }

    const ev = evaluateV7Symbol({
      symbol,
      instrumentId,
      candles1d: daily,
      candles30m: m30,
      benchmarkDaily: bench,
      existingPlan: null,
      now: asOfDate,
      isReplayMode: true,
    });

    return {
      symbol,
      instrumentId,
      mode: 'AS_OF',
      verificationStatus: daily.length >= V7_CONFIG.requiredBars['1d'] ? 'VERIFIED' : 'UNVERIFIED',
      unverifiedReason:
        daily.length >= V7_CONFIG.requiredBars['1d']
          ? null
          : `Insufficient daily history (${daily.length} < ${V7_CONFIG.requiredBars['1d']}).`,
      requiredSessions: [],
      presentDailySessions: availableDailyRange.last ? [availableDailyRange.last] : [],
      missingDailySessions: [],
      finalSession30mBarCount: m30.length,
      dailyBarCount: daily.length,
      availableDailyRange,
      available30mRange,
      liveAlertsEmitted: ev.alertCandidates.length,
      steps: [
        {
          timestamp: asOfDate.toISOString(),
          sessionDate: asOfDate.toISOString().slice(0, 10),
          phase: 'AS_OF',
          status: ev.status,
          displayPrice: ev.price.displayPrice,
          mainPivot: ev.pivotResolution.mainPivot,
          triggerPrice: ev.activePlan?.nextTriggerLevel ?? ev.risk.nextTrigger,
          invalidationLevel: ev.activePlan?.invalidationLevel ?? ev.risk.invalidationLevel,
          maxAllowedEntryPrice: ev.risk.maxAllowedEntryPrice ?? null,
          riskValid: ev.risk.riskValid,
          riskRatio: ev.risk.rewardToRisk,
          ce2hTrend: ev.rawModules.ce2h.trendState ?? 'UNAVAILABLE',
          oatState: ev.rawModules.oat.setupState ?? 'UNAVAILABLE',
          vcpInBreakout: Boolean(ev.rawModules.vcp.metrics.inBreakout),
          alertCandidatesCount: ev.alertCandidates.length,
          setupLabel: ev.setupLabel,
          triggerLabel: ev.triggerLabel,
          nextActionText: ev.nextActionText,
        },
      ],
    };
  }

  const dailyDateSet = new Set(daily.map((c) => c.sessionDate));
  const mode: DatedReplayReport['mode'] = args.requiredSessions ? 'ANANDRATHI_DATED' : 'DATE_RANGE';

  let sessions: string[];
  if (args.requiredSessions && args.requiredSessions.length > 0) {
    sessions = [...args.requiredSessions];
  } else if (args.from || args.to) {
    sessions = daily
      .map((c) => c.sessionDate)
      .filter((d) => (!args.from || d >= args.from) && (!args.to || d <= args.to));
  } else {
    sessions = daily.slice(-4).map((c) => c.sessionDate);
  }

  const presentDailySessions = sessions.filter((s) => dailyDateSet.has(s));
  const missingDailySessions = sessions.filter((s) => !dailyDateSet.has(s));
  const finalSession = sessions[sessions.length - 1] ?? null;
  const finalSession30mBars = finalSession
    ? m30.filter((c) => c.sessionDate === finalSession).sort((a, b) => a.candleStart.localeCompare(b.candleStart))
    : [];

  if (daily.length < V7_CONFIG.requiredBars['1d']) {
    return {
      symbol,
      instrumentId,
      mode,
      verificationStatus: 'UNVERIFIED',
      unverifiedReason: `${instrumentId} has only ${daily.length} daily bars (< required ${V7_CONFIG.requiredBars['1d']}). Real historical data must be synced first; no candles were fabricated.`,
      requiredSessions: sessions,
      presentDailySessions,
      missingDailySessions,
      finalSession30mBarCount: finalSession30mBars.length,
      dailyBarCount: daily.length,
      availableDailyRange,
      available30mRange,
      liveAlertsEmitted: 0,
      steps: [],
    };
  }

  if (missingDailySessions.length > 0) {
    return {
      symbol,
      instrumentId,
      mode,
      verificationStatus: 'UNVERIFIED',
      unverifiedReason: `Missing real daily bars for required session(s): ${missingDailySessions.join(', ')} (available daily range: ${availableDailyRange.first ?? 'none'}..${availableDailyRange.last ?? 'none'}). No candles were fabricated.`,
      requiredSessions: sessions,
      presentDailySessions,
      missingDailySessions,
      finalSession30mBarCount: finalSession30mBars.length,
      dailyBarCount: daily.length,
      availableDailyRange,
      available30mRange,
      liveAlertsEmitted: 0,
      steps: [],
    };
  }

  if (args.requireFinalSession30m && finalSession && finalSession30mBars.length === 0) {
    return {
      symbol,
      instrumentId,
      mode,
      verificationStatus: 'UNVERIFIED',
      unverifiedReason: `Missing real 30M intraday bars for final session ${finalSession} (available 30M range: ${available30mRange.first ?? 'none'}..${available30mRange.last ?? 'none'}). No candles were fabricated.`,
      requiredSessions: sessions,
      presentDailySessions,
      missingDailySessions,
      finalSession30mBarCount: 0,
      dailyBarCount: daily.length,
      availableDailyRange,
      available30mRange,
      liveAlertsEmitted: 0,
      steps: [],
    };
  }

  let plan: V7SetupPlan | null = null;
  let liveAlertsEmitted = 0;
  const steps: ReplayStepRecord[] = [];

  for (let idx = 0; idx < sessions.length; idx++) {
    const sess = sessions[idx];
    const isFinalSession = idx === sessions.length - 1;

    if (!isFinalSession) {
      const now = new Date(`${sess}T15:35:00+05:30`);
      const ev = evaluateV7Symbol({
        symbol,
        instrumentId,
        candles1d: daily,
        candles30m: m30,
        benchmarkDaily: bench,
        existingPlan: plan,
        now,
        isReplayMode: true,
      });
      liveAlertsEmitted += ev.alertCandidates.length;
      plan = ev.activePlan && ev.activePlan.status === 'ACTIVE' ? ev.activePlan : null;
      steps.push({
        timestamp: now.toISOString(),
        sessionDate: sess,
        phase: 'EOD',
        status: ev.status,
        displayPrice: ev.price.displayPrice,
        mainPivot: ev.pivotResolution.mainPivot,
        triggerPrice: ev.activePlan?.nextTriggerLevel ?? ev.risk.nextTrigger,
        invalidationLevel: ev.activePlan?.invalidationLevel ?? ev.risk.invalidationLevel,
        maxAllowedEntryPrice: ev.risk.maxAllowedEntryPrice ?? null,
        riskValid: ev.risk.riskValid,
        riskRatio: ev.risk.rewardToRisk,
        ce2hTrend: ev.rawModules.ce2h.trendState ?? 'UNAVAILABLE',
        oatState: ev.rawModules.oat.setupState ?? 'UNAVAILABLE',
        vcpInBreakout: Boolean(ev.rawModules.vcp.metrics.inBreakout),
        alertCandidatesCount: ev.alertCandidates.length,
        setupLabel: ev.setupLabel,
        triggerLabel: ev.triggerLabel,
        nextActionText: ev.nextActionText,
      });
    } else if (finalSession30mBars.length > 0) {
      for (const bar of finalSession30mBars) {
        const slotNow = new Date(bar.candleEnd ?? bar.candleStart);
        const ev = evaluateV7Symbol({
          symbol,
          instrumentId,
          candles1d: daily,
          candles30m: m30,
          benchmarkDaily: bench,
          existingPlan: plan,
          now: slotNow,
          isReplayMode: true,
        });
        liveAlertsEmitted += ev.alertCandidates.length;
        plan = ev.activePlan && ev.activePlan.status === 'ACTIVE' ? ev.activePlan : null;
        steps.push({
          timestamp: slotNow.toISOString(),
          sessionDate: sess,
          phase: 'INTRADAY_30M',
          status: ev.status,
          displayPrice: bar.close,
          mainPivot: ev.pivotResolution.mainPivot,
          triggerPrice: ev.activePlan?.nextTriggerLevel ?? ev.risk.nextTrigger,
          invalidationLevel: ev.activePlan?.invalidationLevel ?? ev.risk.invalidationLevel,
          maxAllowedEntryPrice: ev.risk.maxAllowedEntryPrice ?? null,
          riskValid: ev.risk.riskValid,
          riskRatio: ev.risk.rewardToRisk,
          ce2hTrend: ev.rawModules.ce2h.trendState ?? 'UNAVAILABLE',
          oatState: ev.rawModules.oat.setupState ?? 'UNAVAILABLE',
          vcpInBreakout: Boolean(ev.rawModules.vcp.metrics.inBreakout),
          alertCandidatesCount: ev.alertCandidates.length,
          setupLabel: ev.setupLabel,
          triggerLabel: ev.triggerLabel,
          nextActionText: ev.nextActionText,
        });
      }
    } else {
      const now = new Date(`${sess}T15:35:00+05:30`);
      const ev = evaluateV7Symbol({
        symbol,
        instrumentId,
        candles1d: daily,
        candles30m: m30,
        benchmarkDaily: bench,
        existingPlan: plan,
        now,
        isReplayMode: true,
      });
      liveAlertsEmitted += ev.alertCandidates.length;
      steps.push({
        timestamp: now.toISOString(),
        sessionDate: sess,
        phase: 'EOD',
        status: ev.status,
        displayPrice: ev.price.displayPrice,
        mainPivot: ev.pivotResolution.mainPivot,
        triggerPrice: ev.activePlan?.nextTriggerLevel ?? ev.risk.nextTrigger,
        invalidationLevel: ev.activePlan?.invalidationLevel ?? ev.risk.invalidationLevel,
        maxAllowedEntryPrice: ev.risk.maxAllowedEntryPrice ?? null,
        riskValid: ev.risk.riskValid,
        riskRatio: ev.risk.rewardToRisk,
        ce2hTrend: ev.rawModules.ce2h.trendState ?? 'UNAVAILABLE',
        oatState: ev.rawModules.oat.setupState ?? 'UNAVAILABLE',
        vcpInBreakout: Boolean(ev.rawModules.vcp.metrics.inBreakout),
        alertCandidatesCount: ev.alertCandidates.length,
        setupLabel: ev.setupLabel,
        triggerLabel: ev.triggerLabel,
        nextActionText: ev.nextActionText,
      });
    }
  }

  return {
    symbol,
    instrumentId,
    mode,
    verificationStatus: 'VERIFIED',
    unverifiedReason: null,
    requiredSessions: sessions,
    presentDailySessions,
    missingDailySessions: [],
    finalSession30mBarCount: finalSession30mBars.length,
    dailyBarCount: daily.length,
    availableDailyRange,
    available30mRange,
    liveAlertsEmitted,
    steps,
  };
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
    return {
      evaluatedSymbols: 0,
      v7PreparingCount: 0,
      v7EarlyEntryCount: 0,
      v6BuyCount: 0,
      v6Summary: summarizeTrades([]),
      v7Summary: summarizeTrades([]),
      note: 'No eligible symbols with >= 260 daily bars in DB. Run backfill first.',
    };
  }

  const v6Trades: SimTrade[] = [];
  const v7Trades: SimTrade[] = [];
  let v7PreparingCount = 0;
  let v7EarlyEntryCount = 0;
  let v6BuyCount = 0;
  let evaluatedSymbols = 0;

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

      // EOD evaluation with strictly causal injected clock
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

      // EOD evaluation for V6 baseline on identical causal slice with injected clock
      if (i - lastV6EntryIdx > 5) {
        const dSlice = daily.slice(0, i + 1);
        const bSlice = bench.filter((b) => b.sessionDate <= sess);
        const m30Slice = m30.filter((c) => c.sessionDate <= sess);
        const wSlice = aggregateDailyToWeekly(dSlice, { now: eodNow });
        const bwSlice = aggregateBenchmarkDailyToWeekly(bSlice, { now: eodNow });
        const h2Slice = aggregate30mToNse2h(m30Slice, { nowMs: eodNow.getTime() }).candles;

        const dsp = evaluateDailySwingProV6(dSlice, { timeframe: '1d', mode: 'EXACT_SOURCE', deliveryOnly: true });
        const oat = evaluateOatMinervini(
          dSlice,
          bSlice,
          { ...DEFAULT_OAT_PARAMS, benchmarkSymbol: 'NIFTY500' },
          { mode: 'EXACT_SOURCE', expectedTimeframe: '1d' }
        );
        const vcp = evaluateVcpMinerviniV6(dSlice, { timeframe: '1d', mode: 'EXACT_SOURCE' });
        const mrs = evaluateMansfieldRsV6(wSlice, bwSlice, {
          benchmarkSymbol: 'NIFTY500',
          smoothingLength: 52,
          timeframe: '1w',
          mode: 'EXACT_SOURCE',
        });
        const sr2h = evaluateLuxAlgoSR(h2Slice, DEFAULT_LUXALGO_SR_PARAMS, {
          mode: 'ENHANCED_MULTI_TIMEFRAME',
          expectedTimeframe: '2h',
        });
        const sr1d = evaluateLuxAlgoSR(dSlice, DEFAULT_LUXALGO_SR_PARAMS, {
          mode: 'ENHANCED_MULTI_TIMEFRAME',
          expectedTimeframe: '1d',
        });
        const sr1w = evaluateLuxAlgoSR(wSlice, DEFAULT_LUXALGO_SR_PARAMS, {
          mode: 'ENHANCED_MULTI_TIMEFRAME',
          expectedTimeframe: '1w',
        });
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

  return {
    evaluatedSymbols,
    v7PreparingCount,
    v7EarlyEntryCount,
    v6BuyCount,
    v6Summary: summarizeTrades(v6Trades),
    v7Summary: summarizeTrades(v7Trades),
    note: null,
  };
}

function formatReplayText(report: DatedReplayReport): string {
  const lines: string[] = [];
  lines.push(`\n=== CAUSAL REPLAY (${report.mode}): ${report.instrumentId} ===`);
  lines.push(
    `Verification Status: ${report.verificationStatus} | Daily bars: ${report.dailyBarCount} (${report.availableDailyRange.first ?? 'none'}..${report.availableDailyRange.last ?? 'none'}) | 30M range: ${report.available30mRange.first ?? 'none'}..${report.available30mRange.last ?? 'none'} | Live alerts emitted: ${report.liveAlertsEmitted}`
  );
  if (report.unverifiedReason) {
    lines.push(`Reason: ${report.unverifiedReason}`);
    return lines.join('\n');
  }
  for (const s of report.steps) {
    lines.push(
      `[${s.phase} ${s.timestamp}] status=${s.status} | price=₹${s.displayPrice?.toFixed(2) ?? '—'} | pivot=₹${s.mainPivot?.toFixed(2) ?? '—'} | trigger=₹${s.triggerPrice?.toFixed(2) ?? '—'} | maxEntry=₹${s.maxAllowedEntryPrice?.toFixed(2) ?? '—'} | riskValid=${s.riskValid} (RR=${s.riskRatio?.toFixed(2) ?? '—'}) | 2H CE=${s.ce2hTrend} | OAT=${s.oatState} | ${s.triggerLabel ?? s.setupLabel}`
    );
  }
  return lines.join('\n');
}

function main() {
  const opts = parseEvalCliArgs(process.argv.slice(2));
  const db = getDb();
  let bench = loadBench(db, 'NIFTY500');
  if (bench.length < V7_CONFIG.requiredBars['1d']) {
    bench = loadBench(db, 'NIFTY50');
  }

  const symbol = opts.anandrathiDated ? 'ANANDRATHI' : opts.symbol;
  const instrumentId = `NSE:${symbol}`;
  const daily = loadDaily(db, instrumentId);
  const m30 = load30m(db, instrumentId);

  const replayReport = runCausalSymbolReplay({
    symbol,
    instrumentId,
    daily,
    m30,
    bench,
    requiredSessions: opts.anandrathiDated ? ANANDRATHI_DATED_SESSIONS : undefined,
    from: opts.from,
    to: opts.to,
    asOf: opts.asOf,
    requireFinalSession30m: opts.anandrathiDated,
  });

  const caseE = opts.skipCaseE
    ? null
    : bench.length < V7_CONFIG.requiredBars['1d']
      ? {
          evaluatedSymbols: 0,
          v7PreparingCount: 0,
          v7EarlyEntryCount: 0,
          v6BuyCount: 0,
          v6Summary: summarizeTrades([]),
          v7Summary: summarizeTrades([]),
          note: `Benchmark history incomplete (${bench.length} daily bars). Sync benchmarks first.`,
        }
      : runCaseE(db, bench);

  if (opts.json) {
    console.log(JSON.stringify({ options: opts, replay: replayReport, caseE }, null, 2));
  } else {
    console.log(formatReplayText(replayReport));
    if (caseE) {
      console.log('\n=== CASE E: Reproducible V6 vs V7 Held-Out Comparison ===');
      if (caseE.note) {
        console.log(caseE.note);
      } else {
        console.log(`Eligible NSE symbols evaluated: ${caseE.evaluatedSymbols}`);
        console.log(
          `V7 Preparing plans created: ${caseE.v7PreparingCount} | V7 30M Early Entries triggered: ${caseE.v7EarlyEntryCount}`
        );
        console.log(`V6 Buy-class signals: ${caseE.v6BuyCount}`);
        console.log('V6 Summary:', caseE.v6Summary);
        console.log('V7 Summary:', caseE.v7Summary);
      }
    }
  }
  process.exit(0);
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  main();
}
