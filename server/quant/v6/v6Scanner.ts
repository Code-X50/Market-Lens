/**
 * MarketLens V6 — Process B Multi-Timeframe Quantitative Scanner (ZERO External API Calls)
 *
 * Strictly reads persisted local SQLite candles (`market_candles` for 30m, `daily_candles` for 1d,
 * `benchmark_candles` & `benchmark_market_candles` for NIFTY500 / NIFTY50), derives canonical 2H
 * and Weekly (1W) series deterministically, evaluates authoritative per-timeframe freshness against
 * the NSE exchange calendar (permanently eliminating Problem 1!), runs all 6 V6 indicators
 * (Daily Swing PRO v3.2, OAT Minervini PRO v5, LuxAlgo S&R MTF, Mansfield RS 52w, Chandelier Exit,
 * VCP-Minervini v2 — zero Squeeze Momentum!), runs Stages A–G & Lifecycle, and persists results.
 */

import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { V6_CONFIG } from '../../config/market.ts';
import type {
  AdjustmentMode,
  BenchmarkCandle,
  DailyCandle,
  MarketCandle,
  Timeframe,
  V6CalculationMode,
  V6StockDecisionRecord,
} from '../../types.ts';
import { getUniverseInstrumentIds } from '../../universe/universes.ts';
import {
  evaluateTimeframeFreshness,
  type TimeframeFreshnessReport,
} from '../../validation/freshness.ts';
import {
  aggregate30mToDaily,
  aggregate30mToNse2h,
  aggregateBenchmarkDailyToWeekly,
  aggregateDailyToWeekly,
} from '../sessionMTF.ts';
import { DEFAULT_OAT_PARAMS, evaluateOatMinervini } from '../indicators/oatMinervini.ts';
import {
  DEFAULT_LUXALGO_SR_PARAMS,
  evaluateLuxAlgoSR,
  type StructuralZone,
} from '../indicators/luxalgoSR.ts';
import {
  evaluateChandelierExitV6,
  evaluateDailySwingProV6,
  evaluateMansfieldRsV6,
  evaluateVcpMinerviniV6,
  type ChandelierPersistedState,
} from '../indicators/v6Adapters.ts';
import { evaluateV6StockDecision } from './decisionEngine.ts';
import {
  loadActiveResearchPosition,
  persistLifecycleUpdate,
} from './lifecycle.ts';

export interface RunV6ScanOptions {
  universeId?: string;
  symbols?: string[];
  calculationMode?: V6CalculationMode;
  isHistoricalSnapshot?: boolean;
  now?: Date;
  persistResults?: boolean;
}

export interface V6ScanRunSummary {
  scanJobId: string;
  engineVersion: string;
  calculationMode: V6CalculationMode;
  universeId: string;
  isHistoricalSnapshot: boolean;
  evaluatedAt: string;
  totalInstruments: number;
  freshCount: number;
  staleCount: number;
  incompleteCount: number;
  insufficientCount: number;
  benchmarkUsed: string;
  classificationCounts: Record<string, number>;
  records: V6StockDecisionRecord[];
}

function loadCandles30m(
  db: DatabaseSync,
  instrumentId: string,
  adjustmentMode: AdjustmentMode
): MarketCandle[] {
  const rows = db
    .prepare(
      `SELECT instrument_id, symbol, exchange, timeframe, candle_start, candle_end, session_date,
              duration_minutes, open, high, low, close, volume, source, source_interval,
              is_session_partial, data_quality, adjustment_mode, is_final, fetched_at
       FROM market_candles
       WHERE instrument_id = ? AND timeframe = '30m' AND adjustment_mode = ?
       ORDER BY candle_start ASC`
    )
    .all(instrumentId, adjustmentMode) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    instrumentId: String(r.instrument_id),
    symbol: String(r.symbol),
    exchange: String(r.exchange),
    timeframe: '30m',
    candleStart: String(r.candle_start),
    candleEnd: String(r.candle_end),
    durationMinutes: Number(r.duration_minutes ?? 30),
    sessionDate: String(r.session_date),
    open: Number(r.open),
    high: Number(r.high),
    low: Number(r.low),
    close: Number(r.close),
    volume: Number(r.volume),
    source: String(r.source),
    sourceInterval: r.source_interval ? String(r.source_interval) : undefined,
    isSessionPartial: Boolean(r.is_session_partial),
    dataQuality: r.data_quality ? String(r.data_quality) : undefined,
    adjustmentMode: String(r.adjustment_mode),
    isFinal: Boolean(r.is_final),
    fetchedAt: String(r.fetched_at),
  }));
}

function loadCandlesDaily(
  db: DatabaseSync,
  instrumentId: string,
  adjustmentMode: AdjustmentMode
): DailyCandle[] {
  const rows = db
    .prepare(
      `SELECT instrument_id, symbol, exchange, session_date, open, high, low, close, volume,
              source, adjustment_mode, is_final, fetched_at
       FROM daily_candles
       WHERE instrument_id = ? AND adjustment_mode = ?
       ORDER BY session_date ASC`
    )
    .all(instrumentId, adjustmentMode) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    instrumentId: String(r.instrument_id),
    symbol: String(r.symbol),
    exchange: String(r.exchange),
    timeframe: '1d',
    candleStart: `${String(r.session_date)}T03:45:00.000Z`,
    candleEnd: `${String(r.session_date)}T10:00:00.000Z`,
    durationMinutes: 375,
    sessionDate: String(r.session_date),
    open: Number(r.open),
    high: Number(r.high),
    low: Number(r.low),
    close: Number(r.close),
    volume: Number(r.volume),
    source: String(r.source),
    adjustmentMode: String(r.adjustment_mode),
    isFinal: Boolean(r.is_final),
    fetchedAt: String(r.fetched_at),
  }));
}

function loadBenchmarkDaily(db: DatabaseSync, symbol: string): BenchmarkCandle[] {
  const rows = db
    .prepare(
      `SELECT symbol, exchange, session_date, open, high, low, close, volume, source, is_final, fetched_at
       FROM benchmark_candles
       WHERE symbol = ?
       ORDER BY session_date ASC`
    )
    .all(symbol) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    symbol: String(r.symbol),
    exchange: String(r.exchange),
    timeframe: '1d',
    candleStart: `${String(r.session_date)}T03:45:00.000Z`,
    candleEnd: `${String(r.session_date)}T10:00:00.000Z`,
    durationMinutes: 375,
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

function loadPriorChandelierState(
  db: DatabaseSync,
  instrumentId: string,
  timeframe: Timeframe,
  mode: V6CalculationMode
): ChandelierPersistedState | null {
  const row = db
    .prepare(
      `SELECT state_json FROM v6_indicator_states
       WHERE instrument_id = ? AND indicator_id = 'CHANDELIER_EXIT' AND timeframe = ? AND calculation_mode = ?`
    )
    .get(instrumentId, timeframe, mode) as { state_json: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.state_json) as ChandelierPersistedState;
  } catch {
    return null;
  }
}

export function evaluateSingleStockV6(
  db: DatabaseSync,
  instrument: {
    id: string;
    symbol: string;
    companyName: string;
    exchange: string;
    sector: string | null;
  },
  context: {
    scanJobId: string;
    evaluatedAt: string;
    now: Date;
    adjustmentMode: AdjustmentMode;
    calculationMode: V6CalculationMode;
    isHistoricalSnapshot: boolean;
    benchmarkSymbol: string;
    benchmarkDaily: BenchmarkCandle[];
    benchmarkWeekly: BenchmarkCandle[];
    parityStatusByIndicator?: Record<string, string>;
  }
): {
  record: V6StockDecisionRecord;
  zonesToPersist: StructuralZone[];
  cePersistedState: ChandelierPersistedState | null;
  freshnessRows: TimeframeFreshnessReport[];
  lifecycleEvents: Array<{ eventType: string; eventTime: string; price: number | null; reason: string }>;
} {
  const candles30m = loadCandles30m(db, instrument.id, context.adjustmentMode);
  const { candles: candles2h } = aggregate30mToNse2h(candles30m, { nowMs: context.now.getTime() });
  let candles1d = loadCandlesDaily(db, instrument.id, context.adjustmentMode);

  // Merge any completed today's daily bar derived from 30m if daily_candles doesn't have it yet
  const derivedDaily = aggregate30mToDaily(candles30m);
  if (derivedDaily.length > 0) {
    const existingDates = new Set(candles1d.map((c) => c.sessionDate));
    const additions = derivedDaily.filter((d) => !existingDates.has(d.sessionDate) && d.isFinal);
    if (additions.length > 0) {
      candles1d = [...candles1d, ...additions].sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));
    }
  }
  const candles1w = aggregateDailyToWeekly(candles1d);

  // Evaluate authoritative freshness strictly against NSE exchange calendar (fixes Problem 1!)
  const last30m = candles30m.length > 0 ? candles30m[candles30m.length - 1] : null;
  const last2h = candles2h.length > 0 ? candles2h[candles2h.length - 1] : null;
  const last1d = candles1d.length > 0 ? candles1d[candles1d.length - 1] : null;
  const last1w = candles1w.length > 0 ? candles1w[candles1w.length - 1] : null;

  const f30m = evaluateTimeframeFreshness({
    timeframe: '30m',
    actualCandleStart: last30m?.candleStart ?? null,
    actualSessionDate: last30m?.sessionDate ?? null,
    barCount: candles30m.length,
    requiredMinBars: V6_CONFIG.minimumHistoryByIndicator.CHANDELIER_EXIT['30m'],
    now: context.now,
    provider: last30m?.source ?? null,
  });
  const f2h = evaluateTimeframeFreshness({
    timeframe: '2h',
    actualCandleStart: last2h?.candleStart ?? null,
    actualSessionDate: last2h?.sessionDate ?? null,
    barCount: candles2h.length,
    requiredMinBars: V6_CONFIG.minimumHistoryByIndicator.LUXALGO_SR['2h'],
    now: context.now,
    provider: last2h?.source ?? null,
  });
  const f1d = evaluateTimeframeFreshness({
    timeframe: '1d',
    actualCandleStart: last1d ? (last1d.candleStart ?? `${last1d.sessionDate}T03:45:00.000Z`) : null,
    actualSessionDate: last1d?.sessionDate ?? null,
    barCount: candles1d.length,
    requiredMinBars: V6_CONFIG.minimumHistoryByIndicator.DAILY_SWING_PRO['1d'],
    now: context.now,
    provider: last1d?.source ?? null,
  });
  const f1w = evaluateTimeframeFreshness({
    timeframe: '1w',
    actualCandleStart: last1w ? (last1w.candleStart ?? `${last1w.sessionDate}T03:45:00.000Z`) : null,
    actualSessionDate: last1w?.sessionDate ?? null,
    barCount: candles1w.length,
    requiredMinBars: V6_CONFIG.minimumHistoryByIndicator.MANSFIELD_RS['1w'],
    now: context.now,
    provider: last1w?.source ?? null,
  });

  const freshnessMap: Record<string, TimeframeFreshnessReport> = {
    '30m': f30m,
    '2h': f2h,
    '1d': f1d,
    '1w': f1w,
  };

  // Run all 6 V6 indicators (zero Squeeze Momentum)
  const dspOut = evaluateDailySwingProV6(candles1d, {
    mode: context.calculationMode,
    timeframe: '1d',
    deliveryOnly: V6_CONFIG.deliveryModeDefault,
  });
  const dsp2hOut =
    candles2h.length >= 205
      ? evaluateDailySwingProV6(candles2h, {
          mode: context.calculationMode,
          timeframe: '2h',
          deliveryOnly: V6_CONFIG.deliveryModeDefault,
        })
      : null;
  const dsp30mOut =
    candles30m.length >= 205
      ? evaluateDailySwingProV6(candles30m, {
          mode: context.calculationMode,
          timeframe: '30m',
          deliveryOnly: V6_CONFIG.deliveryModeDefault,
        })
      : null;

  const oatOut = evaluateOatMinervini(
    candles1d,
    context.benchmarkDaily,
    { ...DEFAULT_OAT_PARAMS, benchmarkSymbol: context.benchmarkSymbol },
    { mode: context.calculationMode, expectedTimeframe: '1d' }
  );

  const sr2hOut = evaluateLuxAlgoSR(candles2h, DEFAULT_LUXALGO_SR_PARAMS, {
    mode: context.calculationMode,
    expectedTimeframe: '2h',
  });
  const sr1dOut = evaluateLuxAlgoSR(candles1d, DEFAULT_LUXALGO_SR_PARAMS, {
    mode: context.calculationMode,
    expectedTimeframe: '1d',
  });
  const sr1wOut = evaluateLuxAlgoSR(candles1w, DEFAULT_LUXALGO_SR_PARAMS, {
    mode: context.calculationMode,
    expectedTimeframe: '1w',
  });

  const mrsOut = evaluateMansfieldRsV6(candles1w, context.benchmarkWeekly, {
    mode: context.calculationMode,
    timeframe: '1w',
    benchmarkSymbol: context.benchmarkSymbol,
    smoothingLength: 52,
  });

  const priorCeState = loadPriorChandelierState(db, instrument.id, '2h', context.calculationMode);
  const ce2hOut = evaluateChandelierExitV6(candles2h, {
    mode: context.calculationMode,
    timeframe: '2h',
    priorState: priorCeState,
  });

  const vcpOut = evaluateVcpMinerviniV6(candles1d, {
    mode: context.calculationMode,
    timeframe: '1d',
  });

  // Tag each indicator's dataQuality with its timeframe's authoritative freshness status
  dspOut.result.dataQuality = dspOut.result.isValid ? f1d.status : dspOut.result.dataQuality;
  oatOut.result.dataQuality = oatOut.result.isValid ? f1d.status : oatOut.result.dataQuality;
  sr2hOut.result.dataQuality = sr2hOut.result.isValid ? f2h.status : sr2hOut.result.dataQuality;
  mrsOut.result.dataQuality = mrsOut.result.isValid ? f1w.status : mrsOut.result.dataQuality;
  ce2hOut.result.dataQuality = ce2hOut.result.isValid ? f2h.status : ce2hOut.result.dataQuality;
  vcpOut.result.dataQuality = vcpOut.result.isValid ? f1d.status : vcpOut.result.dataQuality;

  const existingPosition = loadActiveResearchPosition(db, instrument.symbol);

  const latestDaily = candles1d.length > 0 ? candles1d[candles1d.length - 1] : null;
  const prevDaily = candles1d.length > 1 ? candles1d[candles1d.length - 2] : null;
  const latestIntraday = candles30m.length > 0 ? candles30m[candles30m.length - 1] : null;

  // Overall parity verification summary for this stock
  const parityStatus =
    context.parityStatusByIndicator && Object.values(context.parityStatusByIndicator).some((s) => s === 'PASS')
      ? 'PARTIALLY_VERIFIED'
      : 'NOT_YET_VERIFIED';

  const decision = evaluateV6StockDecision({
    scanJobId: context.scanJobId,
    evaluatedAt: context.evaluatedAt,
    calculationMode: context.calculationMode,
    isHistoricalSnapshot: context.isHistoricalSnapshot,
    instrument,
    latestDailyCandle: latestDaily,
    prevDailyCandle: prevDaily,
    latestIntradayCandle: latestIntraday,
    timeframeFreshness: freshnessMap,
    modules: {
      dsp: dspOut.result,
      dspTactical30m: dsp30mOut?.result ?? null,
      dspTactical2h: dsp2hOut?.result ?? null,
      oat: oatOut.result,
      sr: sr2hOut.result,
      srDaily: sr1dOut.result,
      srWeekly: sr1wOut.result,
      mrs: mrsOut.result,
      ce: ce2hOut.result,
      vcp: vcpOut.result,
    },
    structuralZones: {
      nearestOverhead2h: sr2hOut.nearestOverheadResistance,
      nearestSupport2h: sr2hOut.nearestUnderlyingSupport,
      nearestOverheadDaily: sr1dOut.nearestOverheadResistance,
      nearestSupportDaily: sr1dOut.nearestUnderlyingSupport,
      nearestOverheadWeekly: sr1wOut.nearestOverheadResistance,
    },
    existingPosition,
    parityVerificationStatus: parityStatus,
  });

  const zonesToPersist = [
    ...sr2hOut.zones.slice(-8),
    ...sr1dOut.zones.slice(-6),
    ...sr1wOut.zones.slice(-4),
  ];

  return {
    record: decision.record,
    zonesToPersist,
    cePersistedState: ce2hOut.persistedState,
    freshnessRows: [f30m, f2h, f1d, f1w],
    lifecycleEvents: decision.lifecycle.events,
  };
}

export function runV6MultiTimeframeScan(
  db: DatabaseSync,
  options?: RunV6ScanOptions
): V6ScanRunSummary {
  const now = options?.now ?? new Date();
  const evaluatedAt = now.toISOString();
  const universeId = (options?.universeId ?? 'NIFTY_500').trim().toUpperCase();
  const calculationMode: V6CalculationMode = options?.calculationMode ?? V6_CONFIG.defaultMode;
  const isHistoricalSnapshot = options?.isHistoricalSnapshot ?? false;
  const persistResults = options?.persistResults ?? true;
  const scanJobId = `v6scan_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

  const adjustmentMode =
    ((
      db.prepare(`SELECT value FROM app_settings WHERE key = 'adjustment_mode'`).get() as
        | { value: string }
        | undefined
    )?.value as AdjustmentMode | undefined) ?? 'TRADINGVIEW_ADJUSTED';

  // Load benchmark: NIFTY500 primary, fallback NIFTY50
  let benchmarkSymbol: string = V6_CONFIG.operationalBenchmark;
  let benchmarkDaily = loadBenchmarkDaily(db, 'NIFTY500');
  if (benchmarkDaily.length < 60) {
    const nifty50Daily = loadBenchmarkDaily(db, 'NIFTY50');
    if (nifty50Daily.length > benchmarkDaily.length) {
      benchmarkSymbol = V6_CONFIG.fallbackBenchmark;
      benchmarkDaily = nifty50Daily;
    }
  }
  const benchmarkWeekly = aggregateBenchmarkDailyToWeekly(benchmarkDaily);

  let instrumentIds: string[];
  if (options?.symbols && options.symbols.length > 0) {
    instrumentIds = options.symbols.map((s) => `NSE:${s.trim().toUpperCase()}`);
  } else {
    instrumentIds = getUniverseInstrumentIds(db, universeId);
  }

  const instStmt = db.prepare(
    `SELECT id, symbol, company_name, exchange, sector FROM instruments WHERE id = ?`
  );

  const records: V6StockDecisionRecord[] = [];
  const classificationCounts: Record<string, number> = {};
  let freshCount = 0;
  let staleCount = 0;
  let incompleteCount = 0;
  let insufficientCount = 0;

  const insertScanStmt = db.prepare(`
    INSERT OR REPLACE INTO v6_scan_results (
      scan_job_id, engine_version, calculation_mode, is_historical_snapshot,
      evaluated_at, instrument_id, symbol, classification, setup_category,
      opportunity_score, data_quality_state, position_state, payload_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertSnapStmt = db.prepare(`
    INSERT OR REPLACE INTO v6_indicator_snapshots (
      scan_job_id, instrument_id, symbol, indicator_id, timeframe,
      calculation_mode, candle_start, trend_state, setup_state, fresh_event,
      data_quality, is_valid, result_json, calculated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const upsertStateStmt = db.prepare(`
    INSERT OR REPLACE INTO v6_indicator_states (
      instrument_id, indicator_id, timeframe, calculation_mode,
      last_candle_start, state_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const upsertFreshStmt = db.prepare(`
    INSERT OR REPLACE INTO v6_data_freshness (
      instrument_id, symbol, timeframe, expected_candle_start,
      actual_candle_start, actual_candle_end, bar_count, required_min_bars,
      lag_trading_slots, status, provider, checked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const upsertZoneStmt = db.prepare(`
    INSERT OR REPLACE INTO v6_structural_zones (
      id, instrument_id, symbol, timeframe, zone_type, price_level,
      upper_bound, lower_bound, origin_timestamp, confirmation_timestamp,
      tests_count, retests_count, broken_out, invalidated, is_price_sweep_zone, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertEventStmt = db.prepare(`
    INSERT OR IGNORE INTO v6_indicator_events (
      instrument_id, symbol, indicator_id, timeframe, event_type,
      event_timestamp, confirmation_timestamp, price, details_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  if (persistResults) db.exec('BEGIN');
  try {
    for (const id of instrumentIds) {
      const row = instStmt.get(id) as
        | { id: string; symbol: string; company_name: string; exchange: string; sector: string | null }
        | undefined;
      const inst = row
        ? {
            id: row.id,
            symbol: row.symbol,
            companyName: row.company_name,
            exchange: row.exchange,
            sector: row.sector,
          }
        : {
            id,
            symbol: id.includes(':') ? id.split(':')[1] : id,
            companyName: id.includes(':') ? id.split(':')[1] : id,
            exchange: 'NSE',
            sector: null,
          };

      const evalOut = evaluateSingleStockV6(db, inst, {
        scanJobId,
        evaluatedAt,
        now,
        adjustmentMode,
        calculationMode,
        isHistoricalSnapshot,
        benchmarkSymbol,
        benchmarkDaily,
        benchmarkWeekly,
      });

      const rec = evalOut.record;
      records.push(rec);

      classificationCounts[rec.classification] = (classificationCounts[rec.classification] ?? 0) + 1;
      if (rec.dataQualityState === 'FRESH') freshCount++;
      else if (rec.dataQualityState === 'STALE' || rec.dataQualityState === 'DELAYED') staleCount++;
      else if (rec.dataQualityState === 'INSUFFICIENT_HISTORY') insufficientCount++;
      else incompleteCount++;

      if (persistResults) {
        insertScanStmt.run(
          scanJobId,
          V6_CONFIG.engineVersion,
          calculationMode,
          isHistoricalSnapshot ? 1 : 0,
          evaluatedAt,
          inst.id,
          inst.symbol,
          rec.classification,
          rec.setupCategory,
          rec.opportunityScore,
          rec.dataQualityState,
          rec.positionState,
          JSON.stringify(rec)
        );

        const mods = [
          rec.modules.dsp,
          rec.modules.oat,
          rec.modules.sr,
          rec.modules.mrs,
          rec.modules.ce,
          rec.modules.vcp,
        ];
        for (const m of mods) {
          insertSnapStmt.run(
            scanJobId,
            inst.id,
            inst.symbol,
            m.indicatorId,
            m.timeframe,
            m.calculationMode,
            m.candleStart,
            m.trendState,
            m.setupState,
            m.freshEvent,
            m.dataQuality,
            m.isValid ? 1 : 0,
            JSON.stringify(m),
            evaluatedAt
          );
          if (m.freshEvent && m.eventTimestamp) {
            insertEventStmt.run(
              inst.id,
              inst.symbol,
              m.indicatorId,
              m.timeframe,
              m.freshEvent,
              m.eventTimestamp,
              m.confirmationTimestamp,
              rec.latestPrice,
              JSON.stringify({ shortLabel: m.shortLabel, metrics: m.metrics }),
              evaluatedAt
            );
          }
        }

        if (evalOut.cePersistedState) {
          upsertStateStmt.run(
            inst.id,
            'CHANDELIER_EXIT',
            evalOut.cePersistedState.timeframe,
            calculationMode,
            evalOut.cePersistedState.lastCandleStart,
            JSON.stringify(evalOut.cePersistedState),
            evaluatedAt
          );
        }

        for (const fr of evalOut.freshnessRows) {
          upsertFreshStmt.run(
            inst.id,
            inst.symbol,
            fr.timeframe,
            fr.expectedCandleStart,
            fr.actualCandleStart,
            fr.expectedCandleEnd,
            fr.barCount,
            fr.requiredMinBars,
            fr.lagTradingSlots,
            fr.status,
            fr.provider,
            evaluatedAt
          );
        }

        for (const z of evalOut.zonesToPersist) {
          upsertZoneStmt.run(
            `${inst.symbol}_${z.id}`,
            inst.id,
            inst.symbol,
            z.timeframe,
            z.zoneType,
            z.priceLevel,
            z.upperBound,
            z.lowerBound,
            z.originTimestamp,
            z.confirmationTimestamp,
            z.testsCount,
            z.retestsCount,
            z.brokenOut ? 1 : 0,
            z.invalidated ? 1 : 0,
            z.isPriceSweepZone ? 1 : 0,
            evaluatedAt
          );
        }

        persistLifecycleUpdate(db, rec.position, evalOut.lifecycleEvents);
      }
    }

    if (persistResults) {
      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ('v6_latest_scan_job_id', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).run(scanJobId, evaluatedAt);
      db.exec('COMMIT');
    }
  } catch (err) {
    if (persistResults) db.exec('ROLLBACK');
    throw err;
  }

  // Sort records deterministically by classification priority then opportunityScore DESC
  records.sort((a, b) => {
    const pa = classificationPriority(a.classification);
    const pb = classificationPriority(b.classification);
    if (pa !== pb) return pa - pb;
    if (b.opportunityScore !== a.opportunityScore) return b.opportunityScore - a.opportunityScore;
    return a.symbol.localeCompare(b.symbol);
  });

  return {
    scanJobId,
    engineVersion: V6_CONFIG.engineVersion,
    calculationMode,
    universeId,
    isHistoricalSnapshot,
    evaluatedAt,
    totalInstruments: records.length,
    freshCount,
    staleCount,
    incompleteCount,
    insufficientCount,
    benchmarkUsed: benchmarkSymbol,
    classificationCounts,
    records,
  };
}

function classificationPriority(c: string): number {
  switch (c) {
    case 'STRONG_BUY_CANDIDATE': return 1;
    case 'BUY_CANDIDATE': return 2;
    case 'BREAKOUT_READY': return 3;
    case 'ACTIVE_LONG': return 4;
    case 'HOLD': return 5;
    case 'REDUCE': return 6;
    case 'EXIT': return 7;
    case 'SETUP_FORMING': return 8;
    case 'WATCHLIST': return 9;
    case 'BEARISH_WATCH': return 10;
    case 'NEUTRAL': return 11;
    case 'AVOID': return 12;
    case 'STALE_DATA': return 13;
    case 'INSUFFICIENT_DATA': return 14;
    default: return 15;
  }
}

export function getLatestV6ScanResults(
  db: DatabaseSync,
  options?: { scanJobId?: string; classification?: string; limit?: number }
): {
  scanJobId: string | null;
  evaluatedAt: string | null;
  isHistoricalSnapshot: boolean;
  engineVersion: string;
  records: V6StockDecisionRecord[];
  counts: {
    total: number;
    fresh: number;
    stale: number;
    incomplete: number;
    insufficient: number;
    byClassification: Record<string, number>;
  };
} {
  let jobId = options?.scanJobId ?? null;
  if (!jobId) {
    const setting = db
      .prepare(`SELECT value FROM app_settings WHERE key = 'v6_latest_scan_job_id'`)
      .get() as { value: string } | undefined;
    jobId = setting?.value ?? null;
  }
  if (!jobId) {
    const latestRow = db
      .prepare(`SELECT scan_job_id FROM v6_scan_results ORDER BY evaluated_at DESC LIMIT 1`)
      .get() as { scan_job_id: string } | undefined;
    jobId = latestRow?.scan_job_id ?? null;
  }

  if (!jobId) {
    return {
      scanJobId: null,
      evaluatedAt: null,
      isHistoricalSnapshot: false,
      engineVersion: V6_CONFIG.engineVersion,
      records: [],
      counts: { total: 0, fresh: 0, stale: 0, incomplete: 0, insufficient: 0, byClassification: {} },
    };
  }

  const rows = db
    .prepare(
      `SELECT payload_json, evaluated_at, is_historical_snapshot, data_quality_state, classification
       FROM v6_scan_results
       WHERE scan_job_id = ?
       ORDER BY opportunity_score DESC`
    )
    .all(jobId) as Array<{
    payload_json: string;
    evaluated_at: string;
    is_historical_snapshot: number;
    data_quality_state: string;
    classification: string;
  }>;

  const allRecords: V6StockDecisionRecord[] = [];
  const byClassification: Record<string, number> = {};
  let fresh = 0;
  let stale = 0;
  let incomplete = 0;
  let insufficient = 0;

  for (const r of rows) {
    const parsed = JSON.parse(r.payload_json) as V6StockDecisionRecord;
    allRecords.push(parsed);
    byClassification[r.classification] = (byClassification[r.classification] ?? 0) + 1;
    if (r.data_quality_state === 'FRESH') fresh++;
    else if (r.data_quality_state === 'STALE' || r.data_quality_state === 'DELAYED') stale++;
    else if (r.data_quality_state === 'INSUFFICIENT_HISTORY') insufficient++;
    else incomplete++;
  }

  allRecords.sort((a, b) => {
    const pa = classificationPriority(a.classification);
    const pb = classificationPriority(b.classification);
    if (pa !== pb) return pa - pb;
    if (b.opportunityScore !== a.opportunityScore) return b.opportunityScore - a.opportunityScore;
    return a.symbol.localeCompare(b.symbol);
  });

  const filtered = options?.classification
    ? allRecords.filter((r) => r.classification === options.classification)
    : allRecords;

  return {
    scanJobId: jobId,
    evaluatedAt: rows[0]?.evaluated_at ?? null,
    isHistoricalSnapshot: Boolean(rows[0]?.is_historical_snapshot),
    engineVersion: V6_CONFIG.engineVersion,
    records: options?.limit ? filtered.slice(0, options.limit) : filtered,
    counts: {
      total: allRecords.length,
      fresh,
      stale,
      incomplete,
      insufficient,
      byClassification,
    },
  };
}
