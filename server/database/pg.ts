/**
 * MarketLens V7.1 — PostgreSQL Storage Adapter (`pg.Pool`).
 *
 * Provides:
 *  - Parameterized PostgreSQL connection pooling with redacted diagnostics (no credentials in logs/responses)
 *  - Versioned schema migrations (PostgreSQL DDL matching SQLite logical tables)
 *  - Atomic transaction helper (`withPgTransaction`)
 *  - Concurrency-safe scan work item claiming via `FOR UPDATE SKIP LOCKED`
 *  - Explicit health verification (`checkPgHealth`)
 */

import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';

let pgPool: Pool | null = null;

export function redactPostgresUrl(rawUrl: string | undefined | null): string | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname || 'unknown-host';
    const port = parsed.port ? `:${parsed.port}` : '';
    const dbName = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '/postgres';
    return `${parsed.protocol}//***@${host}${port}${dbName}`;
  } catch {
    return 'postgres://***@invalid-url';
  }
}

export function isPostgresUrl(value: string | undefined | null): boolean {
  if (!value) return false;
  return /^postgres(ql)?:\/\//i.test(value.trim());
}

export function getPgPool(connectionString?: string): Pool {
  if (pgPool && !connectionString) return pgPool;
  const url = (connectionString ?? process.env.DATABASE_URL ?? '').trim();
  if (!isPostgresUrl(url)) {
    throw new Error(
      'PostgreSQL storage requested, but DATABASE_URL is missing or not a valid postgres:// / postgresql:// URL.'
    );
  }
  const pool = new Pool({
    connectionString: url,
    max: Math.max(2, Number(process.env.PG_POOL_MAX ?? 10)),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ssl:
      process.env.PGSSLMODE === 'disable'
        ? false
        : /sslmode=require/i.test(url)
          ? { rejectUnauthorized: process.env.PG_SSL_REJECT_UNAUTHORIZED !== 'false' }
          : undefined,
  });
  if (!connectionString) {
    pgPool = pool;
  }
  return pool;
}

export async function closePgPool(): Promise<void> {
  if (pgPool) {
    const target = pgPool;
    pgPool = null;
    await target.end();
  }
}

export async function withPgTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw err;
  } finally {
    client.release();
  }
}

export const PG_SCHEMA_MIGRATIONS: ReadonlyArray<{ version: number; name: string; sql: string }> = [
  {
    version: 1,
    name: 'v7_1_core_tables',
    sql: `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS stock_universes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        is_official_index INTEGER NOT NULL DEFAULT 0,
        is_custom INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
      );

      CREATE TABLE IF NOT EXISTS instruments (
        id TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        company_name TEXT NOT NULL,
        exchange TEXT NOT NULL,
        isin TEXT,
        series TEXT NOT NULL DEFAULT 'EQ',
        sector TEXT,
        listing_date TEXT,
        is_non_equity INTEGER NOT NULL DEFAULT 0,
        listing_status TEXT NOT NULL DEFAULT 'ACTIVE',
        data_coverage_days INTEGER NOT NULL DEFAULT 0,
        latest_session_date TEXT,
        latest_close DOUBLE PRECISION,
        prev_close DOUBLE PRECISION,
        data_coverage_1h INTEGER NOT NULL DEFAULT 0,
        latest_1h_candle TEXT,
        latest_1h_close DOUBLE PRECISION,
        prev_1h_close DOUBLE PRECISION,
        data_coverage_30m INTEGER NOT NULL DEFAULT 0,
        latest_30m_candle TEXT,
        latest_30m_close DOUBLE PRECISION,
        prev_30m_close DOUBLE PRECISION,
        avg_traded_value_20d DOUBLE PRECISION,
        avg_traded_value_20bar DOUBLE PRECISION,
        primary_source TEXT,
        updated_at TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pg_instruments_symbol ON instruments(symbol);

      CREATE TABLE IF NOT EXISTS universe_memberships (
        universe_id TEXT NOT NULL,
        instrument_id TEXT NOT NULL,
        added_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (universe_id, instrument_id)
      );

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
      );

      CREATE TABLE IF NOT EXISTS watchlists (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        symbols_json TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
      );

      CREATE TABLE IF NOT EXISTS data_sources (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 10,
        status TEXT NOT NULL,
        quota_limit INTEGER,
        quota_used INTEGER NOT NULL DEFAULT 0,
        last_checked_at TIMESTAMPTZ,
        last_error TEXT,
        notes TEXT
      );

      CREATE TABLE IF NOT EXISTS indicator_configurations (
        version SERIAL PRIMARY KEY,
        label TEXT NOT NULL,
        is_default_mode INTEGER NOT NULL DEFAULT 1,
        config_json TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ranking_configurations (
        version SERIAL PRIMARY KEY,
        config_json TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL
      );

      CREATE TABLE IF NOT EXISTS v7_parameters (
        version SERIAL PRIMARY KEY,
        label TEXT NOT NULL,
        params_json TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL
      );
    `,
  },
  {
    version: 2,
    name: 'v7_1_market_data_and_positions',
    sql: `
      CREATE TABLE IF NOT EXISTS daily_candles (
        instrument_id TEXT NOT NULL,
        symbol TEXT NOT NULL,
        exchange TEXT NOT NULL,
        session_date TEXT NOT NULL,
        open DOUBLE PRECISION NOT NULL,
        high DOUBLE PRECISION NOT NULL,
        low DOUBLE PRECISION NOT NULL,
        close DOUBLE PRECISION NOT NULL,
        volume DOUBLE PRECISION NOT NULL,
        source TEXT NOT NULL,
        adjustment_mode TEXT NOT NULL,
        is_final INTEGER NOT NULL DEFAULT 1,
        fetched_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (instrument_id, session_date, adjustment_mode)
      );
      CREATE INDEX IF NOT EXISTS idx_pg_daily_candles_sym ON daily_candles(symbol, session_date);

      CREATE TABLE IF NOT EXISTS market_candles (
        instrument_id TEXT NOT NULL,
        symbol TEXT NOT NULL,
        exchange TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        candle_start TIMESTAMPTZ NOT NULL,
        candle_end TIMESTAMPTZ NOT NULL,
        session_date TEXT NOT NULL,
        duration_minutes INTEGER NOT NULL DEFAULT 30,
        open DOUBLE PRECISION NOT NULL,
        high DOUBLE PRECISION NOT NULL,
        low DOUBLE PRECISION NOT NULL,
        close DOUBLE PRECISION NOT NULL,
        volume DOUBLE PRECISION NOT NULL,
        source TEXT NOT NULL,
        source_interval TEXT,
        is_session_partial INTEGER NOT NULL DEFAULT 0,
        data_quality TEXT NOT NULL DEFAULT 'VALID_SINGLE_SOURCE',
        adjustment_mode TEXT NOT NULL,
        is_final INTEGER NOT NULL DEFAULT 1,
        fetched_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (instrument_id, timeframe, candle_start, adjustment_mode)
      );
      CREATE INDEX IF NOT EXISTS idx_pg_market_candles_sym ON market_candles(instrument_id, timeframe, candle_start);

      CREATE TABLE IF NOT EXISTS benchmark_candles (
        symbol TEXT NOT NULL,
        exchange TEXT NOT NULL,
        session_date TEXT NOT NULL,
        open DOUBLE PRECISION NOT NULL,
        high DOUBLE PRECISION NOT NULL,
        low DOUBLE PRECISION NOT NULL,
        close DOUBLE PRECISION NOT NULL,
        volume DOUBLE PRECISION NOT NULL,
        source TEXT NOT NULL,
        is_final INTEGER NOT NULL DEFAULT 1,
        fetched_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (symbol, session_date)
      );

      CREATE TABLE IF NOT EXISTS sync_watermarks (
        instrument_id TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        last_synced_at TIMESTAMPTZ,
        last_candle_start TEXT,
        last_validated_candle TEXT,
        missing_intervals_count INTEGER NOT NULL DEFAULT 0,
        next_eligible_sync TIMESTAMPTZ,
        provider_id TEXT,
        status TEXT NOT NULL DEFAULT 'PENDING',
        last_error TEXT,
        PRIMARY KEY (instrument_id, timeframe)
      );

      CREATE TABLE IF NOT EXISTS v6_research_positions (
        id TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        instrument_id TEXT NOT NULL,
        strategy_setup TEXT NOT NULL,
        engine_version TEXT NOT NULL,
        status TEXT NOT NULL,
        entry_signal_time TEXT,
        assumed_execution_time TEXT,
        assumed_entry_price DOUBLE PRECISION,
        initial_stop DOUBLE PRECISION,
        initial_risk DOUBLE PRECISION,
        target_price DOUBLE PRECISION,
        trailing_stop DOUBLE PRECISION,
        trailing_stop_effective_at TEXT,
        stop_history_json TEXT,
        is_simulation INTEGER NOT NULL DEFAULT 0,
        last_evaluation_time TEXT NOT NULL,
        exit_reason TEXT,
        exit_time TEXT,
        exit_price DOUBLE PRECISION,
        realized_r_multiple DOUBLE PRECISION,
        notes TEXT
      );

      CREATE TABLE IF NOT EXISTS v6_trade_events (
        id SERIAL PRIMARY KEY,
        position_id TEXT NOT NULL,
        symbol TEXT NOT NULL,
        event_type TEXT NOT NULL,
        event_time TEXT NOT NULL,
        price DOUBLE PRECISION,
        reason TEXT NOT NULL,
        payload_json TEXT
      );
    `,
  },
  {
    version: 3,
    name: 'v7_1_setups_outbox_snapshots_and_durable_runs',
    sql: `
      CREATE TABLE IF NOT EXISTS v7_setups (
        id TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        instrument_id TEXT,
        setup_type TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        created_session_date TEXT NOT NULL,
        expires_after_session TEXT NOT NULL,
        next_trigger_level DOUBLE PRECISION NOT NULL,
        main_pivot DOUBLE PRECISION NOT NULL,
        pivot_source TEXT NOT NULL,
        pivot_origin TEXT,
        source_confirmation_time TEXT,
        reference_atr DOUBLE PRECISION,
        arming_time TEXT,
        invalidation_level DOUBLE PRECISION NOT NULL,
        support_reference DOUBLE PRECISION,
        support_source TEXT,
        room_to_resistance_pct DOUBLE PRECISION,
        reward_to_risk DOUBLE PRECISION,
        triggered_at TEXT,
        triggered_price DOUBLE PRECISION,
        trigger_candle_start TEXT,
        invalidation_reason TEXT,
        last_processed_bar TEXT,
        first_crossing_bar TEXT,
        first_crossing_outcome TEXT,
        first_crossing_reason TEXT,
        breakout_event_time TEXT,
        is_ambiguous INTEGER NOT NULL DEFAULT 0,
        qualifying_paths_json TEXT,
        watch_only_incomplete INTEGER NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL
      );

      CREATE TABLE IF NOT EXISTS v7_events (
        event_key TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        event_type TEXT NOT NULL,
        event_time TEXT NOT NULL,
        session_date TEXT NOT NULL,
        candle_timestamp TEXT,
        price DOUBLE PRECISION,
        summary TEXT NOT NULL,
        details_json TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL
      );

      CREATE TABLE IF NOT EXISTS v7_alerts (
        id SERIAL PRIMARY KEY,
        dedupe_key TEXT NOT NULL UNIQUE,
        symbol TEXT NOT NULL,
        alert_type TEXT NOT NULL,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        event_time TEXT NOT NULL,
        price DOUBLE PRECISION,
        trigger_price DOUBLE PRECISION,
        resistance_price DOUBLE PRECISION,
        invalidation_price DOUBLE PRECISION,
        acknowledged INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL
      );

      CREATE TABLE IF NOT EXISTS v7_alert_outbox (
        id SERIAL PRIMARY KEY,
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
        price DOUBLE PRECISION,
        trigger_price DOUBLE PRECISION,
        resistance_price DOUBLE PRECISION,
        invalidation_price DOUBLE PRECISION,
        delivery_status TEXT NOT NULL DEFAULT 'SUPPRESSED_DEV',
        is_simulated INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        UNIQUE(recipient, instrument_id, setup_id, transition_type)
      );

      CREATE TABLE IF NOT EXISTS v7_evaluations (
        symbol TEXT PRIMARY KEY,
        instrument_id TEXT NOT NULL,
        scan_id TEXT NOT NULL,
        dashboard_group TEXT NOT NULL,
        status TEXT NOT NULL,
        setup_type TEXT NOT NULL,
        early_opportunity_score DOUBLE PRECISION NOT NULL DEFAULT 0,
        trend_strength DOUBLE PRECISION NOT NULL DEFAULT 0,
        watch_eligible INTEGER NOT NULL DEFAULT 0,
        trigger_eligible INTEGER NOT NULL DEFAULT 0,
        is_cached_snapshot INTEGER NOT NULL DEFAULT 0,
        evaluated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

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
        updated_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (instrument_id, timeframe)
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
        created_at TIMESTAMPTZ NOT NULL
      );

      CREATE TABLE IF NOT EXISTS universe_membership_snapshot_rows (
        id SERIAL PRIMARY KEY,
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
        created_at TIMESTAMPTZ NOT NULL
      );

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
        started_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        completed_at TIMESTAMPTZ,
        message TEXT,
        error_summary TEXT
      );

      CREATE TABLE IF NOT EXISTS v7_scan_work_items (
        run_id TEXT NOT NULL,
        instrument_id TEXT NOT NULL,
        symbol TEXT NOT NULL,
        scope_type TEXT NOT NULL DEFAULT 'UNIVERSE',
        state TEXT NOT NULL,
        requested_timeframes_json TEXT NOT NULL,
        processed_timeframes_json TEXT NOT NULL DEFAULT '[]',
        worker_id TEXT,
        lease_expires_at TIMESTAMPTZ,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        last_attempt_at TIMESTAMPTZ,
        last_success_at TIMESTAMPTZ,
        next_retry_at TIMESTAMPTZ,
        provider TEXT,
        failure_category TEXT,
        failure_detail TEXT,
        evaluated_status TEXT,
        watch_eligible INTEGER NOT NULL DEFAULT 0,
        trigger_eligible INTEGER NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (run_id, instrument_id)
      );
      CREATE INDEX IF NOT EXISTS idx_pg_work_run_state ON v7_scan_work_items(run_id, state, next_retry_at);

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
        early_opportunity_score DOUBLE PRECISION NOT NULL DEFAULT 0,
        trend_strength DOUBLE PRECISION NOT NULL DEFAULT 0,
        watch_eligible INTEGER NOT NULL DEFAULT 0,
        trigger_eligible INTEGER NOT NULL DEFAULT 0,
        is_cached_snapshot INTEGER NOT NULL DEFAULT 0,
        evaluated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        PRIMARY KEY (run_id, instrument_id)
      );

      CREATE TABLE IF NOT EXISTS v7_sync_jobs (
        job_id TEXT PRIMARY KEY,
        mode TEXT NOT NULL,
        universe_id TEXT NOT NULL,
        status TEXT NOT NULL,
        progress_json TEXT NOT NULL,
        remaining_symbols_json TEXT NOT NULL,
        started_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        completed_at TIMESTAMPTZ
      );

      CREATE TABLE IF NOT EXISTS v7_scheduler_heartbeats (
        worker_id TEXT PRIMARY KEY,
        last_heartbeat_at TIMESTAMPTZ NOT NULL,
        last_cycle_started_at TIMESTAMPTZ,
        last_cycle_completed_at TIMESTAMPTZ,
        last_success_at TIMESTAMPTZ,
        next_due_at TIMESTAMPTZ,
        backlog_count INTEGER NOT NULL DEFAULT 0,
        last_status TEXT NOT NULL,
        last_error TEXT,
        details_json TEXT
      );
    `,
  },
  {
    version: 4,
    name: 'v7_2_atomic_published_snapshots',
    sql: `
      ALTER TABLE v7_scan_runs ADD COLUMN IF NOT EXISTS adjustment_mode TEXT DEFAULT 'TRADINGVIEW_ADJUSTED';
      CREATE TABLE IF NOT EXISTS provider_telemetry (
        provider_id TEXT PRIMARY KEY, requests_count BIGINT NOT NULL DEFAULT 0,
        success_count BIGINT NOT NULL DEFAULT 0, failed_count BIGINT NOT NULL DEFAULT 0,
        rate_limit_count BIGINT NOT NULL DEFAULT 0, avg_response_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
        cooldown_until TIMESTAMPTZ, last_429_at TIMESTAMPTZ, last_success_at TIMESTAMPTZ,
        last_verified_candle TEXT, last_error TEXT, auth_disabled INTEGER NOT NULL DEFAULT 0,
        auth_disabled_reason TEXT, updated_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE IF NOT EXISTS benchmark_market_candles (
        symbol TEXT NOT NULL, exchange TEXT NOT NULL, timeframe TEXT NOT NULL DEFAULT '30m',
        candle_start TIMESTAMPTZ NOT NULL, candle_end TIMESTAMPTZ NOT NULL, session_date TEXT NOT NULL,
        duration_minutes INTEGER NOT NULL DEFAULT 30,
        open DOUBLE PRECISION NOT NULL, high DOUBLE PRECISION NOT NULL, low DOUBLE PRECISION NOT NULL,
        close DOUBLE PRECISION NOT NULL, volume DOUBLE PRECISION NOT NULL DEFAULT 0,
        source TEXT NOT NULL, source_interval TEXT, is_session_partial INTEGER NOT NULL DEFAULT 0,
        is_final INTEGER NOT NULL DEFAULT 1, fetched_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (symbol, timeframe, candle_start)
      );
      CREATE TABLE IF NOT EXISTS historical_import_jobs (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, timeframe TEXT NOT NULL DEFAULT '30m', status TEXT NOT NULL,
        total_items INTEGER NOT NULL DEFAULT 0, processed_items INTEGER NOT NULL DEFAULT 0,
        stocks_imported INTEGER NOT NULL DEFAULT 0, candles_imported INTEGER NOT NULL DEFAULT 0,
        failed_records INTEGER NOT NULL DEFAULT 0, cursor_state TEXT, started_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL, completed_at TIMESTAMPTZ, message TEXT
      );
      CREATE TABLE IF NOT EXISTS v7_published_snapshots (
        universe_id TEXT PRIMARY KEY,
        published_run_id TEXT NOT NULL,
        source_run_id TEXT NOT NULL,
        membership_snapshot_id TEXT,
        target_candle TEXT NOT NULL,
        adjustment_mode TEXT NOT NULL DEFAULT 'TRADINGVIEW_ADJUSTED',
        config_version INTEGER NOT NULL DEFAULT 1,
        published_seq INTEGER NOT NULL DEFAULT 1,
        source_started_at TIMESTAMPTZ NOT NULL,
        total_symbols INTEGER NOT NULL DEFAULT 0,
        analyzed_count INTEGER NOT NULL DEFAULT 0,
        blocked_count INTEGER NOT NULL DEFAULT 0,
        watch_eligible_count INTEGER NOT NULL DEFAULT 0,
        trigger_eligible_count INTEGER NOT NULL DEFAULT 0,
        published_at TIMESTAMPTZ NOT NULL
      );
    `,
  },
];

export async function runPgMigrations(pool: Pool): Promise<{ appliedVersions: number[] }> {
  const appliedVersions: number[] = [];
  await withPgTransaction(pool, async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    const existing = await client.query<{ version: number }>(
      `SELECT version FROM schema_migrations ORDER BY version ASC`
    );
    const doneSet = new Set(existing.rows.map((r) => Number(r.version)));

    for (const mig of PG_SCHEMA_MIGRATIONS) {
      if (doneSet.has(mig.version)) continue;
      await client.query(mig.sql);
      await client.query(
        `INSERT INTO schema_migrations (version, name, applied_at) VALUES ($1, $2, NOW()) ON CONFLICT (version) DO NOTHING`,
        [mig.version, mig.name]
      );
      appliedVersions.push(mig.version);
    }
  });
  return { appliedVersions };
}

export interface ClaimedPgWorkItem {
  run_id: string;
  instrument_id: string;
  symbol: string;
  scope_type: string;
  attempt_count: number;
}

/**
 * Concurrency-safe PostgreSQL work claiming using `FOR UPDATE SKIP LOCKED`.
 * Picks pending, awaiting_data, expired-lease in_progress, or due retry_scheduled rows.
 */
export async function claimNextPgWorkBatch(
  pool: Pool,
  options: {
    runId: string;
    workerId: string;
    batchSize?: number;
    leaseSeconds?: number;
  }
): Promise<ClaimedPgWorkItem[]> {
  const batchSize = Math.max(1, Math.min(100, options.batchSize ?? 25));
  const leaseSeconds = Math.max(30, options.leaseSeconds ?? 180);
  return withPgTransaction(pool, async (client) => {
    const res: QueryResult<ClaimedPgWorkItem & QueryResultRow> = await client.query(
      `WITH candidate AS (
         SELECT run_id, instrument_id
         FROM v7_scan_work_items
         WHERE run_id = $1
           AND (
             state IN ('PENDING', 'AWAITING_DATA')
             OR (state = 'RETRY_SCHEDULED' AND (next_retry_at IS NULL OR next_retry_at <= NOW()))
             OR (state = 'IN_PROGRESS' AND (lease_expires_at IS NULL OR lease_expires_at <= NOW()))
           )
         ORDER BY
           CASE scope_type WHEN 'PRIORITY_EXTERNAL' THEN 0 ELSE 1 END ASC,
           attempt_count ASC,
           symbol ASC
         FOR UPDATE SKIP LOCKED
         LIMIT $2
       )
       UPDATE v7_scan_work_items w
       SET state = 'IN_PROGRESS',
           worker_id = $3,
           lease_expires_at = NOW() + ($4 || ' seconds')::INTERVAL,
           attempt_count = w.attempt_count + 1,
           last_attempt_at = NOW(),
           updated_at = NOW()
       FROM candidate c
       WHERE w.run_id = c.run_id AND w.instrument_id = c.instrument_id
       RETURNING w.run_id, w.instrument_id, w.symbol, w.scope_type, w.attempt_count`,
      [options.runId, batchSize, options.workerId, String(leaseSeconds)]
    );
    return res.rows;
  });
}

export async function checkPgHealth(connectionString?: string): Promise<{
  connected: boolean;
  redactedUrl: string | null;
  serverVersion: string | null;
  migrationVersion: number | null;
  error: string | null;
}> {
  const raw = (connectionString ?? process.env.DATABASE_URL ?? '').trim();
  const redactedUrl = redactPostgresUrl(raw);
  if (!isPostgresUrl(raw)) {
    return {
      connected: false,
      redactedUrl,
      serverVersion: null,
      migrationVersion: null,
      error: 'DATABASE_URL is not configured.',
    };
  }
  let pool: Pool | null = null;
  try {
    pool = getPgPool(connectionString);
    const ver = await pool.query<{ version: string }>('SELECT version() AS version');
    let migVer: number | null = null;
    try {
      const m = await pool.query<{ v: number | null }>(
        'SELECT MAX(version) AS v FROM schema_migrations'
      );
      migVer = m.rows[0]?.v ?? null;
    } catch {
      migVer = null;
    }
    return {
      connected: true,
      redactedUrl,
      serverVersion: ver.rows[0]?.version?.split(',')[0] ?? 'PostgreSQL',
      migrationVersion: migVer,
      error: null,
    };
  } catch (err) {
    return {
      connected: false,
      redactedUrl,
      serverVersion: null,
      migrationVersion: null,
      error: 'PostgreSQL health check failed. Check connectivity and authentication.',
    };
  } finally {
    if (connectionString && pool) {
      await pool.end().catch(() => {});
    }
  }
}
