/**
 * MarketLens V7 — Non-Destructive SQLite Persistence Layer.
 *
 * Manages:
 *  - v7_setups (frozen watch plans with 3-session NSE expiry)
 *  - v7_evaluations (latest deterministic evaluation per symbol)
 *  - v7_events (immutable symbol event log)
 *  - v7_alerts (atomic idempotent deduplicated alerts)
 *  - v7_coverage_diagnostics (per-symbol per-timeframe diagnostics)
 *  - v7_sync_jobs (resumable backfill progress)
 *  - v7_parameters (versioned V7 setup rules)
 *  - Open tracked / simulated positions in existing `v6_research_positions` (additive `is_simulation`)
 */

import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { V6ResearchPosition } from '../../types.ts';
import { getDefaultV7SetupParams, V7_CONFIG, type V7SetupParams } from './config.ts';
import { sortV7Evaluations } from './evaluator.ts';
import type {
  V7CoverageDiagnostic,
  V7CoverageSummary,
  V7FailureCategory,
  V7ImmutableEvent,
  V7SetupPlan,
  V7SymbolEvaluation,
  V7SyncProgress,
} from './types.ts';

export interface V7PersistedAlert {
  id: number;
  dedupeKey: string;
  symbol: string;
  alertType: string;
  title: string;
  message: string;
  eventTime: string;
  price: number | null;
  triggerPrice: number | null;
  resistancePrice: number | null;
  invalidationPrice: number | null;
  acknowledged: boolean;
  createdAt: string;
}

export function getLatestV7Parameters(db: DatabaseSync): {
  version: number;
  label: string;
  params: V7SetupParams;
  createdAt: string;
} {
  const defaults = getDefaultV7SetupParams();
  const row = db
    .prepare(`SELECT version, label, params_json, created_at FROM v7_parameters ORDER BY version DESC LIMIT 1`)
    .get() as
    | { version: number; label: string; params_json: string; created_at: string }
    | undefined;

  if (!row) {
    const now = new Date().toISOString();
    const res = db
      .prepare(`INSERT INTO v7_parameters (label, params_json, created_at) VALUES (?, ?, ?)`)
      .run('MarketLens V7 Defaults', JSON.stringify(defaults), now);
    return {
      version: Number(res.lastInsertRowid ?? 1),
      label: 'MarketLens V7 Defaults',
      params: defaults,
      createdAt: now,
    };
  }

  try {
    const parsed = JSON.parse(row.params_json) as Partial<V7SetupParams>;
    return {
      version: row.version,
      label: row.label,
      params: { ...defaults, ...parsed },
      createdAt: row.created_at,
    };
  } catch {
    return {
      version: row.version,
      label: row.label,
      params: defaults,
      createdAt: row.created_at,
    };
  }
}

export function saveV7Parameters(
  db: DatabaseSync,
  updates: Partial<V7SetupParams> | { resetToDefaults: true },
  label = 'Custom V7 Parameters'
): ReturnType<typeof getLatestV7Parameters> {
  const defaults = getDefaultV7SetupParams();
  const next =
    'resetToDefaults' in updates && updates.resetToDefaults
      ? defaults
      : { ...getLatestV7Parameters(db).params, ...updates };
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO v7_parameters (label, params_json, created_at) VALUES (?, ?, ?)`).run(
    'resetToDefaults' in updates && updates.resetToDefaults ? 'MarketLens V7 Defaults' : label,
    JSON.stringify(next),
    now
  );
  return getLatestV7Parameters(db);
}

export function loadActiveV7Setup(db: DatabaseSync, symbol: string): V7SetupPlan | null {
  const row = db
    .prepare(
      `SELECT * FROM v7_setups
       WHERE symbol = ? AND status = 'ACTIVE'
       ORDER BY updated_at DESC LIMIT 1`
    )
    .get(symbol.toUpperCase()) as Record<string, unknown> | undefined;

  if (!row) return null;
  return {
    id: String(row.id),
    symbol: String(row.symbol),
    setupType: String(row.setup_type) as 'TIGHT_BASE' | 'PULLBACK',
    status: String(row.status) as V7SetupPlan['status'],
    createdAt: String(row.created_at),
    createdSessionDate: String(row.created_session_date),
    expiresAfterSession: String(row.expires_after_session),
    sessionsRemaining: 0,
    nextTriggerLevel: Number(row.next_trigger_level),
    mainPivot: Number(row.main_pivot),
    pivotSource: String(row.pivot_source),
    invalidationLevel: Number(row.invalidation_level),
    supportReference: row.support_reference !== null ? Number(row.support_reference) : null,
    supportSource: row.support_source ? String(row.support_source) : null,
    roomToResistancePct: row.room_to_resistance_pct !== null ? Number(row.room_to_resistance_pct) : null,
    rewardToRisk: row.reward_to_risk !== null ? Number(row.reward_to_risk) : null,
    triggeredAt: row.triggered_at ? String(row.triggered_at) : null,
    triggeredPrice: row.triggered_price !== null ? Number(row.triggered_price) : null,
    triggerCandleStart: row.trigger_candle_start ? String(row.trigger_candle_start) : null,
    invalidationReason: row.invalidation_reason ? String(row.invalidation_reason) : null,
  };
}

export function upsertV7SetupPlan(db: DatabaseSync, plan: V7SetupPlan): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO v7_setups (
      id, symbol, setup_type, status, created_at, created_session_date,
      expires_after_session, next_trigger_level, main_pivot, pivot_source,
      invalidation_level, support_reference, support_source, room_to_resistance_pct,
      reward_to_risk, triggered_at, triggered_price, trigger_candle_start,
      invalidation_reason, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      status = excluded.status,
      triggered_at = excluded.triggered_at,
      triggered_price = excluded.triggered_price,
      trigger_candle_start = excluded.trigger_candle_start,
      invalidation_reason = excluded.invalidation_reason,
      updated_at = excluded.updated_at`
  ).run(
    plan.id,
    plan.symbol,
    plan.setupType,
    plan.status,
    plan.createdAt,
    plan.createdSessionDate,
    plan.expiresAfterSession,
    plan.nextTriggerLevel,
    plan.mainPivot,
    plan.pivotSource,
    plan.invalidationLevel,
    plan.supportReference,
    plan.supportSource,
    plan.roomToResistancePct,
    plan.rewardToRisk,
    plan.triggeredAt,
    plan.triggeredPrice,
    plan.triggerCandleStart,
    plan.invalidationReason,
    now
  );
}

export function upsertV7CoverageDiagnostics(
  db: DatabaseSync,
  diagnostics: V7CoverageDiagnostic[]
): void {
  const now = new Date().toISOString();
  const stmt = db.prepare(
    `INSERT INTO v7_coverage_diagnostics (
      instrument_id, symbol, timeframe, bars_available, bars_required,
      expected_timestamp, received_timestamp, provider, failure_category,
      failure_detail, lag_trading_slots, last_sync_attempt_at, last_sync_success_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(instrument_id, timeframe) DO UPDATE SET
      bars_available = excluded.bars_available,
      bars_required = excluded.bars_required,
      expected_timestamp = excluded.expected_timestamp,
      received_timestamp = excluded.received_timestamp,
      provider = excluded.provider,
      failure_category = excluded.failure_category,
      failure_detail = excluded.failure_detail,
      lag_trading_slots = excluded.lag_trading_slots,
      last_sync_attempt_at = COALESCE(excluded.last_sync_attempt_at, v7_coverage_diagnostics.last_sync_attempt_at),
      last_sync_success_at = COALESCE(excluded.last_sync_success_at, v7_coverage_diagnostics.last_sync_success_at),
      updated_at = excluded.updated_at`
  );

  for (const d of diagnostics) {
    stmt.run(
      d.instrumentId,
      d.symbol,
      d.timeframe,
      d.barsAvailable,
      d.barsRequired,
      d.expectedTimestamp,
      d.receivedTimestamp,
      d.provider,
      d.failureCategory,
      d.failureDetail,
      d.lagTradingSlots,
      d.lastSyncAttemptAt,
      d.lastSyncSuccessAt,
      now
    );
  }
}

export function persistV7Evaluation(
  db: DatabaseSync,
  evaluation: V7SymbolEvaluation,
  options: { scanId: string; emitAlerts?: boolean }
): { alertsInserted: number } {
  const now = new Date().toISOString();

  if (evaluation.activePlan) {
    upsertV7SetupPlan(db, evaluation.activePlan);
  }

  // Persist immutable events (idempotent via PRIMARY KEY event_key)
  const insertEvent = db.prepare(
    `INSERT OR IGNORE INTO v7_events (
      event_key, symbol, event_type, event_time, session_date,
      candle_timestamp, price, summary, details_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const ev of evaluation.events) {
    insertEvent.run(
      ev.eventKey,
      ev.symbol,
      ev.eventType,
      ev.eventTime,
      ev.sessionDate,
      ev.candleTimestamp,
      ev.price,
      ev.summary,
      JSON.stringify(ev.details),
      now
    );
  }

  // Persist alerts atomically & idempotently ONLY when live & non-cached
  let alertsInserted = 0;
  if (options.emitAlerts && !evaluation.eligibility.isCachedSnapshot) {
    const insertAlert = db.prepare(
      `INSERT OR IGNORE INTO v7_alerts (
        dedupe_key, symbol, alert_type, title, message, event_time,
        price, trigger_price, resistance_price, invalidation_price,
        acknowledged, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
    );
    for (const a of evaluation.alertCandidates) {
      const info = insertAlert.run(
        a.dedupeKey,
        a.symbol,
        a.alertType,
        a.title,
        a.message,
        a.eventTime,
        a.price,
        a.triggerPrice,
        a.resistancePrice,
        a.invalidationPrice,
        now
      );
      if (Number(info.changes ?? 0) > 0) alertsInserted++;
    }
  }

  db.prepare(
    `INSERT INTO v7_evaluations (
      symbol, instrument_id, scan_id, dashboard_group, status, setup_type,
      early_opportunity_score, trend_strength, watch_eligible, trigger_eligible,
      is_cached_snapshot, evaluated_at, payload_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(symbol) DO UPDATE SET
      scan_id = excluded.scan_id,
      dashboard_group = excluded.dashboard_group,
      status = excluded.status,
      setup_type = excluded.setup_type,
      early_opportunity_score = excluded.early_opportunity_score,
      trend_strength = excluded.trend_strength,
      watch_eligible = excluded.watch_eligible,
      trigger_eligible = excluded.trigger_eligible,
      is_cached_snapshot = excluded.is_cached_snapshot,
      evaluated_at = excluded.evaluated_at,
      payload_json = excluded.payload_json`
  ).run(
    evaluation.symbol,
    evaluation.instrumentId,
    options.scanId,
    evaluation.dashboardGroup,
    evaluation.status,
    evaluation.setupType,
    evaluation.scores.earlyOpportunityScore,
    evaluation.scores.trendStrength,
    evaluation.eligibility.watchEligible ? 1 : 0,
    evaluation.eligibility.triggerEligible ? 1 : 0,
    evaluation.eligibility.isCachedSnapshot ? 1 : 0,
    evaluation.evaluatedAt,
    JSON.stringify(evaluation)
  );

  upsertV7CoverageDiagnostics(db, [
    evaluation.eligibility.timeframes['1d'],
    evaluation.eligibility.timeframes['1w'],
    evaluation.eligibility.timeframes['2h'],
    evaluation.eligibility.timeframes['30m'],
  ]);

  return { alertsInserted };
}

export function loadAllV7Evaluations(db: DatabaseSync): V7SymbolEvaluation[] {
  const rows = db.prepare(`SELECT payload_json FROM v7_evaluations`).all() as Array<{
    payload_json: string;
  }>;
  const out: V7SymbolEvaluation[] = [];
  for (const r of rows) {
    try {
      out.push(JSON.parse(r.payload_json) as V7SymbolEvaluation);
    } catch {
      // skip corrupt row
    }
  }
  return sortV7Evaluations(out);
}

export function loadV7EvaluationBySymbol(
  db: DatabaseSync,
  symbol: string
): V7SymbolEvaluation | null {
  const row = db
    .prepare(`SELECT payload_json FROM v7_evaluations WHERE symbol = ?`)
    .get(symbol.toUpperCase()) as { payload_json: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.payload_json) as V7SymbolEvaluation;
  } catch {
    return null;
  }
}

export function loadV7EventsForSymbol(
  db: DatabaseSync,
  symbol: string,
  limit = 40
): V7ImmutableEvent[] {
  const rows = db
    .prepare(
      `SELECT event_key, symbol, event_type, event_time, session_date,
              candle_timestamp, price, summary, details_json
       FROM v7_events
       WHERE symbol = ?
       ORDER BY event_time DESC
       LIMIT ?`
    )
    .all(symbol.toUpperCase(), limit) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    eventKey: String(r.event_key),
    symbol: String(r.symbol),
    eventType: String(r.event_type) as V7ImmutableEvent['eventType'],
    eventTime: String(r.event_time),
    sessionDate: String(r.session_date),
    candleTimestamp: r.candle_timestamp ? String(r.candle_timestamp) : null,
    price: r.price !== null ? Number(r.price) : null,
    summary: String(r.summary),
    details: JSON.parse(String(r.details_json || '{}')),
  }));
}

export function listV7Alerts(
  db: DatabaseSync,
  options?: { limit?: number; onlyUnacknowledged?: boolean }
): V7PersistedAlert[] {
  const limit = Math.min(200, Math.max(1, options?.limit ?? 50));
  const where = options?.onlyUnacknowledged ? 'WHERE acknowledged = 0' : '';
  const rows = db
    .prepare(
      `SELECT id, dedupe_key, symbol, alert_type, title, message, event_time,
              price, trigger_price, resistance_price, invalidation_price,
              acknowledged, created_at
       FROM v7_alerts ${where}
       ORDER BY created_at DESC
       LIMIT ?`
    )
    .all(limit) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    id: Number(r.id),
    dedupeKey: String(r.dedupe_key),
    symbol: String(r.symbol),
    alertType: String(r.alert_type),
    title: String(r.title),
    message: String(r.message),
    eventTime: String(r.event_time),
    price: r.price !== null ? Number(r.price) : null,
    triggerPrice: r.trigger_price !== null ? Number(r.trigger_price) : null,
    resistancePrice: r.resistance_price !== null ? Number(r.resistance_price) : null,
    invalidationPrice: r.invalidation_price !== null ? Number(r.invalidation_price) : null,
    acknowledged: Boolean(r.acknowledged),
    createdAt: String(r.created_at),
  }));
}

export function acknowledgeV7Alerts(db: DatabaseSync, ids?: number[]): number {
  if (ids && ids.length > 0) {
    const placeholders = ids.map(() => '?').join(',');
    const info = db
      .prepare(`UPDATE v7_alerts SET acknowledged = 1 WHERE id IN (${placeholders})`)
      .run(...ids);
    return Number(info.changes ?? 0);
  }
  const info = db.prepare(`UPDATE v7_alerts SET acknowledged = 1 WHERE acknowledged = 0`).run();
  return Number(info.changes ?? 0);
}

export function saveV7SyncJobProgress(
  db: DatabaseSync,
  progress: V7SyncProgress,
  remainingSymbols: string[] = []
): void {
  db.prepare(
    `INSERT INTO v7_sync_jobs (
      job_id, mode, universe_id, status, progress_json, remaining_symbols_json,
      started_at, updated_at, completed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(job_id) DO UPDATE SET
      status = excluded.status,
      progress_json = excluded.progress_json,
      remaining_symbols_json = excluded.remaining_symbols_json,
      updated_at = excluded.updated_at,
      completed_at = excluded.completed_at`
  ).run(
    progress.jobId,
    progress.mode,
    progress.universeId,
    progress.status,
    JSON.stringify(progress),
    JSON.stringify(remainingSymbols),
    progress.startedAt,
    progress.updatedAt,
    progress.completedAt
  );
}

export function loadLatestV7SyncProgress(db: DatabaseSync): V7SyncProgress | null {
  const row = db
    .prepare(`SELECT progress_json FROM v7_sync_jobs ORDER BY started_at DESC LIMIT 1`)
    .get() as { progress_json: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.progress_json) as V7SyncProgress;
  } catch {
    return null;
  }
}

export function getV7CoverageSummary(db: DatabaseSync, limitDiagnostics = 600): V7CoverageSummary {
  const evalCounts = db
    .prepare(
      `SELECT
         COUNT(*) as total,
         SUM(CASE WHEN watch_eligible = 1 THEN 1 ELSE 0 END) as watch_ok,
         SUM(CASE WHEN trigger_eligible = 1 THEN 1 ELSE 0 END) as trigger_ok
       FROM v7_evaluations`
    )
    .get() as { total: number; watch_ok: number | null; trigger_ok: number | null };

  const diagRows = db
    .prepare(
      `SELECT instrument_id, symbol, timeframe, bars_available, bars_required,
              expected_timestamp, received_timestamp, provider, failure_category,
              failure_detail, lag_trading_slots, last_sync_attempt_at, last_sync_success_at
       FROM v7_coverage_diagnostics
       ORDER BY CASE failure_category WHEN 'OK' THEN 1 ELSE 0 END ASC, symbol ASC, timeframe ASC`
    )
    .all() as Array<Record<string, unknown>>;

  const failureCounts: Record<V7FailureCategory, number> = {
    OK: 0,
    NEWLY_LISTED: 0,
    MISSING_HISTORY: 0,
    MISSING_BENCHMARK: 0,
    DELAYED: 0,
    STALE: 0,
    PARTIAL_AGGREGATION: 0,
    RATE_LIMITED: 0,
    UNMAPPED: 0,
    PROVIDER_FAILURE: 0,
  };

  const symbolDelayed = new Set<string>();
  const symbolStale = new Set<string>();
  const symbolNew = new Set<string>();

  const diagnostics: V7CoverageDiagnostic[] = [];
  for (const r of diagRows) {
    const cat = String(r.failure_category) as V7FailureCategory;
    if (cat in failureCounts) failureCounts[cat]++;
    const sym = String(r.symbol);
    if (cat === 'DELAYED') symbolDelayed.add(sym);
    if (cat === 'STALE') symbolStale.add(sym);
    if (cat === 'NEWLY_LISTED') symbolNew.add(sym);

    if (diagnostics.length < limitDiagnostics) {
      diagnostics.push({
        instrumentId: String(r.instrument_id),
        symbol: sym,
        timeframe: String(r.timeframe) as V7CoverageDiagnostic['timeframe'],
        barsAvailable: Number(r.bars_available),
        barsRequired: Number(r.bars_required),
        expectedTimestamp: r.expected_timestamp ? String(r.expected_timestamp) : null,
        receivedTimestamp: r.received_timestamp ? String(r.received_timestamp) : null,
        provider: r.provider ? String(r.provider) : null,
        failureCategory: cat,
        failureDetail: r.failure_detail ? String(r.failure_detail) : null,
        lagTradingSlots: Number(r.lag_trading_slots ?? 0),
        lastSyncAttemptAt: r.last_sync_attempt_at ? String(r.last_sync_attempt_at) : null,
        lastSyncSuccessAt: r.last_sync_success_at ? String(r.last_sync_success_at) : null,
      });
    }
  }

  const b500 = db
    .prepare(`SELECT COUNT(*) as c, MAX(session_date) as d FROM benchmark_candles WHERE symbol = 'NIFTY500'`)
    .get() as { c: number; d: string | null };
  const b50 = db
    .prepare(`SELECT COUNT(*) as c, MAX(session_date) as d FROM benchmark_candles WHERE symbol = 'NIFTY50'`)
    .get() as { c: number; d: string | null };

  const totalSymbols = Number(evalCounts.total ?? 0);
  const watchEligible = Number(evalCounts.watch_ok ?? 0);
  const triggerEligible = Number(evalCounts.trigger_ok ?? 0);

  return {
    totalSymbols,
    watchEligible,
    triggerEligible,
    insufficient: Math.max(0, totalSymbols - watchEligible),
    delayed: symbolDelayed.size,
    stale: symbolStale.size,
    newlyListed: symbolNew.size,
    failureCounts,
    benchmarkStatus: {
      NIFTY500: {
        bars: b500.c,
        latestDate: b500.d,
        ok: b500.c >= V7_CONFIG.requiredBars['1d'],
      },
      NIFTY50: {
        bars: b50.c,
        latestDate: b50.d,
        ok: b50.c >= V7_CONFIG.requiredBars['1d'],
      },
    },
    diagnostics,
  };
}

export function listOpenPositionsV7(
  db: DatabaseSync
): Array<V6ResearchPosition & { isSimulation: boolean }> {
  const rows = db
    .prepare(
      `SELECT id, symbol, instrument_id, strategy_setup, engine_version, status,
              entry_signal_time, assumed_execution_time, assumed_entry_price,
              initial_stop, initial_risk, target_price, trailing_stop,
              last_evaluation_time, exit_reason, exit_time, exit_price,
              realized_r_multiple, notes, COALESCE(is_simulation, 0) as is_simulation
       FROM v6_research_positions
       WHERE status IN ('ACTIVE_POSITION', 'HOLD', 'REDUCE', 'OPEN')
       ORDER BY last_evaluation_time DESC`
    )
    .all() as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    id: String(r.id),
    symbol: String(r.symbol),
    instrumentId: String(r.instrument_id),
    strategySetup: String(r.strategy_setup),
    engineVersion: String(r.engine_version),
    status: String(r.status) as V6ResearchPosition['status'],
    entrySignalTime: r.entry_signal_time ? String(r.entry_signal_time) : null,
    assumedExecutionTime: r.assumed_execution_time ? String(r.assumed_execution_time) : null,
    assumedEntryPrice: r.assumed_entry_price !== null ? Number(r.assumed_entry_price) : null,
    initialStop: r.initial_stop !== null ? Number(r.initial_stop) : null,
    initialRisk: r.initial_risk !== null ? Number(r.initial_risk) : null,
    targetPrice: r.target_price !== null ? Number(r.target_price) : null,
    trailingStop: r.trailing_stop !== null ? Number(r.trailing_stop) : null,
    lastEvaluationTime: String(r.last_evaluation_time),
    exitReason: r.exit_reason ? String(r.exit_reason) : null,
    exitTime: r.exit_time ? String(r.exit_time) : null,
    exitPrice: r.exit_price !== null ? Number(r.exit_price) : null,
    realizedRMultiple: r.realized_r_multiple !== null ? Number(r.realized_r_multiple) : null,
    notes: r.notes ? String(r.notes) : null,
    isSimulation: Boolean(r.is_simulation),
  }));
}

export function createTrackedPositionV7(
  db: DatabaseSync,
  args: {
    symbol: string;
    assumedEntryPrice: number;
    initialStop: number;
    targetPrice?: number | null;
    strategySetup?: string;
    notes?: string | null;
    isSimulation?: boolean;
  }
): V6ResearchPosition & { isSimulation: boolean } {
  const sym = args.symbol.trim().toUpperCase();
  const now = new Date().toISOString();
  const id = `pos_${sym}_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
  const risk = Math.max(0.05, Number((args.assumedEntryPrice - args.initialStop).toFixed(2)));
  const isSim = Boolean(args.isSimulation);

  db.prepare(
    `INSERT INTO v6_research_positions (
      id, symbol, instrument_id, strategy_setup, engine_version, status,
      entry_signal_time, assumed_execution_time, assumed_entry_price,
      initial_stop, initial_risk, target_price, trailing_stop,
      last_evaluation_time, notes, is_simulation
    ) VALUES (?, ?, ?, ?, ?, 'ACTIVE_POSITION', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    sym,
    `NSE:${sym}`,
    args.strategySetup ?? 'V7_EARLY_ENTRY',
    V7_CONFIG.engineVersion,
    now,
    now,
    args.assumedEntryPrice,
    args.initialStop,
    risk,
    args.targetPrice ?? null,
    args.initialStop,
    now,
    args.notes ?? null,
    isSim ? 1 : 0
  );

  return {
    id,
    symbol: sym,
    instrumentId: `NSE:${sym}`,
    strategySetup: args.strategySetup ?? 'V7_EARLY_ENTRY',
    engineVersion: V7_CONFIG.engineVersion,
    status: 'ACTIVE_POSITION',
    entrySignalTime: now,
    assumedExecutionTime: now,
    assumedEntryPrice: args.assumedEntryPrice,
    initialStop: args.initialStop,
    initialRisk: risk,
    targetPrice: args.targetPrice ?? null,
    trailingStop: args.initialStop,
    lastEvaluationTime: now,
    exitReason: null,
    exitTime: null,
    exitPrice: null,
    realizedRMultiple: null,
    notes: args.notes ?? null,
    isSimulation: isSim,
  };
}

export function closeTrackedPositionV7(
  db: DatabaseSync,
  positionId: string,
  args?: { exitPrice?: number | null; exitReason?: string }
): boolean {
  const row = db
    .prepare(`SELECT assumed_entry_price, initial_risk FROM v6_research_positions WHERE id = ?`)
    .get(positionId) as
    | { assumed_entry_price: number | null; initial_risk: number | null }
    | undefined;
  if (!row) return false;

  const now = new Date().toISOString();
  const exitPrice = args?.exitPrice ?? null;
  const realizedR =
    exitPrice !== null &&
    row.assumed_entry_price !== null &&
    row.initial_risk !== null &&
    row.initial_risk > 0
      ? Number(((exitPrice - row.assumed_entry_price) / row.initial_risk).toFixed(2))
      : null;

  db.prepare(
    `UPDATE v6_research_positions
     SET status = 'CLOSED',
         exit_price = COALESCE(?, exit_price),
         exit_reason = COALESCE(?, 'Closed manually by user'),
         exit_time = ?,
         realized_r_multiple = COALESCE(?, realized_r_multiple),
         last_evaluation_time = ?
     WHERE id = ?`
  ).run(exitPrice, args?.exitReason ?? null, now, realizedR, now, positionId);

  return true;
}
