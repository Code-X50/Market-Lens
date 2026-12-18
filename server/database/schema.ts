export const SQLITE_SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS app_auth (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  passcode_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS instruments (
  id TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  company_name TEXT NOT NULL,
  exchange TEXT NOT NULL,
  isin TEXT,
  series TEXT NOT NULL DEFAULT 'EQ',
  sector TEXT,
  is_non_equity INTEGER NOT NULL DEFAULT 0,
  listing_status TEXT NOT NULL DEFAULT 'ACTIVE',
  data_coverage_days INTEGER NOT NULL DEFAULT 0,
  latest_session_date TEXT,
  latest_close REAL,
  prev_close REAL,
  avg_traded_value_20d REAL,
  data_coverage_1h INTEGER NOT NULL DEFAULT 0,
  latest_1h_candle TEXT,
  latest_1h_close REAL,
  prev_1h_close REAL,
  data_coverage_30m INTEGER NOT NULL DEFAULT 0,
  latest_30m_candle TEXT,
  latest_30m_close REAL,
  prev_30m_close REAL,
  avg_traded_value_20bar REAL,
  primary_source TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_instruments_symbol ON instruments(symbol);
CREATE INDEX IF NOT EXISTS idx_instruments_exchange ON instruments(exchange);
CREATE INDEX IF NOT EXISTS idx_instruments_exchange_id ON instruments(exchange, id);

CREATE TABLE IF NOT EXISTS daily_candles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  instrument_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  exchange TEXT NOT NULL,
  session_date TEXT NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL NOT NULL,
  source TEXT NOT NULL,
  adjustment_mode TEXT NOT NULL,
  is_final INTEGER NOT NULL DEFAULT 1,
  fetched_at TEXT NOT NULL,
  UNIQUE(instrument_id, session_date, adjustment_mode)
);

CREATE INDEX IF NOT EXISTS idx_candles_lookup ON daily_candles(instrument_id, adjustment_mode, session_date);
CREATE INDEX IF NOT EXISTS idx_candles_date ON daily_candles(session_date);

CREATE TABLE IF NOT EXISTS benchmark_candles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  exchange TEXT NOT NULL,
  session_date TEXT NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL NOT NULL DEFAULT 0,
  source TEXT NOT NULL,
  is_final INTEGER NOT NULL DEFAULT 1,
  fetched_at TEXT NOT NULL,
  UNIQUE(symbol, session_date)
);

CREATE INDEX IF NOT EXISTS idx_benchmark_lookup ON benchmark_candles(symbol, session_date);

CREATE TABLE IF NOT EXISTS corporate_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  exchange TEXT NOT NULL,
  isin TEXT,
  ex_date TEXT NOT NULL,
  action_type TEXT NOT NULL,
  ratio_numerator REAL,
  ratio_denominator REAL,
  cash_amount REAL,
  raw_subject TEXT,
  source TEXT NOT NULL,
  UNIQUE(symbol, exchange, ex_date, action_type, raw_subject)
);

CREATE TABLE IF NOT EXISTS stock_universes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  is_official_index INTEGER NOT NULL DEFAULT 0,
  is_custom INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS universe_memberships (
  universe_id TEXT NOT NULL,
  instrument_id TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (universe_id, instrument_id)
);

CREATE TABLE IF NOT EXISTS data_sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'UNKNOWN',
  quota_limit INTEGER,
  quota_used INTEGER NOT NULL DEFAULT 0,
  last_checked_at TEXT,
  last_error TEXT,
  notes TEXT
);

CREATE TABLE IF NOT EXISTS data_validation_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  instrument_id TEXT,
  symbol TEXT NOT NULL,
  session_date TEXT,
  severity TEXT NOT NULL,
  check_name TEXT NOT NULL,
  message TEXT NOT NULL,
  source_a TEXT,
  source_b TEXT,
  quarantined INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_validation_date ON data_validation_logs(created_at DESC);

CREATE TABLE IF NOT EXISTS indicator_configurations (
  version INTEGER PRIMARY KEY AUTOINCREMENT,
  label TEXT NOT NULL,
  is_default_mode INTEGER NOT NULL DEFAULT 1,
  config_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS indicator_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_date TEXT NOT NULL,
  instrument_id TEXT NOT NULL,
  indicator_id TEXT NOT NULL,
  indicator_config_version INTEGER NOT NULL,
  direction TEXT NOT NULL,
  event TEXT,
  event_date TEXT,
  signal_age INTEGER,
  strength REAL NOT NULL,
  is_valid INTEGER NOT NULL,
  result_json TEXT NOT NULL,
  UNIQUE(session_date, instrument_id, indicator_id, indicator_config_version)
);

CREATE TABLE IF NOT EXISTS ranking_configurations (
  version INTEGER PRIMARY KEY AUTOINCREMENT,
  config_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS daily_rankings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scan_job_id TEXT NOT NULL,
  session_date TEXT NOT NULL,
  instrument_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  category TEXT NOT NULL,
  bullish_score REAL,
  bearish_score REAL,
  bullish_agreement_count INTEGER NOT NULL DEFAULT 0,
  bearish_agreement_count INTEGER NOT NULL DEFAULT 0,
  classification TEXT NOT NULL,
  lifecycle TEXT NOT NULL,
  latest_signal TEXT,
  signal_age INTEGER,
  setup_type TEXT,
  has_fresh_entry INTEGER NOT NULL DEFAULT 0,
  data_quality_status TEXT NOT NULL,
  exclusion_reason TEXT,
  indicator_config_version INTEGER NOT NULL,
  ranking_config_version INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  UNIQUE(session_date, instrument_id, indicator_config_version, ranking_config_version)
);

CREATE INDEX IF NOT EXISTS idx_rankings_session ON daily_rankings(session_date, category);

CREATE TABLE IF NOT EXISTS scan_jobs (
  id TEXT PRIMARY KEY,
  job_type TEXT NOT NULL DEFAULT 'SCAN',
  timeframe TEXT NOT NULL DEFAULT '30m',
  candle_start TEXT,
  universe_id TEXT NOT NULL,
  session_date TEXT NOT NULL,
  status TEXT NOT NULL,
  total_instruments INTEGER NOT NULL DEFAULT 0,
  processed_instruments INTEGER NOT NULL DEFAULT 0,
  succeeded_count INTEGER NOT NULL DEFAULT 0,
  excluded_count INTEGER NOT NULL DEFAULT 0,
  incomplete_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  bullish_qualified_count INTEGER NOT NULL DEFAULT 0,
  bearish_qualified_count INTEGER NOT NULL DEFAULT 0,
  active_provider TEXT NOT NULL,
  benchmark_status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  message TEXT,
  idempotency_key TEXT
);

CREATE TABLE IF NOT EXISTS scan_job_errors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scan_job_id TEXT NOT NULL,
  instrument_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  error_stage TEXT NOT NULL,
  error_message TEXT NOT NULL,
  retryable INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS watchlists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  symbols_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Non-destructive Multi-Timeframe (30M + 1H + 1D) & V4 Architecture Tables --
CREATE TABLE IF NOT EXISTS market_candles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  instrument_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  exchange TEXT NOT NULL,
  timeframe TEXT NOT NULL DEFAULT '30m',
  candle_start TEXT NOT NULL,
  candle_end TEXT NOT NULL,
  session_date TEXT NOT NULL,
  duration_minutes INTEGER NOT NULL DEFAULT 30,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL NOT NULL,
  source TEXT NOT NULL,
  source_interval TEXT,
  is_session_partial INTEGER NOT NULL DEFAULT 0,
  data_quality TEXT NOT NULL DEFAULT 'VALID_SINGLE_SOURCE',
  adjustment_mode TEXT NOT NULL,
  is_final INTEGER NOT NULL DEFAULT 1,
  fetched_at TEXT NOT NULL,
  UNIQUE(instrument_id, timeframe, candle_start, adjustment_mode)
);

CREATE INDEX IF NOT EXISTS idx_market_candles_lookup
  ON market_candles(instrument_id, timeframe, adjustment_mode, candle_start);
CREATE INDEX IF NOT EXISTS idx_market_candles_start
  ON market_candles(timeframe, candle_start);

CREATE TABLE IF NOT EXISTS benchmark_market_candles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  exchange TEXT NOT NULL,
  timeframe TEXT NOT NULL DEFAULT '30m',
  candle_start TEXT NOT NULL,
  candle_end TEXT NOT NULL,
  session_date TEXT NOT NULL,
  duration_minutes INTEGER NOT NULL DEFAULT 30,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL NOT NULL DEFAULT 0,
  source TEXT NOT NULL,
  source_interval TEXT,
  is_session_partial INTEGER NOT NULL DEFAULT 0,
  is_final INTEGER NOT NULL DEFAULT 1,
  fetched_at TEXT NOT NULL,
  UNIQUE(symbol, timeframe, candle_start)
);

CREATE INDEX IF NOT EXISTS idx_bench_market_lookup
  ON benchmark_market_candles(symbol, timeframe, candle_start);

CREATE TABLE IF NOT EXISTS hourly_indicator_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timeframe TEXT NOT NULL DEFAULT '30m',
  candle_start TEXT NOT NULL,
  session_date TEXT NOT NULL,
  instrument_id TEXT NOT NULL,
  indicator_id TEXT NOT NULL,
  indicator_config_version INTEGER NOT NULL,
  direction TEXT NOT NULL,
  event TEXT,
  event_date TEXT,
  signal_age INTEGER,
  strength REAL NOT NULL,
  is_valid INTEGER NOT NULL,
  result_json TEXT NOT NULL,
  UNIQUE(timeframe, candle_start, instrument_id, indicator_id, indicator_config_version)
);

CREATE TABLE IF NOT EXISTS hourly_rankings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scan_job_id TEXT NOT NULL,
  timeframe TEXT NOT NULL DEFAULT '30m',
  candle_start TEXT NOT NULL,
  candle_end TEXT NOT NULL,
  session_date TEXT NOT NULL,
  instrument_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  category TEXT NOT NULL,
  directional_classification TEXT NOT NULL,
  bullish_score REAL,
  bearish_score REAL,
  opportunity_score REAL,
  net_directional_score REAL,
  bullish_agreement_count INTEGER NOT NULL DEFAULT 0,
  bearish_agreement_count INTEGER NOT NULL DEFAULT 0,
  classification TEXT NOT NULL,
  lifecycle TEXT NOT NULL,
  signal_freshness TEXT,
  latest_signal TEXT,
  signal_age INTEGER,
  setup_type TEXT,
  has_fresh_entry INTEGER NOT NULL DEFAULT 0,
  is_stale_candle INTEGER NOT NULL DEFAULT 0,
  data_quality_status TEXT NOT NULL,
  data_quality_class TEXT,
  warmup_confidence TEXT NOT NULL DEFAULT 'INSUFFICIENT',
  bars_evaluated INTEGER NOT NULL DEFAULT 0,
  exclusion_reason TEXT,
  indicator_config_version INTEGER NOT NULL,
  ranking_config_version INTEGER NOT NULL,
  data_rev TEXT,
  benchmark_rev TEXT,
  engine_version TEXT,
  payload_json TEXT NOT NULL,
  UNIQUE(timeframe, candle_start, instrument_id, indicator_config_version, ranking_config_version)
);

CREATE INDEX IF NOT EXISTS idx_hourly_rankings_job
  ON hourly_rankings(scan_job_id, directional_classification);
CREATE INDEX IF NOT EXISTS idx_hourly_rankings_candle
  ON hourly_rankings(timeframe, candle_start, category);

CREATE TABLE IF NOT EXISTS sync_watermarks (
  instrument_id TEXT NOT NULL,
  timeframe TEXT NOT NULL DEFAULT '30m',
  last_candle_start TEXT,
  last_validated_candle TEXT,
  missing_intervals_count INTEGER NOT NULL DEFAULT 0,
  last_synced_at TEXT,
  next_eligible_sync TEXT,
  provider_id TEXT,
  status TEXT NOT NULL DEFAULT 'OK',
  last_error TEXT,
  PRIMARY KEY (instrument_id, timeframe)
);

CREATE TABLE IF NOT EXISTS provider_telemetry (
  provider_id TEXT PRIMARY KEY,
  requests_count INTEGER NOT NULL DEFAULT 0,
  success_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  rate_limit_count INTEGER NOT NULL DEFAULT 0,
  avg_response_ms REAL NOT NULL DEFAULT 0,
  cooldown_until TEXT,
  last_429_at TEXT,
  last_success_at TEXT,
  last_verified_candle TEXT,
  last_error TEXT,
  auth_disabled INTEGER NOT NULL DEFAULT 0,
  auth_disabled_reason TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_provider_telemetry_updated
  ON provider_telemetry(updated_at DESC);

CREATE TABLE IF NOT EXISTS job_locks (
  lock_key TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  lease_expires_at TEXT NOT NULL,
  metadata_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_job_locks_expires
  ON job_locks(lease_expires_at);

CREATE TABLE IF NOT EXISTS historical_import_jobs (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  timeframe TEXT NOT NULL DEFAULT '30m',
  status TEXT NOT NULL,
  total_items INTEGER NOT NULL DEFAULT 0,
  processed_items INTEGER NOT NULL DEFAULT 0,
  stocks_imported INTEGER NOT NULL DEFAULT 0,
  candles_imported INTEGER NOT NULL DEFAULT 0,
  failed_records INTEGER NOT NULL DEFAULT 0,
  cursor_state TEXT,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  message TEXT
);
`;
