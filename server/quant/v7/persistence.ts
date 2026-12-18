/**
 * MarketLens V7.1 — Atomic Persistence Layer (Setup Lifecycle, Outbox, Scoped Runs, Positions).
 *
 * Enforces:
 *  - Single atomic DB transaction for setup transition + immutable events + durable alert outbox +
 *    evaluation snapshot + coverage diagnostics + monotonic position trailing stop ratchet.
 *  - Unique (recipient, instrument_id, setup_id, transition_type) constraint on v7_alert_outbox
 *    with separate dedupe keys for WATCH_CREATED vs EARLY_ENTRY_TRIGGERED vs POSITION_EXIT_TRIGGERED.
 *  - Live external delivery disabled in development/migration (`V7_LIVE_ENTRY_DELIVERY_ENABLED !== 'true'`).
 *  - Replay, cached, and backfill runs NEVER write live entry outbox records.
 *  - Stale-job write guard: older runs cannot overwrite newer candle evaluations or triggers.
 *  - Scoped left-join coverage & evaluation queries bound to one universe, run, config, and target candle.
 */

import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { V6ResearchPosition } from '../../types.ts';
import {
  getDefaultV7SetupParams,
  isLiveEntryDeliveryEnabled,
  V7_CONFIG,
  type V7SetupParams,
} from './config.ts';
import { sortV7Evaluations } from './evaluator.ts';
import type {
  V7CoverageDiagnostic,
  V7CoverageSummary,
  V7FailureCategory,
  V7ImmutableEvent,
  V7ProcessingOutcome,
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

export interface V7OutboxRecord {
  id: number;
  recipient: string;
  instrumentId: string;
  setupId: string;
  transitionType: string;
  dedupeKey: string;
  symbol: string;
  alertType: string;
  title: string;
  message: string;
  eventTime: string;
  price: number | null;
  deliveryStatus: string;
  isSimulated: boolean;
  createdAt: string;
}

export function getLatestV7Parameters(db: DatabaseSync): {
  version: number;
  label: string;
  params: V7SetupParams;
  overridesDiff: Array<{ key: string; defaultValue: unknown; effectiveValue: unknown }>;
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
      .run('MarketLens V7.1 Research Defaults', JSON.stringify(defaults), now);
    return {
      version: Number(res.lastInsertRowid ?? 1),
      label: 'MarketLens V7.1 Research Defaults',
      params: defaults,
      overridesDiff: [],
      createdAt: now,
    };
  }

  try {
    const parsed = JSON.parse(row.params_json) as Partial<V7SetupParams>;
    const effective: V7SetupParams = { ...defaults, ...parsed };
    const overridesDiff: Array<{ key: string; defaultValue: unknown; effectiveValue: unknown }> = [];
    for (const k of Object.keys(defaults) as Array<keyof V7SetupParams>) {
      if (effective[k] !== defaults[k]) {
        overridesDiff.push({ key: k, defaultValue: defaults[k], effectiveValue: effective[k] });
      }
    }
    return {
      version: row.version,
      label: row.label,
      params: effective,
      overridesDiff,
      createdAt: row.created_at,
    };
  } catch {
    return {
      version: row.version,
      label: row.label,
      params: defaults,
      overridesDiff: [],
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
    'resetToDefaults' in updates && updates.resetToDefaults ? 'MarketLens V7.1 Research Defaults' : label,
    JSON.stringify(next),
    now
  );
  return getLatestV7Parameters(db);
}

function mapSetupRow(row: Record<string, unknown>): V7SetupPlan {
  let qualifyingPaths: V7SetupPlan['qualifyingPaths'];
  if (typeof row.qualifying_paths_json === 'string' && row.qualifying_paths_json) {
    try {
      qualifyingPaths = JSON.parse(row.qualifying_paths_json);
    } catch {
      qualifyingPaths = undefined;
    }
  }
  return {
    id: String(row.id),
    symbol: String(row.symbol),
    instrumentId: row.instrument_id ? String(row.instrument_id) : `NSE:${String(row.symbol)}`,
    setupType: String(row.setup_type) as V7SetupPlan['setupType'],
    status: String(row.status) as V7SetupPlan['status'],
    createdAt: String(row.created_at),
    createdSessionDate: String(row.created_session_date),
    expiresAfterSession: String(row.expires_after_session),
    sessionsRemaining: 0,
    nextTriggerLevel: Number(row.next_trigger_level),
    mainPivot: Number(row.main_pivot),
    pivotSource: String(row.pivot_source),
    pivotOrigin: row.pivot_origin ? String(row.pivot_origin) : null,
    sourceConfirmationTime: row.source_confirmation_time ? String(row.source_confirmation_time) : null,
    referenceAtr: row.reference_atr !== null && row.reference_atr !== undefined ? Number(row.reference_atr) : null,
    armingTime: row.arming_time ? String(row.arming_time) : null,
    invalidationLevel: Number(row.invalidation_level),
    supportReference: row.support_reference !== null ? Number(row.support_reference) : null,
    supportSource: row.support_source ? String(row.support_source) : null,
    roomToResistancePct: row.room_to_resistance_pct !== null ? Number(row.room_to_resistance_pct) : null,
    rewardToRisk: row.reward_to_risk !== null ? Number(row.reward_to_risk) : null,
    triggeredAt: row.triggered_at ? String(row.triggered_at) : null,
    triggeredPrice: row.triggered_price !== null ? Number(row.triggered_price) : null,
    triggerCandleStart: row.trigger_candle_start ? String(row.trigger_candle_start) : null,
    invalidationReason: row.invalidation_reason ? String(row.invalidation_reason) : null,
    lastProcessedBar: row.last_processed_bar ? String(row.last_processed_bar) : null,
    firstCrossingBar: row.first_crossing_bar ? String(row.first_crossing_bar) : null,
    firstCrossingOutcome: row.first_crossing_outcome
      ? (String(row.first_crossing_outcome) as 'PASSED' | 'FAILED')
      : null,
    firstCrossingReason: row.first_crossing_reason ? String(row.first_crossing_reason) : null,
    breakoutEventTime: row.breakout_event_time ? String(row.breakout_event_time) : null,
    isAmbiguous: Boolean(row.is_ambiguous),
    qualifyingPaths,
    watchOnlyIncomplete: Boolean(row.watch_only_incomplete),
  };
}

/**
 * Loads the latest relevant setup plan for a symbol (preserving ACTIVE and TRIGGERED states across restarts).
 */
export function loadActiveV7Setup(db: DatabaseSync, symbol: string): V7SetupPlan | null {
  const row = db
    .prepare(
      `SELECT * FROM v7_setups
       WHERE symbol = ? AND status IN ('ACTIVE', 'TRIGGERED')
       ORDER BY CASE status WHEN 'ACTIVE' THEN 0 ELSE 1 END ASC, updated_at DESC
       LIMIT 1`
    )
    .get(symbol.toUpperCase()) as Record<string, unknown> | undefined;

  if (!row) return null;
  return mapSetupRow(row);
}

/**
 * Loads recent setup plans (including terminal states) for a symbol so the exact same structure
 * cannot be rearmed on a new day after being triggered, invalidated, or failing first crossing.
 */
export function loadRecentV7SetupsForSymbol(
  db: DatabaseSync,
  symbol: string,
  limit = 15
): V7SetupPlan[] {
  const rows = db
    .prepare(
      `SELECT * FROM v7_setups
       WHERE symbol = ?
       ORDER BY updated_at DESC
       LIMIT ?`
    )
    .all(symbol.toUpperCase(), limit) as Array<Record<string, unknown>>;
  return rows.map(mapSetupRow);
}

/**
 * Upserts a setup plan while strictly freezing `main_pivot`, `next_trigger_level`, `invalidation_level`,
 * `created_at`, and `expires_after_session` on conflict (never moving overhead pivot or resetting expiry!).
 */
export function upsertV7SetupPlan(db: DatabaseSync, plan: V7SetupPlan): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO v7_setups (
      id, symbol, instrument_id, setup_type, status, created_at, created_session_date,
      expires_after_session, next_trigger_level, main_pivot, pivot_source, pivot_origin,
      source_confirmation_time, reference_atr, arming_time, invalidation_level,
      support_reference, support_source, room_to_resistance_pct, reward_to_risk,
      triggered_at, triggered_price, trigger_candle_start, invalidation_reason,
      last_processed_bar, first_crossing_bar, first_crossing_outcome, first_crossing_reason,
      breakout_event_time, is_ambiguous, qualifying_paths_json, watch_only_incomplete, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      status = CASE
        WHEN v7_setups.status IN ('TRIGGERED', 'INVALIDATED', 'EXPIRED', 'RESISTANCE_TESTED', 'FAILED_CROSSING', 'AMBIGUOUS')
          AND excluded.status = 'ACTIVE'
        THEN v7_setups.status
        ELSE excluded.status
      END,
      triggered_at = COALESCE(v7_setups.triggered_at, excluded.triggered_at),
      triggered_price = COALESCE(v7_setups.triggered_price, excluded.triggered_price),
      trigger_candle_start = COALESCE(v7_setups.trigger_candle_start, excluded.trigger_candle_start),
      invalidation_reason = COALESCE(excluded.invalidation_reason, v7_setups.invalidation_reason),
      last_processed_bar = CASE
        WHEN v7_setups.last_processed_bar IS NULL THEN excluded.last_processed_bar
        WHEN excluded.last_processed_bar IS NULL THEN v7_setups.last_processed_bar
        WHEN excluded.last_processed_bar > v7_setups.last_processed_bar THEN excluded.last_processed_bar
        ELSE v7_setups.last_processed_bar
      END,
      first_crossing_bar = COALESCE(v7_setups.first_crossing_bar, excluded.first_crossing_bar),
      first_crossing_outcome = COALESCE(v7_setups.first_crossing_outcome, excluded.first_crossing_outcome),
      first_crossing_reason = COALESCE(v7_setups.first_crossing_reason, excluded.first_crossing_reason),
      breakout_event_time = COALESCE(v7_setups.breakout_event_time, excluded.breakout_event_time),
      is_ambiguous = CASE WHEN v7_setups.is_ambiguous = 1 OR excluded.is_ambiguous = 1 THEN 1 ELSE 0 END,
      updated_at = excluded.updated_at`
  ).run(
    plan.id,
    plan.symbol,
    plan.instrumentId ?? `NSE:${plan.symbol}`,
    plan.setupType,
    plan.status,
    plan.createdAt,
    plan.createdSessionDate,
    plan.expiresAfterSession,
    plan.nextTriggerLevel,
    plan.mainPivot,
    plan.pivotSource,
    plan.pivotOrigin ?? null,
    plan.sourceConfirmationTime ?? null,
    plan.referenceAtr ?? null,
    plan.armingTime ?? null,
    plan.invalidationLevel,
    plan.supportReference,
    plan.supportSource,
    plan.roomToResistancePct,
    plan.rewardToRisk,
    plan.triggeredAt,
    plan.triggeredPrice,
    plan.triggerCandleStart,
    plan.invalidationReason,
    plan.lastProcessedBar ?? null,
    plan.firstCrossingBar ?? null,
    plan.firstCrossingOutcome ?? null,
    plan.firstCrossingReason ?? null,
    plan.breakoutEventTime ?? null,
    plan.isAmbiguous ? 1 : 0,
    plan.qualifyingPaths ? JSON.stringify(plan.qualifyingPaths) : null,
    plan.watchOnlyIncomplete ? 1 : 0,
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

/**
 * Persists setup transition, immutable events, durable alert outbox, evaluation snapshot,
 * coverage diagnostics, and prospective position trailing stop ratchet in ONE atomic transaction.
 * Includes stale-job write guard so an older target candle cannot overwrite a newer evaluation.
 */
export function persistV7Evaluation(
  db: DatabaseSync,
  evaluation: V7SymbolEvaluation,
  options: {
    scanId: string;
    universeId?: string;
    membershipSnapshotId?: string | null;
    targetCandle?: string | null;
    emitAlerts?: boolean;
    isReplay?: boolean;
    inExistingTransaction?: boolean;
  }
): { alertsInserted: number; outboxInserted: number; skippedStaleWrite: boolean } {
  const now = new Date().toISOString();
  const targetCandle = options.targetCandle ?? evaluation.price.displayPriceTimestamp ?? evaluation.evaluatedAt;
  const useTx = !options.inExistingTransaction;

  if (useTx) db.exec('BEGIN IMMEDIATE');
  try {
    // Stale-job write guard: never let an older candle overwrite a newer live evaluation in v7_evaluations
    const existingEval = db
      .prepare(`SELECT evaluated_at, payload_json FROM v7_evaluations WHERE symbol = ?`)
      .get(evaluation.symbol) as { evaluated_at: string; payload_json: string } | undefined;

    let skippedStaleWrite = false;
    if (existingEval) {
      try {
        const prevPayload = JSON.parse(existingEval.payload_json) as V7SymbolEvaluation;
        const prevCandle = prevPayload.price?.displayPriceTimestamp ?? prevPayload.evaluatedAt;
        const nextCandle = evaluation.price?.displayPriceTimestamp ?? evaluation.evaluatedAt;
        if (prevCandle && nextCandle && nextCandle < prevCandle && !evaluation.eligibility.isCachedSnapshot) {
          skippedStaleWrite = true;
        }
      } catch {
        // proceed if previous payload malformed
      }
    }

    if (evaluation.activePlan && !skippedStaleWrite) {
      upsertV7SetupPlan(db, evaluation.activePlan);
    }

    // Prospective authoritative position trailing stop ratchet (strictly monotonic: NEVER lowers!)
    if (
      !skippedStaleWrite &&
      evaluation.position &&
      evaluation.positionExitSignal?.stopRaisedTo !== null &&
      evaluation.positionExitSignal?.stopRaisedTo !== undefined
    ) {
      const posRow = db
        .prepare(`SELECT trailing_stop, initial_stop, stop_history_json FROM v6_research_positions WHERE id = ?`)
        .get(evaluation.position.id) as
        | { trailing_stop: number | null; initial_stop: number | null; stop_history_json: string | null }
        | undefined;
      const curStop = posRow?.trailing_stop ?? posRow?.initial_stop ?? 0;
      const newStop = evaluation.positionExitSignal.stopRaisedTo;
      if (newStop > curStop) {
        let history: Array<{ stop: number; effectiveAt: string }> = [];
        try {
          if (posRow?.stop_history_json) history = JSON.parse(posRow.stop_history_json);
        } catch {
          history = [];
        }
        const effectiveAt = evaluation.positionExitSignal.stopEffectiveAt ?? now;
        history.push({ stop: newStop, effectiveAt });
        db.prepare(
          `UPDATE v6_research_positions
           SET trailing_stop = ?,
               trailing_stop_effective_at = ?,
               stop_history_json = ?,
               last_evaluation_time = ?
           WHERE id = ? AND (trailing_stop IS NULL OR trailing_stop < ?)`
        ).run(newStop, effectiveAt, JSON.stringify(history), now, evaluation.position.id, newStop);
      }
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

    // Persist alerts & durable outbox atomically ONLY when live, non-cached, non-replay, and risk-valid for entries
    let alertsInserted = 0;
    let outboxInserted = 0;
    const liveDeliveryAllowed =
      Boolean(options.emitAlerts) &&
      !evaluation.eligibility.isCachedSnapshot &&
      !options.isReplay &&
      !skippedStaleWrite;

    if (liveDeliveryAllowed) {
      const insertAlert = db.prepare(
        `INSERT OR IGNORE INTO v7_alerts (
          dedupe_key, symbol, alert_type, title, message, event_time,
          price, trigger_price, resistance_price, invalidation_price,
          acknowledged, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
      );
      const insertOutbox = db.prepare(
        `INSERT OR IGNORE INTO v7_alert_outbox (
          recipient, instrument_id, setup_id, transition_type, dedupe_key, symbol, alert_type,
          title, message, event_time, price, trigger_price, resistance_price, invalidation_price,
          delivery_status, is_simulated, payload_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );

      for (const a of evaluation.alertCandidates) {
        // Hard guard: replay/simulated entry candidates NEVER enter live alert delivery!
        if (a.isSimulated) continue;
        // Hard guard: entry alert MUST have riskValid === true and EARLY_ENTRY status!
        if (
          a.alertType === 'MARKETLENS_EARLY_ENTRY' &&
          (evaluation.status !== 'EARLY_ENTRY' || !evaluation.risk.riskValid || !evaluation.eligibility.triggerEligible)
        ) {
          continue;
        }

        const recipient = a.recipient ?? 'default';
        const instrumentId = a.instrumentId ?? evaluation.instrumentId;
        const setupId = a.setupId ?? evaluation.activePlan?.id ?? '';
        const transitionType =
          a.transitionType ??
          (a.alertType === 'WATCH_SETUP'
            ? 'WATCH_CREATED'
            : a.alertType === 'POSITION_EXIT'
              ? 'POSITION_EXIT_TRIGGERED'
              : a.alertType === 'FRESH_BREAKOUT'
                ? 'FRESH_BREAKOUT'
                : 'EARLY_ENTRY_TRIGGERED');

        // Keep live entry delivery disabled in dev/migration; exit monitoring stays independently queued
        const deliveryStatus =
          a.alertType === 'POSITION_EXIT'
            ? 'QUEUED_EXIT_MONITOR'
            : isLiveEntryDeliveryEnabled()
              ? 'PENDING_DELIVERY'
              : 'SUPPRESSED_DEV';

        const outInfo = insertOutbox.run(
          recipient,
          instrumentId,
          setupId,
          transitionType,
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
          deliveryStatus,
          0,
          JSON.stringify(a),
          now,
          now
        );
        if (Number(outInfo.changes ?? 0) > 0) outboxInserted++;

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

    // Persist run-scoped evaluation row (always recorded for auditability of this specific scan run!)
    if (options.scanId) {
      const procOutcome: V7ProcessingOutcome =
        evaluation.processingOutcome ?? (evaluation.status === 'DATA_BLOCKED' ? 'BLOCKED' : 'ANALYZED');
      db.prepare(
        `INSERT INTO v7_run_evaluations (
          run_id, universe_id, membership_snapshot_id, target_candle, config_version,
          instrument_id, symbol, processing_outcome, dashboard_group, status, setup_type,
          early_opportunity_score, trend_strength, watch_eligible, trigger_eligible,
          is_cached_snapshot, evaluated_at, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id, instrument_id) DO UPDATE SET
          processing_outcome = excluded.processing_outcome,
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
        options.scanId,
        options.universeId ?? 'NIFTY_500',
        options.membershipSnapshotId ?? null,
        targetCandle,
        evaluation.configVersion,
        evaluation.instrumentId,
        evaluation.symbol,
        procOutcome,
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
    }

    if (!skippedStaleWrite) {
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
    }

    if (useTx) db.exec('COMMIT');
    return { alertsInserted, outboxInserted, skippedStaleWrite };
  } catch (err) {
    if (useTx) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
    }
    throw err;
  }
}

export function listV7AlertOutbox(
  db: DatabaseSync,
  options?: { limit?: number; symbol?: string; transitionType?: string }
): V7OutboxRecord[] {
  const limit = Math.min(500, Math.max(1, options?.limit ?? 100));
  const conds: string[] = [];
  const params: Array<string | number> = [];
  if (options?.symbol) {
    conds.push('symbol = ?');
    params.push(options.symbol.toUpperCase());
  }
  if (options?.transitionType) {
    conds.push('transition_type = ?');
    params.push(options.transitionType);
  }
  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  params.push(limit);

  const rows = db
    .prepare(
      `SELECT id, recipient, instrument_id, setup_id, transition_type, dedupe_key, symbol,
              alert_type, title, message, event_time, price, delivery_status, is_simulated, created_at
       FROM v7_alert_outbox
       ${where}
       ORDER BY created_at DESC, id DESC
       LIMIT ?`
    )
    .all(...params) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    id: Number(r.id),
    recipient: String(r.recipient),
    instrumentId: String(r.instrument_id),
    setupId: String(r.setup_id),
    transitionType: String(r.transition_type),
    dedupeKey: String(r.dedupe_key),
    symbol: String(r.symbol),
    alertType: String(r.alert_type),
    title: String(r.title),
    message: String(r.message),
    eventTime: String(r.event_time),
    price: r.price !== null ? Number(r.price) : null,
    deliveryStatus: String(r.delivery_status),
    isSimulated: Boolean(r.is_simulated),
    createdAt: String(r.created_at),
  }));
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

/**
 * Loads evaluations strictly scoped to a specific universe + run via a LEFT JOIN from
 * frozen membership (never falls through to unrelated symbols when membership is empty!).
 */
export function loadScopedV7Evaluations(
  db: DatabaseSync,
  options: {
    universeId: string;
    runId?: string | null;
    membershipSnapshotId?: string | null;
  }
): {
  runId: string | null;
  membershipSnapshotId: string | null;
  membershipCount: number;
  rows: Array<{
    instrumentId: string;
    symbol: string;
    companyName: string;
    sector: string | null;
    processingOutcome: V7ProcessingOutcome;
    evaluation: V7SymbolEvaluation | null;
    workState: string | null;
    failureCategory: string | null;
    failureDetail: string | null;
  }>;
} {
  const universeId = options.universeId.trim().toUpperCase();

  // Resolve target runId (explicit > latest complete run for universe > latest run for universe)
  let runId = options.runId ?? null;
  let membershipSnapshotId = options.membershipSnapshotId ?? null;

  if (!runId) {
    const latestComplete = db
      .prepare(
        `SELECT run_id, membership_snapshot_id FROM v7_scan_runs
         WHERE universe_id = ? AND is_complete_snapshot = 1
         ORDER BY completed_at DESC LIMIT 1`
      )
      .get(universeId) as { run_id: string; membership_snapshot_id: string | null } | undefined;
    if (latestComplete) {
      runId = latestComplete.run_id;
      membershipSnapshotId = membershipSnapshotId ?? latestComplete.membership_snapshot_id;
    } else {
      const latestAny = db
        .prepare(
          `SELECT run_id, membership_snapshot_id FROM v7_scan_runs
           WHERE universe_id = ?
           ORDER BY started_at DESC LIMIT 1`
        )
        .get(universeId) as { run_id: string; membership_snapshot_id: string | null } | undefined;
      if (latestAny) {
        runId = latestAny.run_id;
        membershipSnapshotId = membershipSnapshotId ?? latestAny.membership_snapshot_id;
      }
    }
  } else if (!membershipSnapshotId) {
    const runMeta = db
      .prepare(`SELECT membership_snapshot_id FROM v7_scan_runs WHERE run_id = ?`)
      .get(runId) as { membership_snapshot_id: string | null } | undefined;
    membershipSnapshotId = runMeta?.membership_snapshot_id ?? null;
  }

  // Load frozen membership rows (if snapshot exists) OR universe_memberships for exact universeId (zero fallthrough!)
  let members: Array<{
    instrument_id: string;
    symbol: string;
    company_name: string;
    sector: string | null;
  }> = [];

  if (membershipSnapshotId) {
    members = db
      .prepare(
        `SELECT r.instrument_id, r.canonical_symbol as symbol,
                COALESCE(i.company_name, r.company_name, r.canonical_symbol) as company_name,
                COALESCE(i.sector, r.industry) as sector
         FROM universe_membership_snapshot_rows r
         LEFT JOIN instruments i ON UPPER(i.id) = UPPER(r.instrument_id)
         WHERE r.snapshot_id = ? AND r.disposition = 'ACCEPTED' AND r.instrument_id IS NOT NULL
         ORDER BY r.canonical_symbol ASC`
      )
      .all(membershipSnapshotId) as typeof members;
  }

  if (members.length === 0) {
    if (universeId === 'ALL_NSE_EQ') {
      members = db
        .prepare(
          `SELECT id as instrument_id, symbol, company_name, sector
           FROM instruments
           WHERE exchange = 'NSE' AND is_non_equity = 0
           ORDER BY symbol ASC`
        )
        .all() as typeof members;
    } else {
      members = db
        .prepare(
          `SELECT m.instrument_id,
                  COALESCE(i.symbol, REPLACE(m.instrument_id, 'NSE:', '')) as symbol,
                  COALESCE(i.company_name, REPLACE(m.instrument_id, 'NSE:', '')) as company_name,
                  i.sector
           FROM universe_memberships m
           LEFT JOIN instruments i ON UPPER(i.id) = UPPER(m.instrument_id)
           WHERE m.universe_id = ?
           ORDER BY symbol ASC`
        )
        .all(universeId) as typeof members;
    }
  }

  if (members.length === 0) {
    return { runId, membershipSnapshotId, membershipCount: 0, rows: [] };
  }

  // Build maps for run-scoped evaluations & work items
  const evalMap = new Map<string, { payload_json: string; processing_outcome: string }>();
  if (runId) {
    for (const r of db
      .prepare(
        `SELECT UPPER(instrument_id) as inst_id, payload_json, processing_outcome
         FROM v7_run_evaluations WHERE run_id = ?`
      )
      .all(runId) as Array<{ inst_id: string; payload_json: string; processing_outcome: string }>) {
      evalMap.set(r.inst_id, r);
    }
  }
  // Fallback to v7_evaluations ONLY if no runId exists yet (e.g., pre-run legacy cached table), STILL strictly joined by member ID!
  if (evalMap.size === 0 && !runId) {
    for (const r of db
      .prepare(`SELECT UPPER(instrument_id) as inst_id, payload_json, status FROM v7_evaluations`)
      .all() as Array<{ inst_id: string; payload_json: string; status: string }>) {
      evalMap.set(r.inst_id, {
        payload_json: r.payload_json,
        processing_outcome: r.status === 'DATA_BLOCKED' ? 'BLOCKED' : 'ANALYZED',
      });
    }
  }

  const workMap = new Map<
    string,
    { state: string; failure_category: string | null; failure_detail: string | null }
  >();
  if (runId) {
    for (const w of db
      .prepare(
        `SELECT UPPER(instrument_id) as inst_id, state, failure_category, failure_detail
         FROM v7_scan_work_items WHERE run_id = ?`
      )
      .all(runId) as Array<{
      inst_id: string;
      state: string;
      failure_category: string | null;
      failure_detail: string | null;
    }>) {
      workMap.set(w.inst_id, w);
    }
  }

  const rows = members.map((m) => {
    const key = m.instrument_id.toUpperCase();
    const evRec = evalMap.get(key);
    const work = workMap.get(key);
    let evaluation: V7SymbolEvaluation | null = null;
    if (evRec) {
      try {
        evaluation = JSON.parse(evRec.payload_json) as V7SymbolEvaluation;
      } catch {
        evaluation = null;
      }
    }
    const processingOutcome: V7ProcessingOutcome =
      (work?.state as V7ProcessingOutcome | undefined) ??
      (evRec?.processing_outcome as V7ProcessingOutcome | undefined) ??
      (evaluation ? (evaluation.status === 'DATA_BLOCKED' ? 'BLOCKED' : 'ANALYZED') : 'PENDING');

    return {
      instrumentId: m.instrument_id,
      symbol: m.symbol,
      companyName: m.company_name,
      sector: m.sector,
      processingOutcome,
      evaluation,
      workState: work?.state ?? null,
      failureCategory: work?.failure_category ?? null,
      failureDetail: work?.failure_detail ?? null,
    };
  });

  return {
    runId,
    membershipSnapshotId,
    membershipCount: members.length,
    rows,
  };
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

export function loadLatestV7SyncProgress(
  db: DatabaseSync,
  universeId?: string
): V7SyncProgress | null {
  const row = universeId
    ? (db
        .prepare(
          `SELECT progress_json FROM v7_sync_jobs WHERE universe_id = ? ORDER BY started_at DESC LIMIT 1`
        )
        .get(universeId.toUpperCase()) as { progress_json: string } | undefined)
    : (db
        .prepare(`SELECT progress_json FROM v7_sync_jobs ORDER BY started_at DESC LIMIT 1`)
        .get() as { progress_json: string } | undefined);
  if (!row) return null;
  try {
    return JSON.parse(row.progress_json) as V7SyncProgress;
  } catch {
    return null;
  }
}

/**
 * Computes coverage summary scoped strictly to a single universe & run via LEFT JOIN from membership.
 * Never sums overlapping eligibility counts; partition counts sum exactly to frozen membership size!
 */
export function getV7CoverageSummary(
  db: DatabaseSync,
  limitDiagnostics = 600,
  scope?: { universeId?: string; runId?: string | null; membershipSnapshotId?: string | null }
): V7CoverageSummary {
  const universeId = scope?.universeId?.trim().toUpperCase();
  const scoped = universeId
    ? loadScopedV7Evaluations(db, {
        universeId,
        runId: scope?.runId ?? null,
        membershipSnapshotId: scope?.membershipSnapshotId ?? null,
      })
    : null;

  const failureCounts: Record<V7FailureCategory, number> = {
    OK: 0,
    NEWLY_LISTED: 0,
    MISSING_HISTORY: 0,
    MISSING_BENCHMARK: 0,
    DELAYED: 0,
    STALE: 0,
    PARTIAL_AGGREGATION: 0,
    INTERNAL_GAP: 0,
    NONFINAL_BAR: 0,
    FUTURE_UNAVAILABLE: 0,
    RATE_LIMITED: 0,
    UNMAPPED: 0,
    PROVIDER_FAILURE: 0,
  };

  const symbolDelayed = new Set<string>();
  const symbolStale = new Set<string>();
  const symbolNew = new Set<string>();
  const diagnostics: V7CoverageDiagnostic[] = [];

  let totalSymbols = 0;
  let watchEligible = 0;
  let triggerEligible = 0;
  let watchOnlyCount = 0;
  let pendingCount = 0;
  let runningCount = 0;
  let retryDueCount = 0;
  let analyzedCount = 0;
  let terminalBlockedCount = 0;

  if (scoped) {
    totalSymbols = scoped.membershipCount;
    const memberIds = new Set(scoped.rows.map((r) => r.instrumentId.toUpperCase()));

    for (const r of scoped.rows) {
      if (r.processingOutcome === 'PENDING' || r.processingOutcome === 'AWAITING_DATA') {
        pendingCount++;
      } else if (r.processingOutcome === 'IN_PROGRESS') {
        runningCount++;
      } else if (r.processingOutcome === 'RETRY_SCHEDULED') {
        retryDueCount++;
      } else if (r.processingOutcome === 'ANALYZED') {
        analyzedCount++;
      } else {
        terminalBlockedCount++;
      }

      if (r.evaluation) {
        if (r.evaluation.eligibility.watchEligible) watchEligible++;
        if (r.evaluation.eligibility.triggerEligible) triggerEligible++;
        if (r.evaluation.eligibility.watchOnlyMissingIntraday) watchOnlyCount++;
      }
    }

    if (memberIds.size > 0) {
      const diagRows = db
        .prepare(
          `SELECT instrument_id, symbol, timeframe, bars_available, bars_required,
                  expected_timestamp, received_timestamp, provider, failure_category,
                  failure_detail, lag_trading_slots, last_sync_attempt_at, last_sync_success_at
           FROM v7_coverage_diagnostics
           ORDER BY CASE failure_category WHEN 'OK' THEN 1 ELSE 0 END ASC, symbol ASC, timeframe ASC`
        )
        .all() as Array<Record<string, unknown>>;

      for (const r of diagRows) {
        if (!memberIds.has(String(r.instrument_id).toUpperCase())) continue;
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
    }
  } else {
    const evalCounts = db
      .prepare(
        `SELECT
           COUNT(*) as total,
           SUM(CASE WHEN watch_eligible = 1 THEN 1 ELSE 0 END) as watch_ok,
           SUM(CASE WHEN trigger_eligible = 1 THEN 1 ELSE 0 END) as trigger_ok
         FROM v7_evaluations`
      )
      .get() as { total: number; watch_ok: number | null; trigger_ok: number | null };

    totalSymbols = Number(evalCounts.total ?? 0);
    watchEligible = Number(evalCounts.watch_ok ?? 0);
    triggerEligible = Number(evalCounts.trigger_ok ?? 0);
    analyzedCount = watchEligible;
    terminalBlockedCount = Math.max(0, totalSymbols - watchEligible);

    const diagRows = db
      .prepare(
        `SELECT instrument_id, symbol, timeframe, bars_available, bars_required,
                expected_timestamp, received_timestamp, provider, failure_category,
                failure_detail, lag_trading_slots, last_sync_attempt_at, last_sync_success_at
         FROM v7_coverage_diagnostics
         ORDER BY CASE failure_category WHEN 'OK' THEN 1 ELSE 0 END ASC, symbol ASC, timeframe ASC`
      )
      .all() as Array<Record<string, unknown>>;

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
  }

  const b500 = db
    .prepare(`SELECT COUNT(*) as c, MAX(session_date) as d FROM benchmark_candles WHERE symbol = 'NIFTY500'`)
    .get() as { c: number; d: string | null };
  const b50 = db
    .prepare(`SELECT COUNT(*) as c, MAX(session_date) as d FROM benchmark_candles WHERE symbol = 'NIFTY50'`)
    .get() as { c: number; d: string | null };

  return {
    universeId,
    membershipSnapshotId: scoped?.membershipSnapshotId ?? null,
    runId: scoped?.runId ?? null,
    asOfTime: new Date().toISOString(),
    totalSymbols,
    watchEligible,
    triggerEligible,
    watchOnlyCount,
    insufficient: Math.max(0, totalSymbols - watchEligible),
    delayed: symbolDelayed.size,
    stale: symbolStale.size,
    newlyListed: symbolNew.size,
    pendingCount,
    runningCount,
    retryDueCount,
    analyzedCount,
    terminalBlockedCount,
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
): Array<V6ResearchPosition & { isSimulation: boolean; trailingStopEffectiveAt: string | null }> {
  const rows = db
    .prepare(
      `SELECT id, symbol, instrument_id, strategy_setup, engine_version, status,
              entry_signal_time, assumed_execution_time, assumed_entry_price,
              initial_stop, initial_risk, target_price, trailing_stop,
              trailing_stop_effective_at,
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
    trailingStopEffectiveAt: r.trailing_stop_effective_at ? String(r.trailing_stop_effective_at) : null,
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
): V6ResearchPosition & { isSimulation: boolean; trailingStopEffectiveAt: string | null } {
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
      trailing_stop_effective_at, stop_history_json,
      last_evaluation_time, notes, is_simulation
    ) VALUES (?, ?, ?, ?, ?, 'ACTIVE_POSITION', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
    JSON.stringify([{ stop: args.initialStop, effectiveAt: now }]),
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
    trailingStopEffectiveAt: now,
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
