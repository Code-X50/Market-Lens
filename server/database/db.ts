import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SQLITE_SCHEMA_SQL } from './schema.ts';
import { resolveStorageConfig } from './storage.ts';
import type { IndicatorConfigBundle, OpportunityQualityWeights, RankingConfig } from '../types.ts';

export const DEFAULT_OPPORTUNITY_WEIGHTS: OpportunityQualityWeights = {
  strategyConfluence: 60,
  signalFreshness: 15,
  liquidityQuality: 10,
  setupQuality: 10,
  dataConfidence: 5,
};

export const DEFAULT_INDICATOR_CONFIG: Omit<IndicatorConfigBundle, 'version' | 'updatedAt'> = {
  label: 'Original TradingView Source Defaults (30M Adaptation)',
  isDefaultMode: true,
  strategyProfile: 'SOURCE_PARITY_30M',
  dailySwing: {
    fastEmaLength: 10,
    pullbackEmaLength: 21,
    trendSmaLength: 50,
    majorTrendSmaLength: 200,
    supertrendAtrPeriod: 10,
    supertrendFactor: 3.0,
    breakoutLookback: 10,
    pullbackAtrAllowance: 0.75,
    maxExtensionAtr: 2.0,
    rsiLength: 14,
    rvolLookback: 20,
    minNormalRvol: 1.0,
    minStrongRvol: 1.2,
    atrLength: 14,
    minAtrPct: 0.75,
    swingStopLookback: 5,
    stopBufferAtr: 0.10,
    rewardRiskMultiple: 2.0,
  },
  mansfield: {
    benchmarkSymbol: 'NIFTY50',
    smoothingLength: 200,
  },
  squeeze: {
    bbLength: 20,
    bbMultiplier: 2.0,
    kcLength: 20,
    kcMultiplier: 1.5,
    useTrueRange: true,
    mode: 'EXACT_SOURCE',
  },
  chandelier: {
    atrPeriod: 22,
    atrMultiplier: 3.0,
    useCloseExtremum: true,
    awaitConfirmation: true,
  },
  vcp: {
    vcpPeriod: 50,
    pivotLookback: 20,
    volatilityTolerance: 1.1,
    volumeExitPeriod: 5,
    rangeExitPeriod: 5,
    vcpCountdown: 5,
    emaPeriod: 50,
    atrPeriod: 14,
    experimentalInverseEnabled: false,
  },
};

export const DEFAULT_RANKING_CONFIG: Omit<RankingConfig, 'version' | 'updatedAt'> = {
  strategyProfile: 'SOURCE_PARITY_30M',
  weights: {
    dailySwing: 30,
    mansfield: 20,
    squeeze: 20,
    chandelier: 15,
    vcp: 15,
  },
  opportunityWeights: { ...DEFAULT_OPPORTUNITY_WEIGHTS },
  // V4 30M Migration: Mandatory qualification rules disabled by default
  minConfluenceScore: 0,
  minAlignedBidirectional: 0,
  minOpposingMargin: 0,
  liquidityFilters: {
    enabled: false,
    minPrice: 20,
    minAvgTradedValue: 10_000_000, // 1 crore INR (optional user filter only)
    minObservations: 205, // Actual minimum bars needed for SMA200 + Mansfield RS + cross check
    preferredWarmup: 750,
    excludeNonEquity: true,
  },
  staleSignalThresholdDays: 10,
};

let dbInstance: DatabaseSync | null = null;

function ensureColumnExists(db: DatabaseSync, table: string, column: string, defSql: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${defSql}`);
  }
}

function runSafeMigrations(db: DatabaseSync): void {
  // Non-destructive additive columns on existing tables
  ensureColumnExists(db, 'instruments', 'data_coverage_1h', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumnExists(db, 'instruments', 'latest_1h_candle', 'TEXT');
  ensureColumnExists(db, 'instruments', 'latest_1h_close', 'REAL');
  ensureColumnExists(db, 'instruments', 'prev_1h_close', 'REAL');
  ensureColumnExists(db, 'instruments', 'data_coverage_30m', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumnExists(db, 'instruments', 'latest_30m_candle', 'TEXT');
  ensureColumnExists(db, 'instruments', 'latest_30m_close', 'REAL');
  ensureColumnExists(db, 'instruments', 'prev_30m_close', 'REAL');
  ensureColumnExists(db, 'instruments', 'avg_traded_value_20bar', 'REAL');

  ensureColumnExists(db, 'market_candles', 'source_interval', 'TEXT');
  ensureColumnExists(db, 'market_candles', 'is_session_partial', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumnExists(db, 'market_candles', 'data_quality', `TEXT NOT NULL DEFAULT 'VALID_SINGLE_SOURCE'`);

  ensureColumnExists(db, 'benchmark_market_candles', 'source_interval', 'TEXT');
  ensureColumnExists(db, 'benchmark_market_candles', 'is_session_partial', 'INTEGER NOT NULL DEFAULT 0');

  ensureColumnExists(db, 'scan_jobs', 'job_type', `TEXT NOT NULL DEFAULT 'SCAN'`);
  ensureColumnExists(db, 'scan_jobs', 'timeframe', `TEXT NOT NULL DEFAULT '30m'`);
  ensureColumnExists(db, 'scan_jobs', 'candle_start', 'TEXT');
  ensureColumnExists(db, 'scan_jobs', 'idempotency_key', 'TEXT');

  ensureColumnExists(db, 'hourly_rankings', 'opportunity_score', 'REAL');
  ensureColumnExists(db, 'hourly_rankings', 'signal_freshness', 'TEXT');
  ensureColumnExists(db, 'hourly_rankings', 'data_quality_class', 'TEXT');
  ensureColumnExists(db, 'hourly_rankings', 'warmup_confidence', `TEXT NOT NULL DEFAULT 'INSUFFICIENT'`);
  ensureColumnExists(db, 'hourly_rankings', 'bars_evaluated', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumnExists(db, 'hourly_rankings', 'data_rev', 'TEXT');
  ensureColumnExists(db, 'hourly_rankings', 'benchmark_rev', 'TEXT');
  ensureColumnExists(db, 'hourly_rankings', 'engine_version', 'TEXT');

  ensureColumnExists(db, 'sync_watermarks', 'last_validated_candle', 'TEXT');
  ensureColumnExists(db, 'sync_watermarks', 'missing_intervals_count', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumnExists(db, 'sync_watermarks', 'next_eligible_sync', 'TEXT');

  ensureColumnExists(db, 'provider_telemetry', 'failed_count', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumnExists(db, 'provider_telemetry', 'avg_response_ms', 'REAL NOT NULL DEFAULT 0');
  ensureColumnExists(db, 'provider_telemetry', 'last_success_at', 'TEXT');
  ensureColumnExists(db, 'provider_telemetry', 'last_verified_candle', 'TEXT');
  ensureColumnExists(db, 'provider_telemetry', 'auth_disabled', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumnExists(db, 'provider_telemetry', 'auth_disabled_reason', 'TEXT');

  // Ensure V4/V5 composite indexes exist on pre-existing databases
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_instruments_exchange_id ON instruments(exchange, id);
    CREATE INDEX IF NOT EXISTS idx_hourly_rankings_job_dir_score ON hourly_rankings(scan_job_id, directional_classification, opportunity_score DESC);
    CREATE INDEX IF NOT EXISTS idx_provider_telemetry_updated ON provider_telemetry(updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_scan_jobs_idempotency ON scan_jobs(idempotency_key);
    CREATE INDEX IF NOT EXISTS idx_scan_jobs_status_type ON scan_jobs(job_type, status, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_job_locks_expires ON job_locks(lease_expires_at);
  `);

  // Non-destructive additive MarketLens V6 tables (preserves all V1-V5 tables and history)
  db.exec(`
    CREATE TABLE IF NOT EXISTS v6_data_freshness (
      instrument_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      expected_candle_start TEXT NOT NULL,
      actual_candle_start TEXT,
      actual_candle_end TEXT,
      bar_count INTEGER NOT NULL DEFAULT 0,
      required_min_bars INTEGER NOT NULL DEFAULT 0,
      lag_trading_slots INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      provider TEXT,
      checked_at TEXT NOT NULL,
      PRIMARY KEY (instrument_id, timeframe)
    );
    CREATE INDEX IF NOT EXISTS idx_v6_freshness_tf_status ON v6_data_freshness(timeframe, status);

    CREATE TABLE IF NOT EXISTS v6_indicator_states (
      instrument_id TEXT NOT NULL,
      indicator_id TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      calculation_mode TEXT NOT NULL,
      last_candle_start TEXT NOT NULL,
      state_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (instrument_id, indicator_id, timeframe, calculation_mode)
    );

    CREATE TABLE IF NOT EXISTS v6_indicator_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scan_job_id TEXT NOT NULL,
      instrument_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      indicator_id TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      calculation_mode TEXT NOT NULL,
      candle_start TEXT,
      trend_state TEXT NOT NULL,
      setup_state TEXT,
      fresh_event TEXT,
      data_quality TEXT NOT NULL,
      is_valid INTEGER NOT NULL DEFAULT 1,
      result_json TEXT NOT NULL,
      calculated_at TEXT NOT NULL,
      UNIQUE(scan_job_id, instrument_id, indicator_id, timeframe, calculation_mode)
    );
    CREATE INDEX IF NOT EXISTS idx_v6_ind_snap_symbol ON v6_indicator_snapshots(symbol, calculated_at DESC);

    CREATE TABLE IF NOT EXISTS v6_indicator_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      instrument_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      indicator_id TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      event_type TEXT NOT NULL,
      event_timestamp TEXT NOT NULL,
      confirmation_timestamp TEXT,
      price REAL,
      details_json TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(instrument_id, indicator_id, timeframe, event_type, event_timestamp)
    );
    CREATE INDEX IF NOT EXISTS idx_v6_ind_events_symbol ON v6_indicator_events(symbol, event_timestamp DESC);

    CREATE TABLE IF NOT EXISTS v6_structural_zones (
      id TEXT PRIMARY KEY,
      instrument_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      zone_type TEXT NOT NULL,
      price_level REAL NOT NULL,
      upper_bound REAL NOT NULL,
      lower_bound REAL NOT NULL,
      origin_timestamp TEXT NOT NULL,
      confirmation_timestamp TEXT NOT NULL,
      tests_count INTEGER NOT NULL DEFAULT 0,
      retests_count INTEGER NOT NULL DEFAULT 0,
      broken_out INTEGER NOT NULL DEFAULT 0,
      invalidated INTEGER NOT NULL DEFAULT 0,
      is_price_sweep_zone INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_v6_zones_symbol_tf ON v6_structural_zones(symbol, timeframe, invalidated);

    CREATE TABLE IF NOT EXISTS v6_scan_results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scan_job_id TEXT NOT NULL,
      engine_version TEXT NOT NULL,
      calculation_mode TEXT NOT NULL,
      is_historical_snapshot INTEGER NOT NULL DEFAULT 0,
      evaluated_at TEXT NOT NULL,
      instrument_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      classification TEXT NOT NULL,
      setup_category TEXT NOT NULL,
      opportunity_score REAL NOT NULL,
      data_quality_state TEXT NOT NULL,
      position_state TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      UNIQUE(scan_job_id, instrument_id, calculation_mode)
    );
    CREATE INDEX IF NOT EXISTS idx_v6_scan_job_class ON v6_scan_results(scan_job_id, classification, opportunity_score DESC);
    CREATE INDEX IF NOT EXISTS idx_v6_scan_symbol ON v6_scan_results(symbol, evaluated_at DESC);

    CREATE TABLE IF NOT EXISTS v6_research_positions (
      id TEXT PRIMARY KEY,
      symbol TEXT NOT NULL,
      instrument_id TEXT NOT NULL,
      strategy_setup TEXT NOT NULL,
      engine_version TEXT NOT NULL,
      status TEXT NOT NULL,
      entry_signal_time TEXT,
      assumed_execution_time TEXT,
      assumed_entry_price REAL,
      initial_stop REAL,
      initial_risk REAL,
      target_price REAL,
      trailing_stop REAL,
      last_evaluation_time TEXT NOT NULL,
      exit_reason TEXT,
      exit_time TEXT,
      exit_price REAL,
      realized_r_multiple REAL,
      notes TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_v6_positions_symbol_status ON v6_research_positions(symbol, status);

    CREATE TABLE IF NOT EXISTS v6_trade_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      position_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      event_type TEXT NOT NULL,
      event_time TEXT NOT NULL,
      price REAL,
      reason TEXT NOT NULL,
      payload_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_v6_trade_events_pos ON v6_trade_events(position_id, event_time DESC);

    CREATE TABLE IF NOT EXISTS v6_parity_fixtures (
      id TEXT PRIMARY KEY,
      symbol TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      indicator_id TEXT NOT NULL,
      calculation_mode TEXT NOT NULL,
      source_label TEXT NOT NULL,
      config_json TEXT NOT NULL,
      csv_content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS v6_parity_results (
      id TEXT PRIMARY KEY,
      fixture_id TEXT,
      symbol TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      indicator_id TEXT NOT NULL,
      calculation_mode TEXT NOT NULL,
      status TEXT NOT NULL,
      reference_bars INTEGER NOT NULL DEFAULT 0,
      compared_outputs INTEGER NOT NULL DEFAULT 0,
      max_numerical_error REAL,
      mismatched_events INTEGER NOT NULL DEFAULT 0,
      first_divergence_json TEXT,
      report_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_v6_parity_symbol ON v6_parity_results(symbol, created_at DESC);

    CREATE TABLE IF NOT EXISTS v6_backtest_runs (
      id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL,
      universe_id TEXT NOT NULL,
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      symbols_evaluated INTEGER NOT NULL DEFAULT 0,
      trades_count INTEGER NOT NULL DEFAULT 0,
      summary_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_v6_backtest_created ON v6_backtest_runs(created_at DESC);
  `);

  // Strictly additive, non-destructive MarketLens V7 & V7.1 tables & columns
  ensureColumnExists(db, 'instruments', 'listing_date', 'TEXT');
  ensureColumnExists(db, 'v6_research_positions', 'is_simulation', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumnExists(db, 'v6_research_positions', 'trailing_stop_effective_at', 'TEXT');
  ensureColumnExists(db, 'v6_research_positions', 'stop_history_json', 'TEXT');

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS v7_setups (
      id TEXT PRIMARY KEY,
      symbol TEXT NOT NULL,
      setup_type TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      created_session_date TEXT NOT NULL,
      expires_after_session TEXT NOT NULL,
      next_trigger_level REAL NOT NULL,
      main_pivot REAL NOT NULL,
      pivot_source TEXT NOT NULL,
      invalidation_level REAL NOT NULL,
      support_reference REAL,
      support_source TEXT,
      room_to_resistance_pct REAL,
      reward_to_risk REAL,
      triggered_at TEXT,
      triggered_price REAL,
      trigger_candle_start TEXT,
      invalidation_reason TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_v7_setups_symbol_status ON v7_setups(symbol, status, updated_at DESC);

    CREATE TABLE IF NOT EXISTS v7_evaluations (
      symbol TEXT PRIMARY KEY,
      instrument_id TEXT NOT NULL,
      scan_id TEXT NOT NULL,
      dashboard_group TEXT NOT NULL,
      status TEXT NOT NULL,
      setup_type TEXT NOT NULL,
      early_opportunity_score REAL NOT NULL DEFAULT 0,
      trend_strength REAL NOT NULL DEFAULT 0,
      watch_eligible INTEGER NOT NULL DEFAULT 0,
      trigger_eligible INTEGER NOT NULL DEFAULT 0,
      is_cached_snapshot INTEGER NOT NULL DEFAULT 0,
      evaluated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_v7_eval_group_score ON v7_evaluations(dashboard_group, early_opportunity_score DESC);

    CREATE TABLE IF NOT EXISTS v7_events (
      event_key TEXT PRIMARY KEY,
      symbol TEXT NOT NULL,
      event_type TEXT NOT NULL,
      event_time TEXT NOT NULL,
      session_date TEXT NOT NULL,
      candle_timestamp TEXT,
      price REAL,
      summary TEXT NOT NULL,
      details_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_v7_events_symbol_time ON v7_events(symbol, event_time DESC);

    CREATE TABLE IF NOT EXISTS v7_alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dedupe_key TEXT NOT NULL UNIQUE,
      symbol TEXT NOT NULL,
      alert_type TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      event_time TEXT NOT NULL,
      price REAL,
      trigger_price REAL,
      resistance_price REAL,
      invalidation_price REAL,
      acknowledged INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_v7_alerts_time ON v7_alerts(created_at DESC);

    CREATE TABLE IF NOT EXISTS v7_alert_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      recipient TEXT NOT NULL DEFAULT 'default',
      instrument_id TEXT NOT NULL,
      setup_id TEXT NOT NULL DEFAULT '',
      transition_type TEXT NOT NULL,
      dedupe_key TEXT NOT NULL UNIQUE,
      symbol TEXT NOT NULL,
      alert_type TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      event_time TEXT NOT NULL,
      price REAL,
      trigger_price REAL,
      resistance_price REAL,
      invalidation_price REAL,
      delivery_status TEXT NOT NULL DEFAULT 'SUPPRESSED_DEV',
      is_simulated INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(recipient, instrument_id, setup_id, transition_type)
    );
    CREATE INDEX IF NOT EXISTS idx_v7_outbox_status ON v7_alert_outbox(delivery_status, created_at DESC);

    CREATE TABLE IF NOT EXISTS v7_coverage_diagnostics (
      instrument_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      bars_available INTEGER NOT NULL DEFAULT 0,
      bars_required INTEGER NOT NULL DEFAULT 0,
      expected_timestamp TEXT,
      received_timestamp TEXT,
      provider TEXT,
      failure_category TEXT NOT NULL,
      failure_detail TEXT,
      lag_trading_slots INTEGER NOT NULL DEFAULT 0,
      last_sync_attempt_at TEXT,
      last_sync_success_at TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (instrument_id, timeframe)
    );
    CREATE INDEX IF NOT EXISTS idx_v7_cov_category ON v7_coverage_diagnostics(failure_category, timeframe);

    CREATE TABLE IF NOT EXISTS v7_sync_jobs (
      job_id TEXT PRIMARY KEY,
      mode TEXT NOT NULL,
      universe_id TEXT NOT NULL,
      status TEXT NOT NULL,
      progress_json TEXT NOT NULL,
      remaining_symbols_json TEXT NOT NULL,
      started_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_v7_sync_jobs_started ON v7_sync_jobs(started_at DESC);

    CREATE TABLE IF NOT EXISTS v7_parameters (
      version INTEGER PRIMARY KEY AUTOINCREMENT,
      label TEXT NOT NULL,
      params_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS universe_membership_snapshots (
      snapshot_id TEXT PRIMARY KEY,
      universe_id TEXT NOT NULL,
      source TEXT NOT NULL,
      effective_date TEXT NOT NULL,
      raw_row_count INTEGER NOT NULL DEFAULT 0,
      accepted_count INTEGER NOT NULL DEFAULT 0,
      excluded_count INTEGER NOT NULL DEFAULT 0,
      duplicate_count INTEGER NOT NULL DEFAULT 0,
      renamed_count INTEGER NOT NULL DEFAULT 0,
      unmapped_count INTEGER NOT NULL DEFAULT 0,
      suspended_count INTEGER NOT NULL DEFAULT 0,
      validation_status TEXT NOT NULL,
      validation_notes TEXT,
      raw_csv_sha256 TEXT,
      is_active INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_uni_snap_active ON universe_membership_snapshots(universe_id, is_active, created_at DESC);

    CREATE TABLE IF NOT EXISTS universe_membership_snapshot_rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      snapshot_id TEXT NOT NULL,
      universe_id TEXT NOT NULL,
      raw_symbol TEXT NOT NULL,
      canonical_symbol TEXT NOT NULL,
      instrument_id TEXT,
      company_name TEXT,
      industry TEXT,
      series TEXT,
      isin TEXT,
      disposition TEXT NOT NULL,
      reason TEXT,
      raw_row_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_uni_snap_rows_snap ON universe_membership_snapshot_rows(snapshot_id, disposition);

    CREATE TABLE IF NOT EXISTS v7_scan_runs (
      run_id TEXT PRIMARY KEY,
      mode TEXT NOT NULL,
      universe_id TEXT NOT NULL,
      membership_snapshot_id TEXT,
      target_candle TEXT NOT NULL,
      config_version INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL,
      requested_timeframes_json TEXT NOT NULL,
      total_symbols INTEGER NOT NULL DEFAULT 0,
      pending_count INTEGER NOT NULL DEFAULT 0,
      running_count INTEGER NOT NULL DEFAULT 0,
      retry_due_count INTEGER NOT NULL DEFAULT 0,
      analyzed_count INTEGER NOT NULL DEFAULT 0,
      blocked_count INTEGER NOT NULL DEFAULT 0,
      terminal_error_count INTEGER NOT NULL DEFAULT 0,
      daily_synced INTEGER NOT NULL DEFAULT 0,
      daily_skipped_fresh INTEGER NOT NULL DEFAULT 0,
      daily_failed INTEGER NOT NULL DEFAULT 0,
      intraday_30m_synced INTEGER NOT NULL DEFAULT 0,
      intraday_30m_failed INTEGER NOT NULL DEFAULT 0,
      watch_eligible_count INTEGER NOT NULL DEFAULT 0,
      trigger_eligible_count INTEGER NOT NULL DEFAULT 0,
      is_complete_snapshot INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      message TEXT,
      error_summary TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_v7_scan_runs_uni_status ON v7_scan_runs(universe_id, status, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_v7_scan_runs_complete ON v7_scan_runs(universe_id, is_complete_snapshot, completed_at DESC);

    CREATE TABLE IF NOT EXISTS v7_scan_work_items (
      run_id TEXT NOT NULL,
      instrument_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      scope_type TEXT NOT NULL DEFAULT 'UNIVERSE',
      state TEXT NOT NULL,
      requested_timeframes_json TEXT NOT NULL,
      processed_timeframes_json TEXT NOT NULL DEFAULT '[]',
      worker_id TEXT,
      lease_expires_at TEXT,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      last_attempt_at TEXT,
      last_success_at TEXT,
      next_retry_at TEXT,
      provider TEXT,
      failure_category TEXT,
      failure_detail TEXT,
      evaluated_status TEXT,
      watch_eligible INTEGER NOT NULL DEFAULT 0,
      trigger_eligible INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (run_id, instrument_id)
    );
    CREATE INDEX IF NOT EXISTS idx_v7_work_run_state ON v7_scan_work_items(run_id, state, next_retry_at);

    CREATE TABLE IF NOT EXISTS v7_run_evaluations (
      run_id TEXT NOT NULL,
      universe_id TEXT NOT NULL,
      membership_snapshot_id TEXT,
      target_candle TEXT NOT NULL,
      config_version INTEGER NOT NULL DEFAULT 1,
      instrument_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      processing_outcome TEXT NOT NULL,
      dashboard_group TEXT NOT NULL,
      status TEXT NOT NULL,
      setup_type TEXT NOT NULL,
      early_opportunity_score REAL NOT NULL DEFAULT 0,
      trend_strength REAL NOT NULL DEFAULT 0,
      watch_eligible INTEGER NOT NULL DEFAULT 0,
      trigger_eligible INTEGER NOT NULL DEFAULT 0,
      is_cached_snapshot INTEGER NOT NULL DEFAULT 0,
      evaluated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (run_id, instrument_id)
    );
    CREATE INDEX IF NOT EXISTS idx_v7_run_eval_uni ON v7_run_evaluations(run_id, dashboard_group, early_opportunity_score DESC);

    CREATE TABLE IF NOT EXISTS v7_scheduler_heartbeats (
      worker_id TEXT PRIMARY KEY,
      last_heartbeat_at TEXT NOT NULL,
      last_cycle_started_at TEXT,
      last_cycle_completed_at TEXT,
      last_success_at TEXT,
      next_due_at TEXT,
      backlog_count INTEGER NOT NULL DEFAULT 0,
      last_status TEXT NOT NULL,
      last_error TEXT,
      details_json TEXT
    );
  `);

  // Additive V7.1 columns on v7_setups
  ensureColumnExists(db, 'v7_setups', 'instrument_id', 'TEXT');
  ensureColumnExists(db, 'v7_setups', 'pivot_origin', 'TEXT');
  ensureColumnExists(db, 'v7_setups', 'source_confirmation_time', 'TEXT');
  ensureColumnExists(db, 'v7_setups', 'reference_atr', 'REAL');
  ensureColumnExists(db, 'v7_setups', 'arming_time', 'TEXT');
  ensureColumnExists(db, 'v7_setups', 'last_processed_bar', 'TEXT');
  ensureColumnExists(db, 'v7_setups', 'first_crossing_bar', 'TEXT');
  ensureColumnExists(db, 'v7_setups', 'first_crossing_outcome', 'TEXT');
  ensureColumnExists(db, 'v7_setups', 'first_crossing_reason', 'TEXT');
  ensureColumnExists(db, 'v7_setups', 'breakout_event_time', 'TEXT');
  ensureColumnExists(db, 'v7_setups', 'is_ambiguous', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumnExists(db, 'v7_setups', 'qualifying_paths_json', 'TEXT');
  ensureColumnExists(db, 'v7_setups', 'watch_only_incomplete', 'INTEGER NOT NULL DEFAULT 0');

  // Additive V7.2 snapshot publication table & scan run adjustment_mode
  db.exec(`
    CREATE TABLE IF NOT EXISTS v7_published_snapshots (
      universe_id TEXT PRIMARY KEY,
      published_run_id TEXT NOT NULL,
      source_run_id TEXT NOT NULL,
      membership_snapshot_id TEXT,
      target_candle TEXT NOT NULL,
      adjustment_mode TEXT NOT NULL DEFAULT 'TRADINGVIEW_ADJUSTED',
      config_version INTEGER NOT NULL DEFAULT 1,
      published_seq INTEGER NOT NULL DEFAULT 1,
      source_started_at TEXT NOT NULL,
      total_symbols INTEGER NOT NULL DEFAULT 0,
      analyzed_count INTEGER NOT NULL DEFAULT 0,
      blocked_count INTEGER NOT NULL DEFAULT 0,
      watch_eligible_count INTEGER NOT NULL DEFAULT 0,
      trigger_eligible_count INTEGER NOT NULL DEFAULT 0,
      published_at TEXT NOT NULL
    );
  `);
  ensureColumnExists(db, 'v7_scan_runs', 'adjustment_mode', "TEXT DEFAULT 'TRADINGVIEW_ADJUSTED'");

  // Record versioned migration markers idempotently
  const recordMig = db.prepare(
    `INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)`
  );
  const migNow = new Date().toISOString();
  recordMig.run(1, 'v7_initial_tables', migNow);
  recordMig.run(2, 'v7_1_setup_lifecycle_and_outbox', migNow);
  recordMig.run(3, 'v7_1_membership_snapshots_and_durable_scan_runs', migNow);
  recordMig.run(4, 'v7_2_atomic_published_snapshots', migNow);

  // Fix legacy daily scan_jobs that received an intraday default column value during earlier migration.
  db.prepare(`
    UPDATE scan_jobs
    SET timeframe = '1d'
    WHERE timeframe IN ('1h', '30m')
      AND candle_start IS NULL
      AND (
        benchmark_status LIKE 'READY (%'
        OR active_provider IN ('TEJHQ', 'YAHOO', 'EODHD')
      )
  `).run();

  // Upgrade untouched pre-V2 restrictive ranking config cleanly without deleting existing records.
  const rankRows = db
    .prepare(`SELECT version, config_json FROM ranking_configurations ORDER BY version DESC LIMIT 1`)
    .get() as { version: number; config_json: string } | undefined;
  if (rankRows) {
    try {
      const parsed = JSON.parse(rankRows.config_json) as RankingConfig;
      if (
        rankRows.version === 1 &&
        parsed.minConfluenceScore === 65 &&
        parsed.minAlignedBidirectional === 3 &&
        parsed.minOpposingMargin === 15 &&
        parsed.liquidityFilters?.enabled === true
      ) {
        db.prepare(`INSERT INTO ranking_configurations (config_json, created_at) VALUES (?, ?)`).run(
          JSON.stringify(DEFAULT_RANKING_CONFIG),
          new Date().toISOString()
        );
      }
    } catch {
      // ignore malformed
    }
  }
}

export function getDbPath(): string {
  const cfg = resolveStorageConfig();
  if (cfg.backend === 'postgres') {
    throw new Error(
      'DB_BACKEND=postgres runtime repositories are unsupported/unverified on this server; refusing to fall back to an empty SQLite database. ' +
        'Keep DB_BACKEND=sqlite for live operation and use scripts/migrate-sqlite-to-pg.ts to stage PostgreSQL cutover.'
    );
  }
  return cfg.sqlitePath ?? path.resolve('./data/marketlens.db');
}

export function getDb(): DatabaseSync {
  if (dbInstance) return dbInstance;

  const dbPath = getDbPath();
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Non-destructive migration: if default ./data/marketlens.db does not exist yet
  // while a legacy root ./marketlens.db exists, copy it cleanly so zero historical records are lost.
  // If copy fails, preserve all originals, clean up only any incomplete destination file, and abort initialization.
  const legacyRootDb = path.resolve('./marketlens.db');
  if (!process.env.SQLITE_PATH && !fs.existsSync(dbPath) && fs.existsSync(legacyRootDb)) {
    const createdDestFiles: string[] = [];
    try {
      fs.copyFileSync(legacyRootDb, dbPath);
      createdDestFiles.push(dbPath);
      if (fs.existsSync(`${legacyRootDb}-wal`)) {
        fs.copyFileSync(`${legacyRootDb}-wal`, `${dbPath}-wal`);
        createdDestFiles.push(`${dbPath}-wal`);
      }
      if (fs.existsSync(`${legacyRootDb}-shm`)) {
        fs.copyFileSync(`${legacyRootDb}-shm`, `${dbPath}-shm`);
        createdDestFiles.push(`${dbPath}-shm`);
      }
    } catch (copyErr) {
      for (const partial of createdDestFiles) {
        try {
          if (fs.existsSync(partial)) fs.rmSync(partial, { force: true });
        } catch {
          // ignore cleanup failure on partial destination copy only
        }
      }
      throw new Error(
        `Failed to copy legacy SQLite database from ${path.basename(legacyRootDb)} to ${path.basename(dbPath)}; ` +
          `all original files were preserved untouched. Manually back up the original database and restore before restarting. ` +
          `Cause: ${copyErr instanceof Error ? copyErr.message : String(copyErr)}`
      );
    }
  }

  const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'utf8');
  const formatCorruptionError = (detail: string): Error =>
    new Error(
      `SQLite integrity check failed for ${path.basename(dbPath)} (${detail}). ` +
        `Initialization halted and all original files (.db, -wal, -shm) were preserved untouched. ` +
        `Backup/Restore: copy the .db, -wal, and -shm files to a safe archive, then restore from your latest VACUUM INTO backup or run sqlite3 ".recover" on a copy before restarting.`
    );

  // Preflight existing file without opening read-write so SQLite itself never modifies or unlinks -wal/-shm on corrupt files
  if (fs.existsSync(dbPath)) {
    const stat = fs.statSync(dbPath);
    if (stat.size > 0) {
      if (stat.size < SQLITE_MAGIC.length) {
        throw formatCorruptionError('file is truncated / not a SQLite database');
      }
      const fd = fs.openSync(dbPath, 'r');
      const header = Buffer.alloc(SQLITE_MAGIC.length);
      try {
        fs.readSync(fd, header, 0, SQLITE_MAGIC.length, 0);
      } finally {
        fs.closeSync(fd);
      }
      if (!header.equals(SQLITE_MAGIC)) {
        throw formatCorruptionError('file is not a database (invalid SQLite header)');
      }

      // Run read-only quick_check before any read-write open
      let roDb: DatabaseSync | null = null;
      try {
        roDb = new DatabaseSync(dbPath, { readOnly: true });
        const check = roDb.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined;
        if (check?.quick_check !== 'ok') {
          throw new Error(`SQLite quick_check failed: ${check?.quick_check ?? 'unknown'}`);
        }
      } catch (roErr) {
        const msg = roErr instanceof Error ? roErr.message : String(roErr);
        if (/quick_check failed|malformed|not a database|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(msg)) {
          throw formatCorruptionError(msg);
        }
        throw roErr;
      } finally {
        if (roDb) {
          try {
            roDb.close();
          } catch {
            // ignore
          }
        }
      }
    }
  }

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 5000;');
    const check = db.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined;
    if (check?.quick_check !== 'ok') {
      throw new Error(`SQLite quick_check failed: ${check?.quick_check ?? 'unknown'}`);
    }
    db.exec('PRAGMA synchronous = FULL;');
    db.exec(SQLITE_SCHEMA_SQL);
    runSafeMigrations(db);
    seedDefaults(db);
  } catch (err) {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore close failure
      }
      db = null;
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    const isCorruption =
      /quick_check failed|malformed|not a database|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(errMsg);
    if (isCorruption) {
      throw formatCorruptionError(errMsg);
    }
    throw err;
  }

  dbInstance = db;
  return db;
}

export function closeDb(): void {
  if (dbInstance) {
    try {
      dbInstance.exec('PRAGMA wal_checkpoint(PASSIVE);');
    } catch {
      // ignore checkpoint warning during shutdown
    }
    try {
      dbInstance.close();
    } catch {
      // ignore close errors during shutdown
    }
    dbInstance = null;
  }
}

export function resetDbForTests(): void {
  closeDb();
}

/**
 * Produces a consistent snapshot backup of the live WAL SQLite database using VACUUM INTO.
 */
export function createSafeSqliteBackup(db: DatabaseSync, destPath: string): { path: string; bytes: number } {
  const resolved = path.resolve(destPath);
  const dir = path.dirname(resolved);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (fs.existsSync(resolved)) {
    fs.rmSync(resolved, { force: true });
  }
  db.exec('PRAGMA wal_checkpoint(PASSIVE);');
  const safeLiteral = resolved.replace(/'/g, "''");
  db.exec(`VACUUM INTO '${safeLiteral}'`);
  const stat = fs.statSync(resolved);
  return { path: resolved, bytes: stat.size };
}

export function createInMemoryDbForTests(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(SQLITE_SCHEMA_SQL);
  runSafeMigrations(db);
  seedDefaults(db);
  return db;
}

function seedDefaults(db: DatabaseSync): void {
  const now = new Date().toISOString();

  // Seed default indicator config if empty
  const indCount = db.prepare('SELECT COUNT(*) as c FROM indicator_configurations').get() as { c: number };
  if (indCount.c === 0) {
    db.prepare(
      'INSERT INTO indicator_configurations (label, is_default_mode, config_json, created_at) VALUES (?, ?, ?, ?)'
    ).run(
      DEFAULT_INDICATOR_CONFIG.label,
      1,
      JSON.stringify(DEFAULT_INDICATOR_CONFIG),
      now
    );
  }

  // Seed default ranking config if empty
  const rankCount = db.prepare('SELECT COUNT(*) as c FROM ranking_configurations').get() as { c: number };
  if (rankCount.c === 0) {
    db.prepare(
      'INSERT INTO ranking_configurations (config_json, created_at) VALUES (?, ?)'
    ).run(JSON.stringify(DEFAULT_RANKING_CONFIG), now);
  }

  // Seed default data sources (30M primary architecture)
  const srcStmt = db.prepare(`
    INSERT OR IGNORE INTO data_sources (id, name, enabled, priority, status, quota_limit, quota_used, notes)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?)
  `);
  srcStmt.run(
    'YAHOO',
    'Yahoo Finance (30M OHLCV & ^NSEI Benchmark)',
    process.env.ENABLE_YAHOO_FINANCE === 'false' ? 0 : 1,
    1,
    process.env.ENABLE_YAHOO_FINANCE === 'false' ? 'DISABLED' : 'CONFIGURED_UNVERIFIED',
    null,
    'Unofficial personal research adapter; provides native NSE 30M equity (.NS) and Nifty 50 (^NSEI) 30M bars (~58d lookback). Status becomes VERIFIED only after a live request succeeds.'
  );
  srcStmt.run(
    'DATACEDAR',
    'DataCedar (NSE 15m/1m → 30M Rollup)',
    process.env.DATACEDAR_API_KEY ? 1 : 0,
    2,
    process.env.DATACEDAR_API_KEY ? 'CONFIGURED_UNVERIFIED' : 'KEY_NOT_CONFIGURED',
    null,
    'Official NSE 15m/1m bars aggregated to canonical 30M via api.datacedar.com/v3 (Explorer free tier: 1 req/sec, 3 symbols/batch, 7-day intraday history).'
  );
  srcStmt.run(
    'INDIANAPI',
    'IndianAPI (NSE Intraday 5m/1m → 30M Rollup)',
    process.env.INDIANAPI_API_KEY ? 1 : 0,
    3,
    process.env.INDIANAPI_API_KEY ? 'CONFIGURED_UNVERIFIED' : 'KEY_NOT_CONFIGURED',
    null,
    'Verified free-tier NSE API (indianapi.in; requires INDIANAPI_API_KEY, 20 req/min, max 2 concurrent). Validates full OHLCV before 30M rollup.'
  );
  srcStmt.run(
    'TEJHQ',
    'TejHQ (NSE Daily Reference & Universe)',
    1,
    4,
    'CONFIGURED_UNVERIFIED',
    1000,
    'Daily EOD NSE equity OHLCV, market snapshots, corporate actions, and universe discovery. Never used for 30M candles.'
  );
  srcStmt.run(
    'EODHD',
    'EODHD (Daily Reference Only)',
    process.env.EODHD_API_KEY ? 1 : 0,
    5,
    process.env.EODHD_API_KEY ? 'CONFIGURED_UNVERIFIED' : 'KEY_NOT_CONFIGURED',
    20,
    'Optional daily-only EOD reference (requires EODHD_API_KEY; free tier 20 calls/day). Never used for 30M candles.'
  );
  srcStmt.run(
    'ALPHA_VANTAGE',
    'Alpha Vantage (Daily Validation Only)',
    process.env.ALPHA_VANTAGE_API_KEY ? 1 : 0,
    6,
    process.env.ALPHA_VANTAGE_API_KEY ? 'CONFIGURED_UNVERIFIED' : 'KEY_NOT_CONFIGURED',
    25,
    'Limited daily validation adapter (requires ALPHA_VANTAGE_API_KEY; 25 calls/day). Never used for 30M candles.'
  );
  srcStmt.run(
    'BHARATSTOCK',
    'BharatStock (Unconnected)',
    0,
    7,
    'UNCONNECTED',
    null,
    'No BharatStock API adapter or credentials are connected in this build. Marked UNCONNECTED honestly until a real provider adapter is implemented and verified.'
  );
  srcStmt.run(
    'CSV_IMPORT',
    '30M / Sub-30M CSV, Parquet & HF Minute Archive',
    1,
    8,
    'LOCAL_AVAILABLE',
    null,
    'Local upload of 30M CSV/Parquet, 1m/5m/15m CSV (NSE 09:15 30M rollup), HuggingFace minute-to-30M warmup, and TradingView 30M parity CSV.'
  );

  // Seed default universes
  const uniStmt = db.prepare(`
    INSERT OR IGNORE INTO stock_universes (id, name, description, is_official_index, is_custom, source, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  uniStmt.run('ALL_NSE_EQ', 'All Eligible NSE Equities', 'Complete NSE EQ/BE universe synced from exchange snapshot (ETFs/REITs/bonds excluded by default).', 0, 0, 'EXCHANGE_SNAPSHOT', now);
  uniStmt.run('NIFTY_50', 'Nifty 50', 'Verified Nifty 50 index constituents.', 1, 0, 'NIFTY_INDICES_REFERENCE', now);
  uniStmt.run('NIFTY_100', 'Nifty 100', 'Nifty 50 + Nifty Next 50 index constituents.', 1, 0, 'NIFTY_INDICES_REFERENCE', now);
  uniStmt.run('NIFTY_200', 'Nifty 200', 'Verified Nifty 200 constituent list.', 1, 0, 'USER_OR_INDEX_IMPORT', now);
  uniStmt.run('NIFTY_500', 'Nifty 500', 'Verified Nifty 500 constituent list (default V4 30M research universe).', 1, 0, 'USER_OR_INDEX_IMPORT', now);
  uniStmt.run('NIFTY_MIDCAP', 'Nifty Midcap 150', 'Verified Nifty Midcap 150 constituent list.', 1, 0, 'USER_OR_INDEX_IMPORT', now);
  uniStmt.run('NIFTY_SMALLCAP', 'Nifty Smallcap 250', 'Verified Nifty Smallcap 250 constituent list.', 1, 0, 'USER_OR_INDEX_IMPORT', now);
  uniStmt.run('CUSTOM_WATCHLIST', 'Custom Watchlist', 'User-maintained personal watchlist.', 0, 1, 'USER', now);
  uniStmt.run('USER_IMPORTED', 'User-Imported Universe', 'Custom stock universe imported via CSV.', 0, 1, 'CSV_IMPORT', now);

  // Default settings (V4 30M)
  const settingStmt = db.prepare(`INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`);
  settingStmt.run('adjustment_mode', 'TRADINGVIEW_ADJUSTED', now);
  settingStmt.run('default_universe', 'NIFTY_500', now);
  settingStmt.run(
    'scan_schedule_ist',
    '09:48,10:18,10:48,11:18,11:48,12:18,12:48,13:18,13:48,14:18,14:48,15:18,15:33',
    now
  );
  settingStmt.run('discrepancy_close_pct', '0.5', now);
  settingStmt.run('discrepancy_volume_pct', '5.0', now);
  settingStmt.run('include_shortened_closing_candle', 'true', now);
  settingStmt.run('sync_mode', 'OPTIMIZED', now);
  settingStmt.run('auto_hourly_sync', 'true', now);
  settingStmt.run('auto_30m_sync', 'true', now);
  settingStmt.run('strategy_profile', 'SOURCE_PARITY_30M', now);
}

export function getLatestIndicatorConfig(db: DatabaseSync): IndicatorConfigBundle {
  const row = db.prepare('SELECT version, label, is_default_mode, config_json, created_at FROM indicator_configurations ORDER BY version DESC LIMIT 1').get() as {
    version: number;
    label: string;
    is_default_mode: number;
    config_json: string;
    created_at: string;
  };
  const parsed = JSON.parse(row.config_json);
  return {
    ...DEFAULT_INDICATOR_CONFIG,
    ...parsed,
    strategyProfile: parsed.strategyProfile ?? 'SOURCE_PARITY_30M',
    version: row.version,
    label: row.label,
    isDefaultMode: Boolean(row.is_default_mode),
    updatedAt: row.created_at,
  };
}

export function getLatestRankingConfig(db: DatabaseSync): RankingConfig {
  const row = db.prepare('SELECT version, config_json, created_at FROM ranking_configurations ORDER BY version DESC LIMIT 1').get() as {
    version: number;
    config_json: string;
    created_at: string;
  };
  const parsed = JSON.parse(row.config_json);
  return {
    ...DEFAULT_RANKING_CONFIG,
    ...parsed,
    strategyProfile: parsed.strategyProfile ?? 'SOURCE_PARITY_30M',
    opportunityWeights: {
      ...DEFAULT_OPPORTUNITY_WEIGHTS,
      ...(parsed.opportunityWeights || {}),
    },
    liquidityFilters: {
      ...DEFAULT_RANKING_CONFIG.liquidityFilters,
      ...(parsed.liquidityFilters || {}),
    },
    version: row.version,
    updatedAt: row.created_at,
  };
}
