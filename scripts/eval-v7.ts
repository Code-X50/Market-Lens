/**
 * MarketLens V7.2 — Reproducible Causal Evaluation & Replay Harness (`npm run eval:v7`).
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
 * Strict V7.2 guarantees:
 *   - Common injected `now` clock passed to daily, weekly, benchmark, 2H aggregation, and V7 evaluator.
 *   - Finalized bars only (`isFinal !== false`); strictly causal slicing (future-row invariant).
 *   - Preserves triggered & terminal plan history and immutable events across consecutive bars.
 *   - `isReplayMode: true` everywhere: zero live alert emission.
 *   - Preserves original structural stop verbatim (never widens stops to 4%).
 *   - Executable fills strictly require a bar opening at/after `signalTime + publicationDelayMs + deliveryLatencyMs`;
 *     never fills on an already-elapsed bar open; reports next-day-open separately.
 *   - Explicitly models gaps, ambiguous stop/target bars, fees, slippage, and unresolved trades.
 *   - Zero synthetic fabrication: missing historical bars report `UNVERIFIED` with exact missing dates.
 */

import { fileURLToPath } from 'url';
import path from 'path';
import { addNseTradingDays, getSession30mSlotsForDate, isDailyCandleFinalAt } from '../server/jobs/calendar.ts';
import { getDb } from '../server/database/db.ts';
import type { BenchmarkCandle, DailyCandle, MarketCandle } from '../server/types.ts';
import { V7_CONFIG } from '../server/quant/v7/config.ts';
import { evaluateV7Symbol } from '../server/quant/v7/evaluator.ts';
import type { V7ImmutableEvent, V7SetupPlan, V7Status } from '../server/quant/v7/types.ts';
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

export const DEFAULT_PUBLICATION_DELAY_MS = 120_000; // 2m candle publication delay
export const DEFAULT_DELIVERY_LATENCY_MS = 5_000; // 5s alert dispatch/read latency
export const SLIPPAGE_SIDE = 0.001; // 0.10% per side
export const ROUND_TRIP_COST = 0.0015; // 0.15% round-trip brokerage/taxes/fees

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
  planStatus: string | null;
  armingTime: string | null;
  firstCrossingBar: string | null;
  firstCrossingOutcome: string | null;
  blockers: string[];
}

export interface ReplayDiagnosticsSummary {
  earliestWatchTime: string | null;
  armingTime: string | null;
  firstCrossingTime: string | null;
  firstCrossingOutcome: string | null;
  breakoutTime: string | null;
  blockers: string[];
  riskSummary: {
    latestRiskValid: boolean;
    latestRewardToRisk: number | null;
    latestRiskPct: number | null;
    latestTrigger: number | null;
    latestStop: number | null;
    latestPivot: number | null;
  };
  simulatedAlertsCount: number;
  planHistoryCount: number;
  missingRealBarsNote: string | null;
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
  diagnostics: ReplayDiagnosticsSummary;
  steps: ReplayStepRecord[];
}

export interface ExecutableFillResolution {
  signalTime: string;
  executableAfterIso: string;
  intradayFillStatus: 'EXECUTABLE_INTRADAY' | 'EXECUTION_UNAVAILABLE';
  intradayFillBarStart: string | null;
  intradayRawFillPrice: number | null;
  nextDayOpenSession: string | null;
  nextDayOpenRawPrice: number | null;
  nextDayOpenBarIdx: number | null;
}

export type ReplayFillStatus =
  | 'FILLED'
  | 'EXECUTION_UNAVAILABLE'
  | 'INVALIDATED_BY_GAP'
  | 'INVALID_STOP';

export type ReplayExitReason =
  | 'STOP_LOSS'
  | 'GAP_STOP_LOSS'
  | 'TARGET_2R'
  | 'GAP_TARGET'
  | 'AMBIGUOUS_STOP_FIRST'
  | 'TIME_EXIT'
  | 'UNRESOLVED_OPEN'
  | 'NOT_FILLED';

export interface SimTrade {
  engine: 'V6' | 'V7';
  symbol: string;
  signalTime: string;
  fillStatus: ReplayFillStatus;
  fillMode: 'INTRADAY_EXECUTABLE' | 'NEXT_DAY_OPEN';
  entryDate: string | null;
  entryTimestamp: string | null;
  entryPrice: number | null;
  stopPrice: number;
  targetPrice: number | null;
  exitDate: string | null;
  exitPrice: number | null;
  exitReason: ReplayExitReason;
  resolved: boolean;
  ambiguousBar: boolean;
  netReturnPct: number | null;
  rMultiple: number | null;
  netRMultiple: number | null;
  enteredBeforeResistance: boolean;
}

function loadBench(db: ReturnType<typeof getDb>, symbol: string): BenchmarkCandle[] {
  const rows = db
    .prepare(
      `SELECT symbol, exchange, session_date, open, high, low, close, volume, source, is_final, fetched_at
       FROM benchmark_candles WHERE symbol = ? AND is_final = 1 ORDER BY session_date ASC`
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
       WHERE instrument_id = ? AND adjustment_mode = 'TRADINGVIEW_ADJUSTED' AND is_final = 1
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
       WHERE instrument_id = ? AND timeframe = '30m' AND adjustment_mode = 'TRADINGVIEW_ADJUSTED' AND is_final = 1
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

function upsertPlanHistory(history: V7SetupPlan[], plan: V7SetupPlan | null | undefined): V7SetupPlan[] {
  if (!plan) return history;
  const idx = history.findIndex((p) => p.id === plan.id);
  if (idx === -1) return [...history, plan];
  const next = [...history];
  next[idx] = plan;
  return next;
}

function upsertEventsHistory(
  history: V7ImmutableEvent[],
  events: V7ImmutableEvent[] | undefined
): V7ImmutableEvent[] {
  if (!events || events.length === 0) return history;
  const seen = new Set(history.map((e) => e.eventKey));
  const next = [...history];
  for (const ev of events) {
    if (!seen.has(ev.eventKey)) {
      seen.add(ev.eventKey);
      next.push(ev);
    }
  }
  return next;
}

function emptyDiagnostics(missingRealBarsNote: string | null = null): ReplayDiagnosticsSummary {
  return {
    earliestWatchTime: null,
    armingTime: null,
    firstCrossingTime: null,
    firstCrossingOutcome: null,
    breakoutTime: null,
    blockers: [],
    riskSummary: {
      latestRiskValid: false,
      latestRewardToRisk: null,
      latestRiskPct: null,
      latestTrigger: null,
      latestStop: null,
      latestPivot: null,
    },
    simulatedAlertsCount: 0,
    planHistoryCount: 0,
    missingRealBarsNote,
  };
}

/**
 * Resolves the first executable observation strictly at/after
 * `signalTime + publicationDelayMs + deliveryLatencyMs`.
 *
 * Guarantees:
 * - Never fills on an already-elapsed bar open (`candleStart < executableAfterMs`).
 * - Ignores non-final bars (`isFinal === false`).
 * - Returns `EXECUTION_UNAVAILABLE` if no subsequent same-session 30M bar exists.
 * - Reports the next trading session's daily open separately (`nextDayOpen*`).
 */
export function resolveExecutableReplayFill(args: {
  signalTime: string;
  m30: MarketCandle[];
  daily: DailyCandle[];
  publicationDelayMs?: number;
  deliveryLatencyMs?: number;
}): ExecutableFillResolution {
  const signalMs = Date.parse(args.signalTime);
  const pubDelay = Math.max(0, args.publicationDelayMs ?? DEFAULT_PUBLICATION_DELAY_MS);
  const delivDelay = Math.max(0, args.deliveryLatencyMs ?? DEFAULT_DELIVERY_LATENCY_MS);
  const executableAfterMs = signalMs + pubDelay + delivDelay;
  const executableAfterIso = Number.isFinite(executableAfterMs)
    ? new Date(executableAfterMs).toISOString()
    : args.signalTime;

  // Determine the signal's IST session date (UTC+05:30)
  const signalIstDate = Number.isFinite(signalMs)
    ? new Date(signalMs + 5.5 * 3600_000).toISOString().slice(0, 10)
    : '';

  // A missing opening bar cannot be replaced by a later, more convenient fill.
  const expected = signalIstDate
    ? getSession30mSlotsForDate(signalIstDate, true).find(slot => slot.startMs >= executableAfterMs)
    : undefined;
  const firstSameDayExec = expected && args.m30.find(bar =>
    bar.isFinal && bar.sessionDate === signalIstDate && bar.timeframe === '30m' &&
    Date.parse(bar.candleStart) === expected.startMs && Date.parse(bar.candleEnd) === expected.endMs &&
    Number.isFinite(bar.open) && bar.open > 0
  );

  const finalDaily = args.daily
    .filter((d) => d.isFinal !== false)
    .sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));

  const nextSession = signalIstDate ? addNseTradingDays(signalIstDate, 1) : null;
  let nextDayIdx: number | null = null;
  for (let i = 0; i < finalDaily.length; i++) {
    if (finalDaily[i].sessionDate === nextSession && finalDaily[i].open > 0) {
      nextDayIdx = i;
      break;
    }
  }
  const nextDayBar = nextDayIdx !== null ? finalDaily[nextDayIdx] : null;

  return {
    signalTime: args.signalTime,
    executableAfterIso,
    intradayFillStatus: firstSameDayExec ? 'EXECUTABLE_INTRADAY' : 'EXECUTION_UNAVAILABLE',
    intradayFillBarStart: firstSameDayExec ? firstSameDayExec.candleStart : null,
    intradayRawFillPrice: firstSameDayExec ? firstSameDayExec.open : null,
    nextDayOpenSession: nextDayBar ? nextDayBar.sessionDate : null,
    nextDayOpenRawPrice: nextDayBar ? nextDayBar.open : null,
    nextDayOpenBarIdx: nextDayIdx,
  };
}

/**
 * Pure, conservative trade simulator for V6/V7 walk-forward replay.
 *
 * Guarantees:
 * - Preserves `args.stopPrice` verbatim (NEVER silently widens stops to 4% below entry).
 * - Rejects entries that gap at/below structural stop (`INVALIDATED_BY_GAP`).
 * - Models gap-through-stop (`GAP_STOP_LOSS`) and gap-through-target (`GAP_TARGET`).
 * - Flags ambiguous stop+target bars (`ambiguousBar: true`, `AMBIGUOUS_STOP_FIRST`).
 * - Marks trades whose holding horizon exceeds available data as `resolved: false` (`UNRESOLVED_OPEN`).
 * - Applies per-side slippage and round-trip cost consistently to both return % and net R-multiple.
 */
export function simulateReplayTrade(args: {
  engine: 'V6' | 'V7';
  symbol: string;
  signalTime: string;
  daily: DailyCandle[];
  entryBarIdx: number;
  stopPrice: number;
  mainResistance: number | null;
  entrySessionBars?: MarketCandle[];
  overrideRawEntryPrice?: number | null;
  overrideEntryTimestamp?: string | null;
  fillMode?: 'INTRADAY_EXECUTABLE' | 'NEXT_DAY_OPEN';
  maxHoldSessions?: number;
  slippageSide?: number;
  roundTripCost?: number;
}): SimTrade {
  const fillMode = args.fillMode ?? 'NEXT_DAY_OPEN';
  const slippage = args.slippageSide ?? SLIPPAGE_SIDE;
  const roundTripCost = args.roundTripCost ?? ROUND_TRIP_COST;
  const finalDaily = args.daily.filter(d => d.isFinal).sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));
  const entryBar = finalDaily[args.entryBarIdx];
  const intraday = fillMode === 'INTRADAY_EXECUTABLE';
  const fillMs = Date.parse(args.overrideEntryTimestamp ?? '');
  const sessionBars = new Map((args.entrySessionBars ?? [])
    .filter(c => c.isFinal && c.timeframe === '30m' && c.sessionDate === entryBar?.sessionDate &&
      c.symbol === args.symbol && c.instrumentId === entryBar.instrumentId)
    .map(c => [Date.parse(c.candleStart), c]));
  const sessionSlots = intraday && entryBar
    ? getSession30mSlotsForDate(entryBar.sessionDate, true).filter(s => s.startMs >= fillMs)
    : [];

  if (!Number.isFinite(args.stopPrice) || args.stopPrice <= 0) {
    return {
      engine: args.engine,
      symbol: args.symbol,
      signalTime: args.signalTime,
      fillStatus: 'INVALID_STOP',
      fillMode,
      entryDate: null,
      entryTimestamp: null,
      entryPrice: null,
      stopPrice: args.stopPrice,
      targetPrice: null,
      exitDate: null,
      exitPrice: null,
      exitReason: 'NOT_FILLED',
      resolved: false,
      ambiguousBar: false,
      netReturnPct: null,
      rMultiple: null,
      netRMultiple: null,
      enteredBeforeResistance: false,
    };
  }

  if (!entryBar || (intraday && (sessionSlots[0]?.startMs !== fillMs ||
      !sessionBars.has(fillMs) || sessionBars.get(fillMs)?.open !== args.overrideRawEntryPrice))) {
    return {
      engine: args.engine,
      symbol: args.symbol,
      signalTime: args.signalTime,
      fillStatus: 'EXECUTION_UNAVAILABLE',
      fillMode,
      entryDate: null,
      entryTimestamp: null,
      entryPrice: null,
      stopPrice: Number(args.stopPrice.toFixed(2)),
      targetPrice: null,
      exitDate: null,
      exitPrice: null,
      exitReason: 'NOT_FILLED',
      resolved: false,
      ambiguousBar: false,
      netReturnPct: null,
      rMultiple: null,
      netRMultiple: null,
      enteredBeforeResistance: false,
    };
  }

  const rawEntry =
    typeof args.overrideRawEntryPrice === 'number' &&
    Number.isFinite(args.overrideRawEntryPrice) &&
    args.overrideRawEntryPrice > 0
      ? args.overrideRawEntryPrice
      : entryBar.open;

  // Original structural stop is NEVER widened.
  const stopPrice = args.stopPrice;

  // If the executable entry opens at or below the structural stop, setup was already invalidated by gap.
  if (rawEntry <= stopPrice) {
    return {
      engine: args.engine,
      symbol: args.symbol,
      signalTime: args.signalTime,
      fillStatus: 'INVALIDATED_BY_GAP',
      fillMode,
      entryDate: entryBar.sessionDate,
      entryTimestamp: args.overrideEntryTimestamp ?? `${entryBar.sessionDate}T09:15:00+05:30`,
      entryPrice: null,
      stopPrice,
      targetPrice: null,
      exitDate: entryBar.sessionDate,
      exitPrice: null,
      exitReason: 'NOT_FILLED',
      resolved: true,
      ambiguousBar: false,
      netReturnPct: null,
      rMultiple: null,
      netRMultiple: null,
      enteredBeforeResistance: false,
    };
  }

  const entryPrice = rawEntry * (1 + slippage);
  const risk = entryPrice - stopPrice;
  if (!Number.isFinite(risk) || risk <= 0) {
    return {
      engine: args.engine,
      symbol: args.symbol,
      signalTime: args.signalTime,
      fillStatus: 'INVALIDATED_BY_GAP',
      fillMode,
      entryDate: entryBar.sessionDate,
      entryTimestamp: args.overrideEntryTimestamp ?? `${entryBar.sessionDate}T09:15:00+05:30`,
      entryPrice: null,
      stopPrice,
      targetPrice: null,
      exitDate: entryBar.sessionDate,
      exitPrice: null,
      exitReason: 'NOT_FILLED',
      resolved: true,
      ambiguousBar: false,
      netReturnPct: null,
      rMultiple: null,
      netRMultiple: null,
      enteredBeforeResistance: false,
    };
  }

  const target2r = entryPrice + risk * 2;
  const maxHold = args.maxHoldSessions ?? 10;
  const horizonIdx = args.entryBarIdx + maxHold;
  const lastAvailableIdx = Math.min(finalDaily.length - 1, horizonIdx);

  let exitIdx = lastAvailableIdx;
  let rawExit = finalDaily[lastAvailableIdx].close;
  let exitReason: ReplayExitReason = horizonIdx <= finalDaily.length - 1 ? 'TIME_EXIT' : 'UNRESOLVED_OPEN';
  let resolved = horizonIdx <= finalDaily.length - 1;
  let ambiguousBar = false;

  // The daily range contains highs/lows from before an intraday fill. Walk
  // only the remaining slots on that day, then resume daily gap handling.
  const path: Array<{ index: number; bar: DailyCandle | undefined }> = [];
  for (const slot of sessionSlots) {
    const bar = sessionBars.get(slot.startMs);
    path.push({ index: args.entryBarIdx, bar: bar && Date.parse(bar.candleEnd) === slot.endMs ? bar : undefined });
  }
  for (let i = args.entryBarIdx + Number(intraday); i <= lastAvailableIdx; i++) {
    path.push({ index: i, bar: finalDaily[i] });
  }
  for (const { index: i, bar } of path) {
    if (!bar) {
      resolved = false;
      exitReason = 'UNRESOLVED_OPEN';
      break;
    }
    const isEntryBar = bar === path[0].bar;

    // 1. Gap down through stop on a subsequent bar's open
    if (!isEntryBar && bar.open <= stopPrice) {
      exitIdx = i;
      rawExit = bar.open;
      exitReason = 'GAP_STOP_LOSS';
      resolved = true;
      break;
    }

    // 2. Gap up through target on a subsequent bar's open
    if (!isEntryBar && bar.open >= target2r) {
      exitIdx = i;
      rawExit = bar.open;
      exitReason = 'GAP_TARGET';
      resolved = true;
      break;
    }

    const hitStop = bar.low <= stopPrice;
    const hitTarget = bar.high >= target2r;

    // 3. Ambiguous intrabar bar (both stop and target touched within same daily bar)
    if (hitStop && hitTarget) {
      exitIdx = i;
      rawExit = stopPrice;
      exitReason = 'AMBIGUOUS_STOP_FIRST';
      ambiguousBar = true;
      resolved = true;
      break;
    }

    // 4. Clean stop loss
    if (hitStop) {
      exitIdx = i;
      rawExit = stopPrice;
      exitReason = 'STOP_LOSS';
      resolved = true;
      break;
    }

    // 5. Clean 2R target
    if (hitTarget) {
      exitIdx = i;
      rawExit = target2r;
      exitReason = 'TARGET_2R';
      resolved = true;
      break;
    }
  }

  const netExit = rawExit * (1 - slippage);
  const feeAmount = entryPrice * roundTripCost;
  const netPnlPerShare = netExit - entryPrice - feeAmount;
  const netRetPct = Number(((netPnlPerShare / entryPrice) * 100).toFixed(2));
  const grossR = Number(((netExit - entryPrice) / risk).toFixed(2));
  const netR = Number((netPnlPerShare / risk).toFixed(2));

  return {
    engine: args.engine,
    symbol: args.symbol,
    signalTime: args.signalTime,
    fillStatus: 'FILLED',
    fillMode,
    entryDate: entryBar.sessionDate,
    entryTimestamp: args.overrideEntryTimestamp ?? `${entryBar.sessionDate}T09:15:00+05:30`,
    entryPrice: Number(entryPrice.toFixed(2)),
    stopPrice,
    targetPrice: Number(target2r.toFixed(2)),
    exitDate: resolved ? finalDaily[exitIdx].sessionDate : null,
    exitPrice: resolved ? Number(netExit.toFixed(2)) : null,
    exitReason,
    resolved,
    ambiguousBar,
    netReturnPct: resolved ? netRetPct : null,
    rMultiple: resolved ? grossR : null,
    netRMultiple: resolved ? netR : null,
    enteredBeforeResistance:
      args.mainResistance !== null ? entryPrice < args.mainResistance : false,
  };
}

export function summarizeReplayTrades(trades: SimTrade[]) {
  const filled = trades.filter((t) => t.fillStatus === 'FILLED');
  const resolved = filled.filter((t) => t.resolved);
  const unresolved = filled.filter((t) => !t.resolved);
  const unavailableCount = trades.filter((t) => t.fillStatus === 'EXECUTION_UNAVAILABLE').length;
  const invalidatedByGapCount = trades.filter((t) => t.fillStatus === 'INVALIDATED_BY_GAP').length;
  const ambiguousBarCount = filled.filter((t) => t.ambiguousBar).length;

  if (resolved.length === 0) {
    return {
      trades: filled.length,
      resolvedTrades: 0,
      unresolvedTrades: unresolved.length,
      unavailableCount,
      invalidatedByGapCount,
      ambiguousBarCount,
      winRatePct: 0,
      avgNetRetPct: 0,
      avgR: 0,
      avgNetR: 0,
      beforeResistancePct: 0,
    };
  }
  const wins = resolved.filter((t) => (t.netReturnPct ?? 0) > 0).length;
  const avgNet = resolved.reduce((a, b) => a + (b.netReturnPct ?? 0), 0) / resolved.length;
  const avgR = resolved.reduce((a, b) => a + (b.rMultiple ?? 0), 0) / resolved.length;
  const avgNetR = resolved.reduce((a, b) => a + (b.netRMultiple ?? 0), 0) / resolved.length;
  const beforeRes = resolved.filter((t) => t.enteredBeforeResistance).length;
  return {
    trades: filled.length,
    resolvedTrades: resolved.length,
    unresolvedTrades: unresolved.length,
    unavailableCount,
    invalidatedByGapCount,
    ambiguousBarCount,
    winRatePct: Number(((wins / resolved.length) * 100).toFixed(1)),
    avgNetRetPct: Number(avgNet.toFixed(2)),
    avgR: Number(avgR.toFixed(2)),
    avgNetR: Number(avgNetR.toFixed(2)),
    beforeResistancePct: Number(((beforeRes / resolved.length) * 100).toFixed(1)),
  };
}

/**
 * Pure, strictly causal single-symbol replay over provided finalized real bars.
 * Never fabricates missing candles, preserves triggered/terminal plan & event history,
 * is strictly future-row invariant, and never emits live entry alerts.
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
  const { symbol, instrumentId } = args;
  // Finalized bars only — unfinalized rows are strictly excluded before any slicing or stepping.
  const daily = args.daily
    .filter((c) => c.isFinal !== false)
    .sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));
  const m30 = args.m30
    .filter((c) => c.isFinal !== false)
    .sort((a, b) => a.candleStart.localeCompare(b.candleStart));
  const bench = args.bench
    .filter((c) => c.isFinal !== false)
    .sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));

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
        diagnostics: emptyDiagnostics(`Invalid --as-of timestamp: ${args.asOf}`),
        steps: [],
      };
    }

    const asOfSessionDate = new Date(asOfDate.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
    const asOfDaily = daily.filter(c => isDailyCandleFinalAt(c.sessionDate, asOfDate));
    const asOfM30 = m30.filter((c) => {
      const endMs = Date.parse(c.candleEnd ?? c.candleStart);
      return Number.isFinite(endMs) && endMs <= asOfDate.getTime();
    });
    const asOfBench = bench.filter(c => isDailyCandleFinalAt(c.sessionDate, asOfDate));

    const ev = evaluateV7Symbol({
      symbol,
      instrumentId,
      candles1d: asOfDaily,
      candles30m: asOfM30,
      benchmarkDaily: asOfBench,
      existingPlan: null,
      existingPlansHistory: [],
      existingEvents: [],
      now: asOfDate,
      isReplayMode: true,
    });

    const diag: ReplayDiagnosticsSummary = {
      earliestWatchTime: ev.status === 'PREPARING' ? asOfDate.toISOString() : null,
      armingTime: ev.activePlan?.armingTime ?? null,
      firstCrossingTime: ev.activePlan?.firstCrossingBar ?? null,
      firstCrossingOutcome: ev.activePlan?.firstCrossingOutcome ?? null,
      breakoutTime: ev.status === 'FRESH_BREAKOUT' ? ev.signalTimestamp ?? asOfDate.toISOString() : null,
      blockers: ev.blockers,
      riskSummary: {
        latestRiskValid: ev.risk.riskValid,
        latestRewardToRisk: ev.risk.rewardToRisk,
        latestRiskPct: ev.risk.riskPct,
        latestTrigger: ev.activePlan?.nextTriggerLevel ?? ev.risk.nextTrigger,
        latestStop: ev.activePlan?.invalidationLevel ?? ev.risk.invalidationLevel,
        latestPivot: ev.pivotResolution.mainPivot,
      },
      simulatedAlertsCount: ev.events.length,
      planHistoryCount: ev.activePlan ? 1 : 0,
      missingRealBarsNote: null,
    };

    return {
      symbol,
      instrumentId,
      mode: 'AS_OF',
      verificationStatus: asOfDaily.length >= V7_CONFIG.requiredBars['1d'] ? 'VERIFIED' : 'UNVERIFIED',
      unverifiedReason:
        asOfDaily.length >= V7_CONFIG.requiredBars['1d']
          ? null
          : `Insufficient daily history (${asOfDaily.length} < ${V7_CONFIG.requiredBars['1d']}).`,
      requiredSessions: [],
      presentDailySessions: asOfDaily.length > 0 ? [asOfDaily[asOfDaily.length - 1].sessionDate] : [],
      missingDailySessions: [],
      finalSession30mBarCount: asOfM30.length,
      dailyBarCount: asOfDaily.length,
      availableDailyRange,
      available30mRange,
      liveAlertsEmitted: ev.alertCandidates.length,
      diagnostics: diag,
      steps: [
        {
          timestamp: asOfDate.toISOString(),
          sessionDate: asOfSessionDate,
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
          planStatus: ev.activePlan?.status ?? null,
          armingTime: ev.activePlan?.armingTime ?? null,
          firstCrossingBar: ev.activePlan?.firstCrossingBar ?? null,
          firstCrossingOutcome: ev.activePlan?.firstCrossingOutcome ?? null,
          blockers: [...ev.blockers],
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

  // Strictly bound final-session 30M bars to valid timestamps within that session date
  const finalSessionMaxEndMs = finalSession ? Date.parse(`${finalSession}T15:35:00+05:30`) : Number.POSITIVE_INFINITY;
  const finalSession30mBars = finalSession
    ? m30
        .filter((c) => {
          if (c.sessionDate !== finalSession) return false;
          const endMs = Date.parse(c.candleEnd ?? c.candleStart);
          return Number.isFinite(endMs) && endMs <= finalSessionMaxEndMs;
        })
        .sort((a, b) => a.candleStart.localeCompare(b.candleStart))
    : [];

  // Scope daily count strictly up to finalSession for future-row invariance
  const scopedDaily = finalSession ? daily.filter((c) => c.sessionDate <= finalSession) : daily;
  const scopedM30 = finalSession
    ? m30.filter((c) => {
        if (c.sessionDate > finalSession) return false;
        const endMs = Date.parse(c.candleEnd ?? c.candleStart);
        return Number.isFinite(endMs) && endMs <= finalSessionMaxEndMs;
      })
    : m30;
  const scopedBench = finalSession ? bench.filter((c) => c.sessionDate <= finalSession) : bench;

  if (!sessions.length || scopedDaily.length < V7_CONFIG.requiredBars['1d']) {
    const reason = !sessions.length ? 'No finalized sessions in the requested range.' : `${instrumentId} has only ${scopedDaily.length} finalized daily bars (< required ${V7_CONFIG.requiredBars['1d']}). Real historical data must be synced first; no candles were fabricated.`;
    return {
      symbol,
      instrumentId,
      mode,
      verificationStatus: 'UNVERIFIED',
      unverifiedReason: reason,
      requiredSessions: sessions,
      presentDailySessions,
      missingDailySessions,
      finalSession30mBarCount: finalSession30mBars.length,
      dailyBarCount: scopedDaily.length,
      availableDailyRange,
      available30mRange,
      liveAlertsEmitted: 0,
      diagnostics: emptyDiagnostics(reason),
      steps: [],
    };
  }

  if (missingDailySessions.length > 0) {
    const reason = `Missing real daily bars for required session(s): ${missingDailySessions.join(', ')} (available daily range: ${availableDailyRange.first ?? 'none'}..${availableDailyRange.last ?? 'none'}). No candles were fabricated.`;
    return {
      symbol,
      instrumentId,
      mode,
      verificationStatus: 'UNVERIFIED',
      unverifiedReason: reason,
      requiredSessions: sessions,
      presentDailySessions,
      missingDailySessions,
      finalSession30mBarCount: finalSession30mBars.length,
      dailyBarCount: scopedDaily.length,
      availableDailyRange,
      available30mRange,
      liveAlertsEmitted: 0,
      diagnostics: emptyDiagnostics(reason),
      steps: [],
    };
  }

  const expectedSlots = finalSession ? getSession30mSlotsForDate(finalSession, true) : [];
  if (args.requireFinalSession30m && finalSession && (!expectedSlots.length ||
      expectedSlots.some(slot => !finalSession30mBars.some(c =>
        Date.parse(c.candleStart) === slot.startMs && Date.parse(c.candleEnd) === slot.endMs)))) {
    const reason = `Missing real 30M intraday bars for final session ${finalSession} (available 30M range: ${available30mRange.first ?? 'none'}..${available30mRange.last ?? 'none'}). No candles were fabricated.`;
    return {
      symbol,
      instrumentId,
      mode,
      verificationStatus: 'UNVERIFIED',
      unverifiedReason: reason,
      requiredSessions: sessions,
      presentDailySessions,
      missingDailySessions,
      finalSession30mBarCount: 0,
      dailyBarCount: scopedDaily.length,
      availableDailyRange,
      available30mRange,
      liveAlertsEmitted: 0,
      diagnostics: emptyDiagnostics(reason),
      steps: [],
    };
  }

  let plan: V7SetupPlan | null = null;
  let plansHistory: V7SetupPlan[] = [];
  let eventsHistory: V7ImmutableEvent[] = [];
  let liveAlertsEmitted = 0;
  const steps: ReplayStepRecord[] = [];

  let earliestWatchTime: string | null = null;
  let armingTime: string | null = null;
  let firstCrossingTime: string | null = null;
  let firstCrossingOutcome: string | null = null;
  let breakoutTime: string | null = null;
  const blockerSet = new Set<string>();
  let latestRiskSummary = emptyDiagnostics().riskSummary;

  const processEvaluation = (
    ev: ReturnType<typeof evaluateV7Symbol>,
    timestampIso: string,
    sessionDate: string,
    phase: ReplayStepRecord['phase'],
    overrideDisplayPrice?: number | null
  ) => {
    liveAlertsEmitted += ev.alertCandidates.length;

    // Preserve triggered & terminal plan history across bars (never discard history)
    if (ev.activePlan) {
      plansHistory = upsertPlanHistory(plansHistory, ev.activePlan);
      plan = ev.activePlan;
    }
    eventsHistory = upsertEventsHistory(eventsHistory, ev.events);

    if (!earliestWatchTime && (ev.status === 'PREPARING' || ev.status === 'EARLY_ENTRY')) {
      earliestWatchTime = timestampIso;
    }
    if (!armingTime && ev.activePlan?.armingTime) {
      armingTime = ev.activePlan.armingTime;
    }
    if (!firstCrossingTime && ev.activePlan?.firstCrossingBar) {
      firstCrossingTime = ev.activePlan.firstCrossingBar;
      firstCrossingOutcome = ev.activePlan.firstCrossingOutcome ?? null;
    }
    if (!breakoutTime && ev.status === 'FRESH_BREAKOUT') {
      breakoutTime = ev.signalTimestamp ?? timestampIso;
    }
    for (const b of ev.blockers) blockerSet.add(b);
    for (const n of ev.risk.riskNotes) blockerSet.add(n);

    latestRiskSummary = {
      latestRiskValid: ev.risk.riskValid,
      latestRewardToRisk: ev.risk.rewardToRisk,
      latestRiskPct: ev.risk.riskPct,
      latestTrigger: ev.activePlan?.nextTriggerLevel ?? ev.risk.nextTrigger,
      latestStop: ev.activePlan?.invalidationLevel ?? ev.risk.invalidationLevel,
      latestPivot: ev.pivotResolution.mainPivot,
    };

    steps.push({
      timestamp: timestampIso,
      sessionDate,
      phase,
      status: ev.status,
      displayPrice: overrideDisplayPrice ?? ev.price.displayPrice,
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
      planStatus: ev.activePlan?.status ?? null,
      armingTime: ev.activePlan?.armingTime ?? null,
      firstCrossingBar: ev.activePlan?.firstCrossingBar ?? null,
      firstCrossingOutcome: ev.activePlan?.firstCrossingOutcome ?? null,
      blockers: [...ev.blockers],
    });
  };

  for (let idx = 0; idx < sessions.length; idx++) {
    const sess = sessions[idx];
    const isFinalSession = idx === sessions.length - 1;

    if (!isFinalSession) {
      const now = new Date(`${sess}T15:35:00+05:30`);
      const ev = evaluateV7Symbol({
        symbol,
        instrumentId,
        candles1d: scopedDaily,
        candles30m: scopedM30,
        benchmarkDaily: scopedBench,
        existingPlan: plan,
        existingPlansHistory: plansHistory,
        existingEvents: eventsHistory,
        now,
        isReplayMode: true,
      });
      processEvaluation(ev, now.toISOString(), sess, 'EOD');
    } else if (finalSession30mBars.length > 0) {
      for (const bar of finalSession30mBars) {
        const slotNow = new Date(bar.candleEnd ?? bar.candleStart);
        const ev = evaluateV7Symbol({
          symbol,
          instrumentId,
          candles1d: scopedDaily,
          candles30m: scopedM30,
          benchmarkDaily: scopedBench,
          existingPlan: plan,
          existingPlansHistory: plansHistory,
          existingEvents: eventsHistory,
          now: slotNow,
          isReplayMode: true,
        });
        processEvaluation(ev, slotNow.toISOString(), sess, 'INTRADAY_30M', bar.close);
      }
    } else {
      const now = new Date(`${sess}T15:35:00+05:30`);
      const ev = evaluateV7Symbol({
        symbol,
        instrumentId,
        candles1d: scopedDaily,
        candles30m: scopedM30,
        benchmarkDaily: scopedBench,
        existingPlan: plan,
        existingPlansHistory: plansHistory,
        existingEvents: eventsHistory,
        now,
        isReplayMode: true,
      });
      processEvaluation(ev, now.toISOString(), sess, 'EOD');
    }
  }

  // Note any missing intraday bars on earlier sessions in the window
  const missing30mSessions = sessions.filter(
    (s) => !scopedM30.some((bar) => bar.sessionDate === s)
  );
  const missingRealBarsNote =
    missing30mSessions.length > 0
      ? `No real 30M bars stored for session(s): ${missing30mSessions.join(', ')} (EOD-only evaluation on those dates).`
      : null;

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
    dailyBarCount: scopedDaily.length,
    availableDailyRange,
    available30mRange,
    liveAlertsEmitted,
    diagnostics: {
      earliestWatchTime,
      armingTime,
      firstCrossingTime,
      firstCrossingOutcome,
      breakoutTime,
      blockers: Array.from(blockerSet),
      riskSummary: latestRiskSummary,
      simulatedAlertsCount: eventsHistory.length,
      planHistoryCount: plansHistory.length,
      missingRealBarsNote,
    },
    steps,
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
       WHERE d.adjustment_mode = 'TRADINGVIEW_ADJUSTED' AND d.is_final = 1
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
      v6Summary: summarizeReplayTrades([]),
      v7IntradayExecutableSummary: summarizeReplayTrades([]),
      v7NextDayOpenSummary: summarizeReplayTrades([]),
      v7Summary: summarizeReplayTrades([]),
      note: 'No eligible symbols with >= 260 daily bars in DB. Run backfill first.',
    };
  }

  const v6Trades: SimTrade[] = [];
  const v7IntradayTrades: SimTrade[] = [];
  const v7NextDayTrades: SimTrade[] = [];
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
    let plansHistory: V7SetupPlan[] = [];
    let eventsHistory: V7ImmutableEvent[] = [];
    let lastV7EntryIdx = -99;
    let lastV6EntryIdx = -99;

    for (let i = evalStartIdx; i <= evalEndIdx; i++) {
      const sess = daily[i].sessionDate;

      if (activeV7Plan && activeV7Plan.status === 'ACTIVE' && i - lastV7EntryIdx > 5) {
        const dayBars30m = m30.filter((c) => c.sessionDate === sess && c.isFinal !== false);
        for (const bar of dayBars30m) {
          const slotNow = new Date(bar.candleEnd ?? bar.candleStart);
          const evIntraday = evaluateV7Symbol({
            symbol: r.symbol,
            instrumentId: r.instrument_id,
            candles1d: daily,
            candles30m: m30,
            benchmarkDaily: bench,
            existingPlan: activeV7Plan,
            existingPlansHistory: plansHistory,
            existingEvents: eventsHistory,
            now: slotNow,
            isReplayMode: true,
          });
          if (evIntraday.activePlan) {
            plansHistory = upsertPlanHistory(plansHistory, evIntraday.activePlan);
            activeV7Plan = evIntraday.activePlan;
          }
          eventsHistory = upsertEventsHistory(eventsHistory, evIntraday.events);

          if (evIntraday.status === 'EARLY_ENTRY' && evIntraday.activePlan) {
            v7EarlyEntryCount++;
            const signalTime = evIntraday.activePlan.triggeredAt ?? slotNow.toISOString();
            const execFill = resolveExecutableReplayFill({
              signalTime,
              m30,
              daily,
            });

            // Primary intraday executable fill (after publication + delivery latency)
            if (execFill.intradayFillStatus === 'EXECUTABLE_INTRADAY' && execFill.intradayRawFillPrice !== null) {
              v7IntradayTrades.push(
                simulateReplayTrade({
                  engine: 'V7',
                  symbol: r.symbol,
                  signalTime,
                  daily,
                  entryBarIdx: i,
                  entrySessionBars: dayBars30m,
                  overrideRawEntryPrice: execFill.intradayRawFillPrice,
                  overrideEntryTimestamp: execFill.intradayFillBarStart,
                  fillMode: 'INTRADAY_EXECUTABLE',
                  stopPrice: evIntraday.activePlan.invalidationLevel,
                  mainResistance: evIntraday.activePlan.mainPivot,
                })
              );
            } else {
              v7IntradayTrades.push(
                simulateReplayTrade({
                  engine: 'V7',
                  symbol: r.symbol,
                  signalTime,
                  daily,
                  entryBarIdx: -1, // EXECUTION_UNAVAILABLE
                  fillMode: 'INTRADAY_EXECUTABLE',
                  stopPrice: evIntraday.activePlan.invalidationLevel,
                  mainResistance: evIntraday.activePlan.mainPivot,
                })
              );
            }

            // Separate next-day-open benchmark fill
            v7NextDayTrades.push(
              simulateReplayTrade({
                engine: 'V7',
                symbol: r.symbol,
                signalTime,
                daily,
                entryBarIdx: execFill.nextDayOpenBarIdx ?? -1,
                fillMode: 'NEXT_DAY_OPEN',
                stopPrice: evIntraday.activePlan.invalidationLevel,
                mainResistance: evIntraday.activePlan.mainPivot,
              })
            );

            lastV7EntryIdx = i;
            break;
          } else if (evIntraday.activePlan && evIntraday.activePlan.status !== 'ACTIVE') {
            break;
          }
        }
      }

      // EOD evaluation with strictly causal injected clock & preserved history
      const eodNow = new Date(`${sess}T15:35:00+05:30`);
      const evEod = evaluateV7Symbol({
        symbol: r.symbol,
        instrumentId: r.instrument_id,
        candles1d: daily,
        candles30m: m30,
        benchmarkDaily: bench,
        existingPlan: activeV7Plan,
        existingPlansHistory: plansHistory,
        existingEvents: eventsHistory,
        now: eodNow,
        isReplayMode: true,
      });
      if (evEod.activePlan) {
        const wasNewActive =
          evEod.status === 'PREPARING' &&
          evEod.activePlan.status === 'ACTIVE' &&
          (!activeV7Plan || activeV7Plan.id !== evEod.activePlan.id);
        if (wasNewActive) v7PreparingCount++;
        plansHistory = upsertPlanHistory(plansHistory, evEod.activePlan);
        activeV7Plan = evEod.activePlan;
      }
      eventsHistory = upsertEventsHistory(eventsHistory, evEod.events);

      // EOD evaluation for V6 baseline on identical causal finalized slice with injected clock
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
          v6Trades.push(
            simulateReplayTrade({
              engine: 'V6',
              symbol: r.symbol,
              signalTime: eodNow.toISOString(),
              daily,
              entryBarIdx: i + 1,
              fillMode: 'NEXT_DAY_OPEN',
              stopPrice: stop,
              mainResistance: evEod.pivotResolution.mainPivot,
            })
          );
          lastV6EntryIdx = i;
        }
      }
    }
  }

  const v7IntradayExecutableSummary = summarizeReplayTrades(v7IntradayTrades);
  const v7NextDayOpenSummary = summarizeReplayTrades(v7NextDayTrades);

  return {
    evaluatedSymbols,
    v7PreparingCount,
    v7EarlyEntryCount,
    v6BuyCount,
    v6Summary: summarizeReplayTrades(v6Trades),
    v7IntradayExecutableSummary,
    v7NextDayOpenSummary,
    v7Summary: v7IntradayExecutableSummary,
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
  const d = report.diagnostics;
  lines.push(
    `Diagnostics: earliestWatch=${d.earliestWatchTime ?? 'none'} | armingTime=${d.armingTime ?? 'none'} | firstCrossing=${d.firstCrossingTime ?? 'none'} (${d.firstCrossingOutcome ?? 'none'}) | breakoutTime=${d.breakoutTime ?? 'none'} | simulatedEvents=${d.simulatedAlertsCount} | planHistory=${d.planHistoryCount}`
  );
  if (d.missingRealBarsNote) {
    lines.push(`Missing Real Bars Note: ${d.missingRealBarsNote}`);
  }
  if (d.blockers.length > 0) {
    lines.push(`Observed Blockers/Risk Notes: ${d.blockers.join(' ; ')}`);
  }
  for (const s of report.steps) {
    lines.push(
      `[${s.phase} ${s.timestamp}] status=${s.status} | price=₹${s.displayPrice?.toFixed(2) ?? '—'} | pivot=₹${s.mainPivot?.toFixed(2) ?? '—'} | trigger=₹${s.triggerPrice?.toFixed(2) ?? '—'} | stop=₹${s.invalidationLevel?.toFixed(2) ?? '—'} | maxEntry=₹${s.maxAllowedEntryPrice?.toFixed(2) ?? '—'} | riskValid=${s.riskValid} (RR=${s.riskRatio?.toFixed(2) ?? '—'}) | plan=${s.planStatus ?? 'none'} | 2H CE=${s.ce2hTrend} | OAT=${s.oatState} | ${s.triggerLabel ?? s.setupLabel}`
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
          v6Summary: summarizeReplayTrades([]),
          v7IntradayExecutableSummary: summarizeReplayTrades([]),
          v7NextDayOpenSummary: summarizeReplayTrades([]),
          v7Summary: summarizeReplayTrades([]),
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
        console.log('V6 Summary (Next-Day Open):', caseE.v6Summary);
        console.log('V7 Summary (Intraday Executable):', caseE.v7IntradayExecutableSummary);
        console.log('V7 Summary (Next-Day Open Benchmark):', caseE.v7NextDayOpenSummary);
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
