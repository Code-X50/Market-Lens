import crypto from 'node:crypto';
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import {
  checkPasscode,
  claimFirstAdminPasscode,
  getAuthStatus,
  requireAuthMiddleware,
  signSessionToken,
} from '../auth.ts';
import { getAutomationConfig, MARKET_CONFIG } from '../config/market.ts';
import {
  DEFAULT_INDICATOR_CONFIG,
  DEFAULT_OPPORTUNITY_WEIGHTS,
  DEFAULT_RANKING_CONFIG,
  getDb,
  getLatestIndicatorConfig,
  getLatestRankingConfig,
} from '../database/db.ts';
import {
  getIstNow,
  getLatestCompleted30mCandle,
  getMarketSessionStatus,
  getNextScheduled30mSync,
  isNseMarketOpenNow,
  isNseTradingDay,
} from '../jobs/calendar.ts';
import {
  cancelScanJob,
  getScanJob,
  pauseScanJob,
  resumeScanJob,
  startMarketScanJob,
} from '../jobs/scanner.ts';
import {
  getSchedulerStatus,
  runAutomated30mCycle,
  setAutoScanEnabled,
} from '../jobs/scheduler.ts';
import {
  cancelSyncJob,
  getSyncJob,
  startHistoricalInitJob,
  startMarketSyncJob,
} from '../jobs/sync.ts';
import {
  extractCsvFilesFromZipBuffer,
  parse30mOhlcvCsv,
  parseBenchmark1hCsv,
  parseBenchmark30mCsv,
  parseBenchmarkCsv,
  parseBhavcopyOrOhlcvCsv,
  parseCorporateActionsCsv,
  parseHourlyOhlcvCsv,
  parseSub30mCsvTo30m,
  parseSubHourlyCsvTo1h,
  parseTradingViewParityCsv,
} from '../providers/csvImport.ts';
import { providerManager } from '../providers/manager.ts';
import { parse30mParquetBuffer, parseHourlyParquetBuffer } from '../providers/parquetImport.ts';
import { evaluateChandelierExit } from '../quant/indicators/chandelierExit.ts';
import { evaluateDailySwingPro } from '../quant/indicators/dailySwingPro.ts';
import { evaluateMansfieldRS } from '../quant/indicators/mansfieldRS.ts';
import { evaluateSqueezeMomentum } from '../quant/indicators/squeezeMomentum.ts';
import { evaluateVcpMinervini } from '../quant/indicators/vcpMinervini.ts';
import { buildSharedIndicatorSeries } from '../quant/primitives/sharedCache.ts';
import { evaluateAndScoreStock, sortDirectionalRankings } from '../quant/ranking/scorer.ts';
import { formatIstCandleLabel } from '../quant/session1h.ts';
import type {
  AdjustmentMode,
  BenchmarkCandle,
  DailyCandle,
  Instrument,
  MarketCandle,
  StockRankingRecord,
  StrategyProfile,
} from '../types.ts';
import {
  detectNonEquity,
  getUniverseInstrumentIds,
  syncOfficialNiftyUniverses,
  syncStaticIndexMemberships,
} from '../universe/universes.ts';
import { validateCandles } from '../validation/candleValidator.ts';
import { mountV7Routes } from './v7Routes.ts';

function maskSecret(val: string | undefined): { configured: boolean; masked: string | null } {
  const s = val?.trim();
  if (!s) return { configured: false, masked: null };
  if (s.length <= 6) return { configured: true, masked: '******' };
  return { configured: true, masked: `${s.slice(0, 4)}••••${s.slice(-4)}` };
}

function getAppSetting(db: ReturnType<typeof getDb>, key: string, fallback: string): string {
  const row = db.prepare(`SELECT value FROM app_settings WHERE key = ?`).get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? fallback;
}

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void>
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

/**
 * Constant-time secret verification using SHA-256 digests so secret length is never leaked.
 */
export function verifyCronSecretConstantTime(
  provided: string | undefined,
  expected: string | undefined
): boolean {
  const p = provided?.trim();
  const e = expected?.trim();
  if (!p || !e) return false;
  const h1 = crypto.createHash('sha256').update(p).digest();
  const h2 = crypto.createHash('sha256').update(e).digest();
  return crypto.timingSafeEqual(h1, h2);
}

/**
 * Lightweight in-memory fixed-window rate limiter keyed by client IP.
 */
function createRateLimiter(options: { windowMs: number; max: number; label: string }): RequestHandler {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    let entry = buckets.get(ip);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + options.windowMs };
      buckets.set(ip, entry);
      if (buckets.size > 2000) {
        for (const [k, v] of buckets.entries()) {
          if (now >= v.resetAt) buckets.delete(k);
        }
      }
    }
    entry.count++;
    if (entry.count > options.max) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        error: 'rate_limited',
        message: `Too many ${options.label} requests. Please retry in ${retryAfterSec}s.`,
      });
      return;
    }
    next();
  };
}

export function createApiRouter(): Router {
  const router = Router();
  const activeTf = MARKET_CONFIG.timeframe; // '30m'

  const authRateLimiter = createRateLimiter({
    windowMs: 5 * 60_000,
    max: 15,
    label: 'authentication',
  });
  const heavyActionLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 12,
    label: 'scan/sync',
  });

  // ---- Auth Endpoints (Public) ----
  router.get('/auth/status', (_req: Request, res: Response) => {
    const db = getDb();
    res.json(getAuthStatus(db));
  });

  router.post('/auth/claim', authRateLimiter, (req: Request, res: Response) => {
    const schema = z.object({ passcode: z.string().min(4).max(128) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'validation_error', message: 'Passcode must be 4-128 characters.' });
      return;
    }
    const db = getDb();
    const ok = claimFirstAdminPasscode(db, parsed.data.passcode);
    if (!ok) {
      res.status(409).json({ error: 'already_claimed', message: 'Admin passcode is already configured.' });
      return;
    }
    const token = signSessionToken();
    res.json({ token, claimed: true });
  });

  router.post('/auth/login', authRateLimiter, (req: Request, res: Response) => {
    const schema = z.object({ passcode: z.string().min(1).max(128) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'validation_error', message: 'Passcode is required.' });
      return;
    }
    const db = getDb();
    if (!checkPasscode(db, parsed.data.passcode)) {
      res.status(401).json({ error: 'invalid_credentials', message: 'Invalid passcode.' });
      return;
    }
    const token = signSessionToken();
    res.json({ token });
  });

  // ---- Protected External Scheduler Endpoints (Constant-time Authorization: Bearer or X-Cron-Secret) ----
  const handleCronTrigger = asyncHandler(async (req: Request, res: Response) => {
    const cronSecret = process.env.CRON_SECRET?.trim();
    if (!cronSecret) {
      res.status(503).json({
        error: 'cron_secret_not_configured',
        message: 'CRON_SECRET is not configured on the server.',
      });
      return;
    }
    const authHdr = req.headers.authorization?.toString().trim();
    const bearerSecret = authHdr && authHdr.toLowerCase().startsWith('bearer ') ? authHdr.slice(7).trim() : undefined;
    const headerSecret = req.headers['x-cron-secret']?.toString();
    const provided = bearerSecret || headerSecret;

    if (!verifyCronSecretConstantTime(provided, cronSecret)) {
      res.status(401).json({
        error: 'unauthorized',
        message: 'Valid Authorization: Bearer <CRON_SECRET> or X-Cron-Secret header required.',
      });
      return;
    }

    const force = req.query.force === '1' || req.query.force === 'true';
    const result = await runAutomated30mCycle({ force });
    res.json({ started: !result.skipped, timeframe: activeTf, ...result });
  });
  router.post('/jobs/30m-scan', handleCronTrigger);
  router.post('/jobs/hourly-scan', handleCronTrigger);
  router.post('/jobs/daily-scan', handleCronTrigger);

  // ---- All Research Endpoints Require Session Authentication ----
  router.use(requireAuthMiddleware);

  // GET /api/market/status
  router.get('/market/status', (_req: Request, res: Response) => {
    const db = getDb();
    syncStaticIndexMemberships(db);

    const now = new Date();
    const ist = getIstNow();
    const includeShort = getAppSetting(db, 'include_shortened_closing_candle', 'true') !== 'false';
    const auto30mSync =
      getAppSetting(db, 'auto_30m_sync', getAppSetting(db, 'auto_hourly_sync', 'true')) !== 'false';
    const syncMode = getAppSetting(db, 'sync_mode', 'OPTIMIZED');

    const latestCompleted30m = getLatestCompleted30mCandle(now, includeShort);
    const nextSync = getNextScheduled30mSync(
      now,
      MARKET_CONFIG.candleSettlementDelayMinutes,
      includeShort
    );

    const benchRow = db
      .prepare(
        `SELECT candle_start, candle_end, session_date, close, source, duration_minutes
         FROM benchmark_market_candles
         WHERE symbol = 'NIFTY50' AND timeframe = ?
         ORDER BY candle_start DESC LIMIT 1`
      )
      .get(activeTf) as
      | {
          candle_start: string;
          candle_end: string;
          session_date: string;
          close: number;
          source: string;
          duration_minutes: number;
        }
      | undefined;

    const latestSyncedRow = db
      .prepare(`SELECT MAX(candle_start) as c FROM market_candles WHERE timeframe = ?`)
      .get(activeTf) as { c: string | null };

    const latestScanJobRow = db
      .prepare(
        `SELECT id FROM scan_jobs WHERE job_type = 'SCAN' AND timeframe = ? ORDER BY started_at DESC LIMIT 1`
      )
      .get(activeTf) as { id: string } | undefined;

    const latestSyncJobRow = db
      .prepare(
        `SELECT id FROM scan_jobs WHERE job_type = 'SYNC' AND timeframe = ? ORDER BY started_at DESC LIMIT 1`
      )
      .get(activeTf) as { id: string } | undefined;

    const totalInst = (
      db
        .prepare(`SELECT COUNT(*) as c FROM instruments WHERE listing_status = 'ACTIVE' AND is_non_equity = 0`)
        .get() as { c: number }
    ).c;

    const withMin30m = (
      db
        .prepare(`SELECT COUNT(*) as c FROM instruments WHERE is_non_equity = 0 AND data_coverage_30m >= ?`)
        .get(MARKET_CONFIG.minimumWarmupBars) as { c: number }
    ).c;

    const withWarmup750 = (
      db
        .prepare(`SELECT COUNT(*) as c FROM instruments WHERE is_non_equity = 0 AND data_coverage_30m >= ?`)
        .get(MARKET_CONFIG.preferredWarmupBars) as { c: number }
    ).c;

    const autoCfg = getAutomationConfig();
    const reqSummary = providerManager.getHourlyRequestSummary();
    const schedulerStatus = getSchedulerStatus(db);
    const marketSessionStatus = getMarketSessionStatus(now);
    const nextSyncV5 = getNextScheduled30mSync(now, autoCfg.publicationDelaySeconds, includeShort);

    const latestPublishedSnapshotId =
      schedulerStatus.lastPublishedSnapshotId ??
      (latestScanJobRow ? latestScanJobRow.id : null);

    const completedPayload = {
      candleStart: latestCompleted30m.candleStart,
      candleEnd: latestCompleted30m.candleEnd,
      durationMinutes: latestCompleted30m.durationMinutes,
      isSessionPartial: latestCompleted30m.isSessionPartial,
      sessionDate: latestCompleted30m.sessionDate,
      istLabel: formatIstCandleLabel(latestCompleted30m.candleStart),
    };

    const storagePath = process.env.SQLITE_PATH || './data/marketlens.db';
    const isPersistentMount = storagePath.startsWith('/mnt/') || storagePath.startsWith('/var/data/');

    res.json({
      market: 'NSE India',
      currency: 'INR',
      marketConfig: {
        ...MARKET_CONFIG,
        includeShortenedClosingCandle: includeShort,
      },
      istNow: ist,
      isTradingDayToday: isNseTradingDay(ist.date),
      isMarketOpen: isNseMarketOpenNow(now),
      latestCompleted30mCandle: completedPayload,
      latestCompleted1hCandle: completedPayload, // compat alias
      latestSynced30mCandle: latestSyncedRow.c,
      latestSynced30mLabel: latestSyncedRow.c ? formatIstCandleLabel(latestSyncedRow.c) : null,
      latestSynced1hCandle: latestSyncedRow.c, // compat alias
      latestSynced1hLabel: latestSyncedRow.c ? formatIstCandleLabel(latestSyncedRow.c) : null,
      nextScheduled30mSync: nextSyncV5,
      nextScheduled1hSync: nextSyncV5, // compat alias
      auto30mSync: schedulerStatus.enabled,
      autoHourlySync: schedulerStatus.enabled,
      syncMode,
      latestPublishedSnapshotId,
      scheduler: schedulerStatus,
      automation: {
        enabled: schedulerStatus.enabled,
        mode: schedulerStatus.mode,
        universe: schedulerStatus.universe,
        timeframe: MARKET_CONFIG.timeframe,
        publicationDelaySeconds: schedulerStatus.publicationDelaySeconds,
        marketStatus: marketSessionStatus,
        lastSyncAt: schedulerStatus.lastSyncAt,
        lastScanAt: schedulerStatus.lastScanAt,
        lastPublishedSnapshotId: latestPublishedSnapshotId,
        currentJobStatus: schedulerStatus.currentJobStatus,
        missedIntervalsCount: schedulerStatus.missedIntervalsCount,
        startupReady: schedulerStatus.startupReady,
        nifty500Count: schedulerStatus.nifty500Meta.memberCount,
        nifty500VerifiedAt: schedulerStatus.nifty500Meta.lastVerifiedAt,
        nifty500Official: schedulerStatus.nifty500Meta.isOfficialVerified,
        nextScheduledSync: nextSyncV5,
      },
      benchmark: {
        symbol: 'NIFTY50',
        timeframe: activeTf,
        status: benchRow ? 'AVAILABLE' : 'UNAVAILABLE',
        latestCandleStart: benchRow?.candle_start ?? null,
        latestCandleLabel: benchRow ? formatIstCandleLabel(benchRow.candle_start) : null,
        latestSessionDate: benchRow?.session_date ?? null,
        latestClose: benchRow?.close ?? null,
        source: benchRow?.source ?? null,
      },
      universeCounts: {
        totalInstruments: totalInst,
        withMinCoverage: withMin30m,
        withPreferredWarmup: withWarmup750,
        coveragePct: totalInst > 0 ? Number(((withMin30m / totalInst) * 100).toFixed(1)) : 0,
      },
      hourlyRequestSummary: reqSummary,
      latestScanJob: latestScanJobRow ? getScanJob(db, latestScanJobRow.id) : null,
      latestSyncJob: latestSyncJobRow ? getSyncJob(db, latestSyncJobRow.id) : null,
      schedulerGuidance: {
        scheduleIst:
          '09:47, 10:17, 10:47, 11:17, 11:47, 12:17, 12:47, 13:17, 13:47, 14:17, 14:47, 15:17, 15:32 IST (+2m publication delay)',
        endpoint: 'POST /api/jobs/30m-scan',
        cronSecretConfigured: Boolean(process.env.CRON_SECRET?.trim()),
      },
      storageBackend: {
        engine: 'SQLite (WAL)',
        mode: isPersistentMount ? 'CLOUD_PERSISTENT' : 'LOCAL_PERSISTENT',
        path: storagePath,
        ephemeralWarning:
          'Local SQLite WAL storage persists across local restarts. On stateless containers without a mounted persistent volume (SQLITE_PATH on persistent storage), filesystem data is ephemeral across cold container replacements.',
      },
    });
  });

  // POST /api/automation/toggle (enable or disable autonomous Nifty 500 30m scanning)
  router.post('/automation/toggle', (req: Request, res: Response) => {
    const schema = z.object({ enabled: z.boolean() });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'validation_error', message: 'Expected { enabled: boolean }.' });
      return;
    }
    const db = getDb();
    setAutoScanEnabled(db, parsed.data.enabled);
    res.json({ ok: true, enabled: parsed.data.enabled, scheduler: getSchedulerStatus(db) });
  });

  // GET /api/instruments & /api/instruments/search
  router.get('/instruments', (req: Request, res: Response) => {
    const db = getDb();
    const page = Math.max(1, Number(req.query.page ?? 1));
    const pageSize = Math.min(200, Math.max(1, Number(req.query.pageSize ?? 50)));
    const exchange = req.query.exchange?.toString().toUpperCase();
    const universeId = req.query.universeId?.toString();
    const offset = (page - 1) * pageSize;

    const where: string[] = [`listing_status = 'ACTIVE'`];
    const params: Array<string | number> = [];

    if (exchange === 'NSE' || exchange === 'BSE') {
      where.push(`exchange = ?`);
      params.push(exchange);
    }
    if (universeId && universeId !== 'ALL_NSE_EQ') {
      where.push(`id IN (SELECT instrument_id FROM universe_memberships WHERE universe_id = ?)`);
      params.push(universeId);
    }

    const whereSql = where.join(' AND ');
    const total = (
      db.prepare(`SELECT COUNT(*) as c FROM instruments WHERE ${whereSql}`).get(...params) as { c: number }
    ).c;
    const rows = db
      .prepare(`SELECT * FROM instruments WHERE ${whereSql} ORDER BY symbol ASC LIMIT ? OFFSET ?`)
      .all(...params, pageSize, offset);

    res.json({ total, page, pageSize, items: rows });
  });

  router.get('/instruments/search', (req: Request, res: Response) => {
    const db = getDb();
    const q = (req.query.q?.toString() ?? '').trim().toUpperCase();
    const limit = Math.min(50, Math.max(1, Number(req.query.limit ?? 20)));
    if (!q) {
      const rows = db
        .prepare(
          `SELECT id, symbol, company_name, exchange, series,
                  data_coverage_30m, data_coverage_1h, data_coverage_days,
                  COALESCE(latest_30m_close, latest_1h_close, latest_close) as latest_close,
                  latest_30m_candle, latest_1h_candle, latest_session_date
           FROM instruments WHERE is_non_equity = 0
           ORDER BY data_coverage_30m DESC, data_coverage_1h DESC, symbol ASC LIMIT ?`
        )
        .all(limit);
      res.json({ items: rows });
      return;
    }

    const pattern = `%${q}%`;
    const rows = db
      .prepare(
        `SELECT id, symbol, company_name, exchange, series,
                data_coverage_30m, data_coverage_1h, data_coverage_days,
                COALESCE(latest_30m_close, latest_1h_close, latest_close) as latest_close,
                latest_30m_candle, latest_1h_candle, latest_session_date
         FROM instruments
         WHERE (UPPER(symbol) LIKE ? OR UPPER(company_name) LIKE ? OR UPPER(COALESCE(isin, '')) LIKE ?)
         ORDER BY CASE WHEN UPPER(symbol) = ? THEN 0 WHEN UPPER(symbol) LIKE ? THEN 1 ELSE 2 END,
                  data_coverage_30m DESC, data_coverage_1h DESC, symbol ASC
         LIMIT ?`
      )
      .all(pattern, pattern, pattern, q, `${q}%`, limit);

    res.json({ items: rows });
  });

  // GET /api/universes + Official NSE Sync + Watchlist CRUD
  router.get('/universes', (_req: Request, res: Response) => {
    const db = getDb();
    syncStaticIndexMemberships(db);
    const latest30mRow = db
      .prepare(`SELECT MAX(candle_start) as c FROM market_candles WHERE timeframe = ?`)
      .get(activeTf) as { c: string | null };
    const latest30m = latest30mRow.c;

    const latestScanRow = db
      .prepare(
        `SELECT id FROM scan_jobs WHERE job_type = 'SCAN' AND timeframe = ? ORDER BY started_at DESC LIMIT 1`
      )
      .get(activeTf) as { id: string } | undefined;

    const universes = db
      .prepare(
        `SELECT u.*,
          CASE WHEN u.id = 'ALL_NSE_EQ' THEN (SELECT COUNT(*) FROM instruments WHERE exchange = 'NSE' AND is_non_equity = 0)
               WHEN u.id = 'CUSTOM_WATCHLIST' THEN 0
               ELSE (SELECT COUNT(*) FROM universe_memberships m WHERE m.universe_id = u.id)
          END as member_count,
          CASE WHEN u.id = 'ALL_NSE_EQ' THEN (SELECT COUNT(*) FROM instruments WHERE exchange = 'NSE' AND is_non_equity = 0 AND data_coverage_30m >= ?)
               WHEN u.id = 'CUSTOM_WATCHLIST' THEN 0
               ELSE (SELECT COUNT(*) FROM universe_memberships m JOIN instruments i ON i.id = m.instrument_id WHERE m.universe_id = u.id AND i.data_coverage_30m >= ?)
          END as with_30m_history,
          CASE WHEN u.id = 'ALL_NSE_EQ' THEN (SELECT COUNT(*) FROM instruments WHERE exchange = 'NSE' AND is_non_equity = 0 AND latest_30m_candle = ?)
               WHEN u.id = 'CUSTOM_WATCHLIST' THEN 0
               ELSE (SELECT COUNT(*) FROM universe_memberships m JOIN instruments i ON i.id = m.instrument_id WHERE m.universe_id = u.id AND i.latest_30m_candle = ?)
          END as synced_latest_30m
         FROM stock_universes u ORDER BY u.is_official_index DESC, u.name ASC`
      )
      .all(
        MARKET_CONFIG.minimumWarmupBars,
        MARKET_CONFIG.minimumWarmupBars,
        latest30m ?? '__NONE__',
        latest30m ?? '__NONE__'
      ) as Array<Record<string, unknown>>;

    const evalCountByUni = new Map<string, number>();
    if (latestScanRow) {
      const evalRows = db
        .prepare(
          `SELECT m.universe_id, COUNT(DISTINCT r.instrument_id) as c
           FROM hourly_rankings r
           JOIN universe_memberships m ON m.instrument_id = r.instrument_id
           WHERE r.scan_job_id = ?
           GROUP BY m.universe_id`
        )
        .all(latestScanRow.id) as Array<{ universe_id: string; c: number }>;
      for (const r of evalRows) evalCountByUni.set(r.universe_id, r.c);
    }

    const wl = db.prepare(`SELECT symbols_json FROM watchlists WHERE id = 'default'`).get() as
      | { symbols_json: string }
      | undefined;
    const wlSymbols = wl ? (JSON.parse(wl.symbols_json) as string[]) : [];

    const mapped = universes.map((u) => {
      const id = String(u.id);
      if (id === 'CUSTOM_WATCHLIST') {
        const wlIds = wlSymbols.map((s) => `NSE:${s}`);
        const placeholders = wlIds.map(() => '?').join(',');
        const wlCov =
          wlIds.length > 0
            ? (
                db
                  .prepare(
                    `SELECT
                      SUM(CASE WHEN data_coverage_30m >= ? THEN 1 ELSE 0 END) as cov,
                      SUM(CASE WHEN latest_30m_candle = ? THEN 1 ELSE 0 END) as synced
                     FROM instruments WHERE id IN (${placeholders})`
                  )
                  .get(MARKET_CONFIG.minimumWarmupBars, latest30m ?? '__NONE__', ...wlIds) as {
                  cov: number | null;
                  synced: number | null;
                }
              )
            : { cov: 0, synced: 0 };
        return {
          ...u,
          member_count: wlSymbols.length,
          with_30m_history: wlCov.cov ?? 0,
          synced_latest_30m: wlCov.synced ?? 0,
          with_1h_history: wlCov.cov ?? 0,
          synced_latest_1h: wlCov.synced ?? 0,
          evaluated_latest_scan: 0,
        };
      }
      return {
        ...u,
        with_1h_history: Number(u.with_30m_history ?? 0),
        synced_latest_1h: Number(u.synced_latest_30m ?? 0),
        evaluated_latest_scan: evalCountByUni.get(id) ?? 0,
      };
    });
    res.json({ universes: mapped, watchlist: wlSymbols });
  });

  router.post(
    '/universes/sync-official',
    asyncHandler(async (_req: Request, res: Response) => {
      const db = getDb();
      try {
        const summary = await syncOfficialNiftyUniverses(db);
        res.json({ ok: true, ...summary });
      } catch (err) {
        res.status(502).json({
          error: 'universe_sync_failed',
          message: err instanceof Error ? err.message : 'Failed to sync official Nifty index constituents.',
        });
      }
    })
  );

  router.put('/universes/watchlist', (req: Request, res: Response) => {
    const schema = z.object({ symbols: z.array(z.string().min(1)).max(500) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'validation_error', message: 'Invalid watchlist symbols.' });
      return;
    }
    const db = getDb();
    const cleaned = Array.from(new Set(parsed.data.symbols.map((s) => s.trim().toUpperCase()).filter(Boolean)));
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO watchlists (id, name, symbols_json, updated_at) VALUES ('default', 'Personal Watchlist', ?, ?)
       ON CONFLICT(id) DO UPDATE SET symbols_json = excluded.symbols_json, updated_at = excluded.updated_at`
    ).run(JSON.stringify(cleaned), now);

    const upsertInst = db.prepare(
      `INSERT OR IGNORE INTO instruments (id, symbol, company_name, exchange, series, is_non_equity, listing_status, updated_at)
       VALUES (?, ?, ?, 'NSE', 'EQ', 0, 'ACTIVE', ?)`
    );
    for (const sym of cleaned) {
      upsertInst.run(`NSE:${sym}`, sym, sym, now);
    }
    res.json({ symbols: cleaned });
  });

  // GET /api/providers/status & POST /api/providers/toggle
  // By default returns cached health + persistent DB telemetry (0 external requests).
  // Pass ?probe=1 to execute an explicit live connectivity probe.
  router.get(
    '/providers/status',
    asyncHandler(async (req: Request, res: Response) => {
      const db = getDb();
      const liveProbe = req.query.probe === '1' || req.query.probe === 'true';
      const health = await providerManager.checkAllHealth(db, { liveProbe });
      const envKeys = {
        DATACEDAR_API_KEY: maskSecret(process.env.DATACEDAR_API_KEY),
        INDIANAPI_API_KEY: maskSecret(process.env.INDIANAPI_API_KEY),
        TEJHQ_API_KEY: maskSecret(process.env.TEJHQ_API_KEY),
        EODHD_API_KEY: maskSecret(process.env.EODHD_API_KEY),
        ALPHA_VANTAGE_API_KEY: maskSecret(process.env.ALPHA_VANTAGE_API_KEY),
        BHARATSTOCK_API_KEY: maskSecret(process.env.BHARATSTOCK_API_KEY),
        ENABLE_YAHOO_FINANCE: process.env.ENABLE_YAHOO_FINANCE !== 'false',
      };
      const dbSources = db.prepare(`SELECT * FROM data_sources ORDER BY priority ASC`).all();
      const telemetry = db.prepare(`SELECT * FROM provider_telemetry`).all();
      res.json({
        liveProbe,
        timeframe: activeTf,
        providers: health,
        credentials: envKeys,
        sources: dbSources,
        telemetry,
        hourlyRequestSummary: providerManager.getHourlyRequestSummary(),
      });
    })
  );

  router.post('/providers/toggle', (req: Request, res: Response) => {
    const schema = z.object({
      providerId: z.enum(['YAHOO']),
      enabled: z.boolean(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'validation_error', message: 'Invalid provider toggle payload.' });
      return;
    }
    if (parsed.data.providerId === 'YAHOO') {
      providerManager.yahoo.setEnabled(parsed.data.enabled);
    }
    res.json({ providerId: parsed.data.providerId, enabled: parsed.data.enabled });
  });

  // ---- Separated Process A: Sync 30M Market Data ----
  router.post(
    '/sync/run',
    heavyActionLimiter,
    asyncHandler(async (req: Request, res: Response) => {
      const schema = z.object({
        universeId: z.string().default(MARKET_CONFIG.defaultUniverse),
        syncMode: z.enum(['FULL_MARKET', 'OPTIMIZED']).optional(),
        fullRebuild: z.boolean().optional(),
        symbols: z.array(z.string()).max(200).optional(),
      });
      const parsed = schema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: 'validation_error', message: 'Invalid sync request.' });
        return;
      }
      const db = getDb();
      const defMode = (getAppSetting(db, 'sync_mode', 'OPTIMIZED') === 'FULL_MARKET'
        ? 'FULL_MARKET'
        : 'OPTIMIZED') as 'FULL_MARKET' | 'OPTIMIZED';

      const out = await startMarketSyncJob(db, {
        universeId: parsed.data.universeId,
        syncMode: parsed.data.syncMode ?? defMode,
        fullRebuild: parsed.data.fullRebuild,
        symbols: parsed.data.symbols,
      });
      res.json(out);
    })
  );

  router.get('/sync/:id/status', (req: Request, res: Response) => {
    const db = getDb();
    const id = String(req.params.id);
    const job = getSyncJob(db, id);
    if (!job) {
      res.status(404).json({ error: 'not_found', message: 'Sync job not found.' });
      return;
    }
    const errors = db
      .prepare(`SELECT * FROM scan_job_errors WHERE scan_job_id = ? ORDER BY id DESC LIMIT 50`)
      .all(id);
    res.json({ job, errors });
  });

  router.post('/sync/:id/cancel', (req: Request, res: Response) => {
    const db = getDb();
    res.json({ cancelled: cancelSyncJob(db, String(req.params.id)) });
  });

  // Quick synchronous targeted 30m sync (benchmark + specified symbols)
  router.post(
    '/data/sync',
    heavyActionLimiter,
    asyncHandler(async (req: Request, res: Response) => {
      const schema = z.object({
        syncBenchmark: z.boolean().optional(),
        syncSnapshot: z.boolean().optional(),
        symbols: z.array(z.string()).max(30).optional(),
        fullRebuild: z.boolean().optional(),
      });
      const parsed = schema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: 'validation_error', message: 'Invalid sync request.' });
        return;
      }

      const db = getDb();
      syncStaticIndexMemberships(db);
      const includeShort = getAppSetting(db, 'include_shortened_closing_candle', 'true') !== 'false';
      const latestSlot = getLatestCompleted30mCandle(new Date(), includeShort);
      const result: Record<string, unknown> = {
        timeframe: activeTf,
        targetCandleStart: latestSlot.candleStart,
      };

      if (parsed.data.syncSnapshot === true) {
        try {
          result.snapshot = await providerManager.syncMarketSnapshot(db, 'NSE');
        } catch (err) {
          result.snapshotError = err instanceof Error ? err.message : 'Snapshot sync failed';
        }
      }

      if (parsed.data.syncBenchmark !== false) {
        try {
          result.benchmark = await providerManager.syncBenchmark30m(db, 'NIFTY50', {
            fullRebuild: Boolean(parsed.data.fullRebuild),
            targetCandleStart: latestSlot.candleStart,
            includeShortenedClosingCandle: includeShort,
          });
        } catch (err) {
          result.benchmarkError = err instanceof Error ? err.message : 'Benchmark 30M sync failed';
        }
      }

      if (parsed.data.symbols && parsed.data.symbols.length > 0) {
        const adj = getAppSetting(db, 'adjustment_mode', 'TRADINGVIEW_ADJUSTED') as AdjustmentMode;
        const synced: Array<{
          symbol: string;
          candlesAdded: number;
          sourceUsed: string | null;
          fromCache: boolean;
        }> = [];
        for (const rawSym of parsed.data.symbols) {
          const sym = rawSym.trim().toUpperCase();
          const id = `NSE:${sym}`;
          db.prepare(
            `INSERT OR IGNORE INTO instruments (id, symbol, company_name, exchange, series, is_non_equity, listing_status, updated_at)
             VALUES (?, ?, ?, 'NSE', 'EQ', 0, 'ACTIVE', ?)`
          ).run(id, sym, sym, new Date().toISOString());
          const out = await providerManager.syncInstrument30m(db, {
            instrumentId: id,
            symbol: sym,
            exchange: 'NSE',
            adjustmentMode: adj,
            targetCandleStart: latestSlot.candleStart,
            fullRebuild: Boolean(parsed.data.fullRebuild),
            includeShortenedClosingCandle: includeShort,
          });
          synced.push({ symbol: sym, ...out });
        }
        result.symbols = synced;
      }

      res.json(result);
    })
  );

  // Historical Initialization (Yahoo 30M 58d Warmup, HuggingFace Minute->30M Rollup, Legacy 1H/1D)
  router.post('/data/init-historical', heavyActionLimiter, (req: Request, res: Response) => {
    const schema = z.object({
      mode: z
        .enum(['YAHOO_30M_WARMUP', 'HF_MINUTE_30M', 'YAHOO_1H_WARMUP', 'HF_MINUTE_1H', 'HF_PARQUET_1D'])
        .default('YAHOO_30M_WARMUP'),
      universeId: z.string().optional(),
      years: z.array(z.number().int().min(2005).max(2027)).optional(),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'validation_error', message: 'Invalid historical initialization payload.' });
      return;
    }
    const db = getDb();
    const job = startHistoricalInitJob(db, parsed.data);
    res.json({ job });
  });

  router.get('/data/init-historical', (_req: Request, res: Response) => {
    const db = getDb();
    const jobs = db.prepare(`SELECT * FROM historical_import_jobs ORDER BY started_at DESC LIMIT 20`).all();
    res.json({ jobs });
  });

  router.get('/data/init-historical/:id', (req: Request, res: Response) => {
    const db = getDb();
    const job = db.prepare(`SELECT * FROM historical_import_jobs WHERE id = ?`).get(String(req.params.id));
    if (!job) {
      res.status(404).json({ error: 'not_found', message: 'Historical import job not found.' });
      return;
    }
    res.json({ job });
  });

  // POST /api/data/import (30M CSV, Sub-30M Rollup, 30M Parquet, 30M Benchmark CSV, plus isolated 1H & 1D reference formats)
  router.post(
    '/data/import',
    asyncHandler(async (req: Request, res: Response) => {
      const schema = z.object({
        datasetType: z.enum([
          '30M_CSV',
          'SUB30M_CSV',
          '30M_PARQUET_BASE64',
          'BENCHMARK_30M_CSV',
          '1H_CSV',
          'SUBHOURLY_CSV',
          '1H_PARQUET_BASE64',
          'BENCHMARK_1H_CSV',
          'BHAVCOPY_ZIP_BASE64',
          'OHLCV_CSV',
          'BHAVCOPY_CSV',
          'BENCHMARK_CSV',
          'CORPORATE_ACTIONS_CSV',
          'UNIVERSE_CSV',
          'TEJHQ_PARQUET_BASE64',
        ]),
        content: z.string().min(1),
        symbol: z.string().optional(),
        exchange: z.enum(['NSE', 'BSE']).optional(),
        intervalMinutes: z.union([z.literal(1), z.literal(5), z.literal(15)]).optional(),
        adjustmentMode: z.enum(['RAW', 'TRADINGVIEW_ADJUSTED']).optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'validation_error', message: 'Invalid import payload.' });
        return;
      }

      const db = getDb();
      const { datasetType, content } = parsed.data;
      const exchange = parsed.data.exchange ?? 'NSE';
      const adjustmentMode = parsed.data.adjustmentMode ?? 'TRADINGVIEW_ADJUSTED';
      const includeShort = getAppSetting(db, 'include_shortened_closing_candle', 'true') !== 'false';
      const now = new Date().toISOString();

      const upsertInst = db.prepare(`
        INSERT INTO instruments (id, symbol, company_name, exchange, isin, series, is_non_equity, listing_status, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?)
        ON CONFLICT(id) DO UPDATE SET
          company_name = COALESCE(NULLIF(excluded.company_name, excluded.symbol), instruments.company_name),
          isin = COALESCE(excluded.isin, instruments.isin),
          series = excluded.series
      `);

      // ---- 30M Primary Analytical Imports ----
      if (datasetType === 'BENCHMARK_30M_CSV') {
        const candles = parseBenchmark30mCsv(content, 'NIFTY50', includeShort);
        if (candles.length === 0) {
          res.status(400).json({
            error: 'invalid_csv',
            message: 'No valid completed 30M Nifty benchmark bars parsed. Verify timestamp & close columns.',
          });
          return;
        }
        providerManager.saveBenchmarkMarketCandles(db, candles);
        res.json({ importedRows: candles.length, timeframe: '30m', datasetType });
        return;
      }

      if (datasetType === '30M_CSV') {
        const parsed30m = parse30mOhlcvCsv(content, {
          defaultSymbol: parsed.data.symbol,
          exchange,
          adjustmentMode,
          includeShortenedClosingCandle: includeShort,
        });
        if (parsed30m.candles.length === 0) {
          res.status(400).json({
            error: 'invalid_csv',
            message: 'No valid NSE 30M candles parsed (expected completed 09:15–15:30 IST 30-minute slots).',
          });
          return;
        }
        for (const inst of parsed30m.instruments) {
          const nonEq = detectNonEquity(inst.symbol, inst.series, inst.companyName);
          upsertInst.run(
            `${exchange}:${inst.symbol}`,
            inst.symbol,
            inst.companyName,
            exchange,
            inst.isin,
            inst.series,
            nonEq ? 1 : 0,
            now
          );
        }
        providerManager.saveMarketCandles(db, parsed30m.candles);
        res.json({
          importedRows: parsed30m.candles.length,
          rejectedCount: parsed30m.rejectedCount,
          instrumentsTouched: parsed30m.instruments.length,
          timeframe: '30m',
        });
        return;
      }

      if (datasetType === 'SUB30M_CSV') {
        const intervalMin = parsed.data.intervalMinutes ?? 5;
        const rolled = parseSub30mCsvTo30m(content, {
          intervalMinutes: intervalMin,
          defaultSymbol: parsed.data.symbol,
          exchange,
          adjustmentMode,
          includeShortenedClosingCandle: includeShort,
        });
        if (rolled.candles.length === 0) {
          res.status(400).json({
            error: 'invalid_csv',
            message: `No complete ${intervalMin}m-to-30M NSE candles could be aggregated from this file.`,
          });
          return;
        }
        for (const inst of rolled.instruments) {
          upsertInst.run(
            `${exchange}:${inst.symbol}`,
            inst.symbol,
            inst.companyName,
            exchange,
            inst.isin,
            inst.series,
            0,
            now
          );
        }
        providerManager.saveMarketCandles(db, rolled.candles);
        res.json({
          importedRows: rolled.candles.length,
          rejectedOutsideSession: rolled.rejectedOutsideSession,
          rejectedIncomplete: rolled.rejectedIncomplete,
          timeframe: '30m',
        });
        return;
      }

      if (datasetType === '30M_PARQUET_BASE64') {
        try {
          const buf = Buffer.from(content, 'base64');
          const parsedPq = await parse30mParquetBuffer(buf, {
            defaultSymbol: parsed.data.symbol,
            exchange,
            adjustmentMode,
            includeShortenedClosingCandle: includeShort,
          });
          if (parsedPq.candles.length === 0) {
            res.status(400).json({
              error: 'invalid_parquet',
              message: 'No valid completed 30M Parquet candles decoded.',
            });
            return;
          }
          const syms = Array.from(new Set(parsedPq.candles.map((c) => c.symbol)));
          for (const s of syms) {
            upsertInst.run(`${exchange}:${s}`, s, s, exchange, null, 'EQ', 0, now);
          }
          providerManager.saveMarketCandles(db, parsedPq.candles);
          res.json({
            importedRows: parsedPq.candles.length,
            rejectedCount: parsedPq.rejectedCount,
            timeframe: '30m',
          });
        } catch (err) {
          res.status(400).json({
            error: 'invalid_parquet',
            message: err instanceof Error ? err.message : 'Failed to parse 30M Parquet file.',
          });
        }
        return;
      }

      // ---- Isolated 1H Reference Imports ----
      if (datasetType === 'BENCHMARK_1H_CSV') {
        const candles = parseBenchmark1hCsv(content, 'NIFTY50', includeShort);
        if (candles.length === 0) {
          res.status(400).json({
            error: 'invalid_csv',
            message: 'No valid completed 1H Nifty benchmark bars parsed.',
          });
          return;
        }
        providerManager.saveBenchmarkMarketCandles(db, candles);
        res.json({
          importedRows: candles.length,
          timeframe: '1h',
          datasetType,
          note: 'Stored strictly in isolated 1H reference series (separate from active 30M scanner).',
        });
        return;
      }

      if (datasetType === '1H_CSV') {
        const parsed1h = parseHourlyOhlcvCsv(content, {
          defaultSymbol: parsed.data.symbol,
          exchange,
          adjustmentMode,
          includeShortenedClosingCandle: includeShort,
        });
        if (parsed1h.candles.length === 0) {
          res.status(400).json({
            error: 'invalid_csv',
            message: 'No valid NSE 1H candles parsed.',
          });
          return;
        }
        for (const inst of parsed1h.instruments) {
          const nonEq = detectNonEquity(inst.symbol, inst.series, inst.companyName);
          upsertInst.run(
            `${exchange}:${inst.symbol}`,
            inst.symbol,
            inst.companyName,
            exchange,
            inst.isin,
            inst.series,
            nonEq ? 1 : 0,
            now
          );
        }
        providerManager.saveMarketCandles(db, parsed1h.candles);
        res.json({
          importedRows: parsed1h.candles.length,
          rejectedCount: parsed1h.rejectedCount,
          instrumentsTouched: parsed1h.instruments.length,
          timeframe: '1h',
          note: 'Stored strictly in isolated 1H reference series (separate from active 30M scanner).',
        });
        return;
      }

      if (datasetType === 'SUBHOURLY_CSV') {
        const intervalMin = parsed.data.intervalMinutes ?? 5;
        const rolled = parseSubHourlyCsvTo1h(content, {
          intervalMinutes: intervalMin,
          defaultSymbol: parsed.data.symbol,
          exchange,
          adjustmentMode,
          includeShortenedClosingCandle: includeShort,
        });
        if (rolled.candles.length === 0) {
          res.status(400).json({
            error: 'invalid_csv',
            message: `No complete ${intervalMin}m-to-1H NSE candles could be aggregated.`,
          });
          return;
        }
        for (const inst of rolled.instruments) {
          upsertInst.run(
            `${exchange}:${inst.symbol}`,
            inst.symbol,
            inst.companyName,
            exchange,
            inst.isin,
            inst.series,
            0,
            now
          );
        }
        providerManager.saveMarketCandles(db, rolled.candles);
        res.json({
          importedRows: rolled.candles.length,
          rejectedOutsideSession: rolled.rejectedOutsideSession,
          rejectedIncomplete: rolled.rejectedIncomplete,
          timeframe: '1h',
        });
        return;
      }

      if (datasetType === '1H_PARQUET_BASE64') {
        try {
          const buf = Buffer.from(content, 'base64');
          const parsedPq = await parseHourlyParquetBuffer(buf, {
            defaultSymbol: parsed.data.symbol,
            exchange,
            adjustmentMode,
            includeShortenedClosingCandle: includeShort,
          });
          if (parsedPq.candles.length === 0) {
            res.status(400).json({ error: 'invalid_parquet', message: 'No valid completed 1H Parquet candles decoded.' });
            return;
          }
          const syms = Array.from(new Set(parsedPq.candles.map((c) => c.symbol)));
          for (const s of syms) {
            upsertInst.run(`${exchange}:${s}`, s, s, exchange, null, 'EQ', 0, now);
          }
          providerManager.saveMarketCandles(db, parsedPq.candles);
          res.json({
            importedRows: parsedPq.candles.length,
            rejectedCount: parsedPq.rejectedCount,
            timeframe: '1h',
          });
        } catch (err) {
          res.status(400).json({
            error: 'invalid_parquet',
            message: err instanceof Error ? err.message : 'Failed to parse 1H Parquet file.',
          });
        }
        return;
      }

      // ---- 1D Reference / Corporate Actions / Universe ----
      if (datasetType === 'BENCHMARK_CSV') {
        const candles = parseBenchmarkCsv(content, 'NIFTY50');
        if (candles.length === 0) {
          res.status(400).json({ error: 'invalid_csv', message: 'No valid 1D benchmark rows parsed.' });
          return;
        }
        providerManager.saveBenchmarkCandles(db, candles);
        res.json({ importedRows: candles.length, timeframe: '1d', datasetType });
        return;
      }

      if (datasetType === 'CORPORATE_ACTIONS_CSV') {
        const actions = parseCorporateActionsCsv(content);
        if (actions.length === 0) {
          res.status(400).json({ error: 'invalid_csv', message: 'No valid corporate action rows parsed.' });
          return;
        }
        providerManager.saveCorporateActions(db, actions);
        res.json({ importedRows: actions.length, datasetType });
        return;
      }

      if (datasetType === 'UNIVERSE_CSV') {
        const symbols = content
          .split(/[\r\n,;]+/)
          .map((s) => s.trim().toUpperCase())
          .filter((s) => s.length > 0 && s !== 'SYMBOL');
        const unique = Array.from(new Set(symbols));
        const insertMem = db.prepare(
          `INSERT OR IGNORE INTO universe_memberships (universe_id, instrument_id, added_at) VALUES ('USER_IMPORTED', ?, ?)`
        );
        db.prepare(`DELETE FROM universe_memberships WHERE universe_id = 'USER_IMPORTED'`).run();
        for (const sym of unique) {
          const id = `${exchange}:${sym}`;
          upsertInst.run(id, sym, sym, exchange, null, 'EQ', 0, now);
          insertMem.run(id, now);
        }
        res.json({ importedSymbols: unique.length, universeId: 'USER_IMPORTED' });
        return;
      }

      if (datasetType === 'TEJHQ_PARQUET_BASE64') {
        try {
          const { parquetReadObjects } = await import('hyparquet');
          const buf = Buffer.from(content, 'base64');
          const arrayBuf = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
          const rows = (await parquetReadObjects({ file: arrayBuf })) as Array<Record<string, unknown>>;
          const candles: DailyCandle[] = [];
          for (const r of rows) {
            const sym = String(r.symbol ?? parsed.data.symbol ?? '').toUpperCase();
            const dt = String(r.date ?? r.session_date ?? '').slice(0, 10);
            const o = Number(r.open);
            const h = Number(r.high);
            const l = Number(r.low);
            const c = Number(r.close);
            const v = Number(r.volume ?? 0);
            if (!sym || !/^\d{4}-\d{2}-\d{2}$/.test(dt) || !(o > 0 && h > 0 && l > 0 && c > 0)) continue;
            upsertInst.run(`${exchange}:${sym}`, sym, sym, exchange, null, 'EQ', 0, now);
            candles.push({
              instrumentId: `${exchange}:${sym}`,
              symbol: sym,
              exchange,
              timeframe: '1d',
              sessionDate: dt,
              open: o,
              high: h,
              low: l,
              close: c,
              volume: Number.isFinite(v) && v >= 0 ? v : 0,
              source: 'TEJHQ_PARQUET',
              adjustmentMode,
              isFinal: true,
              fetchedAt: now,
            });
          }
          const validated = validateCandles(candles);
          providerManager.saveCandles(db, validated.validCandles);
          res.json({ importedRows: validated.validCandles.length, issues: validated.issues.length, timeframe: '1d' });
        } catch (err) {
          res.status(400).json({
            error: 'invalid_parquet',
            message: err instanceof Error ? err.message : 'Failed to decode daily Parquet file.',
          });
        }
        return;
      }

      // BHAVCOPY_ZIP_BASE64, OHLCV_CSV, or BHAVCOPY_CSV -> Daily 1D reference table only
      let csvText = content;
      if (datasetType === 'BHAVCOPY_ZIP_BASE64') {
        try {
          const files = extractCsvFilesFromZipBuffer(Buffer.from(content, 'base64'));
          if (files.length === 0) {
            res.status(400).json({ error: 'invalid_zip', message: 'No CSV file found inside Bhavcopy ZIP archive.' });
            return;
          }
          csvText = files[0].content;
        } catch (err) {
          res.status(400).json({
            error: 'invalid_zip',
            message: err instanceof Error ? err.message : 'Invalid ZIP archive.',
          });
          return;
        }
      }

      const parsedCsv = parseBhavcopyOrOhlcvCsv(csvText, {
        defaultSymbol: parsed.data.symbol,
        exchange,
        adjustmentMode,
      });
      if (parsedCsv.candles.length === 0) {
        res.status(400).json({
          error: 'invalid_csv',
          message: 'No valid 1D OHLCV/Bhavcopy rows found.',
        });
        return;
      }

      for (const inst of parsedCsv.instruments) {
        const nonEq = detectNonEquity(inst.symbol, inst.series, inst.companyName);
        upsertInst.run(
          `${exchange}:${inst.symbol}`,
          inst.symbol,
          inst.companyName,
          exchange,
          inst.isin,
          inst.series,
          nonEq ? 1 : 0,
          now
        );
      }

      const bySym = new Map<string, DailyCandle[]>();
      for (const c of parsedCsv.candles) {
        if (!bySym.has(c.symbol)) bySym.set(c.symbol, []);
        bySym.get(c.symbol)!.push(c);
      }

      let savedTotal = 0;
      let issuesTotal = 0;
      for (const symCandles of bySym.values()) {
        const val = validateCandles(symCandles);
        providerManager.saveCandles(db, val.validCandles);
        savedTotal += val.validCandles.length;
        issuesTotal += val.issues.length;
      }

      res.json({
        importedRows: savedTotal,
        instrumentsTouched: parsedCsv.instruments.length,
        validationIssues: issuesTotal,
        timeframe: '1d',
        note: 'Stored strictly in daily 1D reference cache (isolated from 30M scanner).',
      });
    })
  );

  // GET /api/data/quality
  router.get('/data/quality', (_req: Request, res: Response) => {
    const db = getDb();
    const logs = db.prepare(`SELECT * FROM data_validation_logs ORDER BY id DESC LIMIT 100`).all();
    const quarantinedCount = (
      db.prepare(`SELECT COUNT(DISTINCT instrument_id) as c FROM data_validation_logs WHERE quarantined = 1`).get() as {
        c: number;
      }
    ).c;

    const coverageStats30m = db
      .prepare(
        `SELECT
          COUNT(*) as total,
          SUM(CASE WHEN data_coverage_30m >= 750 THEN 1 ELSE 0 END) as preferred750,
          SUM(CASE WHEN data_coverage_30m >= 205 THEN 1 ELSE 0 END) as minimum205,
          SUM(CASE WHEN data_coverage_30m > 0 AND data_coverage_30m < 205 THEN 1 ELSE 0 END) as partial,
          SUM(CASE WHEN data_coverage_30m = 0 THEN 1 ELSE 0 END) as noData,
          MAX(latest_30m_candle) as latest30mCandle
         FROM instruments WHERE is_non_equity = 0`
      )
      .get();

    const coverageStats1h = db
      .prepare(
        `SELECT
          COUNT(*) as total,
          SUM(CASE WHEN data_coverage_1h >= 750 THEN 1 ELSE 0 END) as preferred750,
          SUM(CASE WHEN data_coverage_1h >= 205 THEN 1 ELSE 0 END) as minimum205,
          SUM(CASE WHEN data_coverage_1h > 0 AND data_coverage_1h < 205 THEN 1 ELSE 0 END) as partial,
          SUM(CASE WHEN data_coverage_1h = 0 THEN 1 ELSE 0 END) as noData,
          MAX(latest_1h_candle) as latest1hCandle
         FROM instruments WHERE is_non_equity = 0`
      )
      .get();

    const coverageStats1d = db
      .prepare(
        `SELECT
          COUNT(*) as total,
          SUM(CASE WHEN data_coverage_days >= 250 THEN 1 ELSE 0 END) as minimum250,
          MAX(latest_session_date) as latestSessionDate
         FROM instruments WHERE is_non_equity = 0`
      )
      .get();

    const corpActions = db.prepare(`SELECT * FROM corporate_actions ORDER BY ex_date DESC LIMIT 50`).all();
    const historicalJobs = db
      .prepare(`SELECT * FROM historical_import_jobs ORDER BY started_at DESC LIMIT 15`)
      .all();
    const syncJobs = db
      .prepare(`SELECT id FROM scan_jobs ORDER BY started_at DESC LIMIT 20`)
      .all() as Array<{ id: string }>;

    res.json({
      timeframe: activeTf,
      coverageStats30m,
      coverageStats1h,
      coverageStats1d,
      quarantinedCount,
      recentLogs: logs,
      recentCorporateActions: corpActions,
      historicalJobs,
      recentJobs: syncJobs.map((j) => getScanJob(db, j.id)),
    });
  });

  // (Obsolete /api/data/parity Lab endpoint removed in V7; parity checks remain internal tests/scripts.)

  // ---- Separated Process B: Scan Jobs (ZERO external API requests) ----
  router.post(
    '/scans/run',
    heavyActionLimiter,
    asyncHandler(async (req: Request, res: Response) => {
      const schema = z.object({
        universeId: z.string().default(MARKET_CONFIG.defaultUniverse),
      });
      const parsed = schema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: 'validation_error', message: 'Invalid scan request.' });
        return;
      }
      const db = getDb();
      const job = await startMarketScanJob(db, {
        universeId: parsed.data.universeId,
        background: true,
      });
      res.json({ job });
    })
  );

  router.get('/scans/:id/status', (req: Request, res: Response) => {
    const db = getDb();
    const id = String(req.params.id);
    const job = getScanJob(db, id);
    if (!job) {
      res.status(404).json({ error: 'not_found', message: 'Scan job not found.' });
      return;
    }
    const errors = db
      .prepare(`SELECT * FROM scan_job_errors WHERE scan_job_id = ? ORDER BY id DESC LIMIT 50`)
      .all(id);
    res.json({ job, errors });
  });

  router.post('/scans/:id/pause', (req: Request, res: Response) => {
    const db = getDb();
    res.json({ paused: pauseScanJob(db, String(req.params.id)) });
  });

  router.post('/scans/:id/resume', (req: Request, res: Response) => {
    const db = getDb();
    res.json({ resumed: resumeScanJob(db, String(req.params.id)) });
  });

  router.post('/scans/:id/cancel', (req: Request, res: Response) => {
    const db = getDb();
    res.json({ cancelled: cancelScanJob(db, String(req.params.id)) });
  });

  router.post(
    '/scans/:id/retry',
    heavyActionLimiter,
    asyncHandler(async (req: Request, res: Response) => {
      const db = getDb();
      const prev = getScanJob(db, String(req.params.id));
      if (!prev) {
        res.status(404).json({ error: 'not_found', message: 'Original scan job not found.' });
        return;
      }
      const job = await startMarketScanJob(db, {
        universeId: prev.universeId,
        onlyFailedFromJobId: prev.id,
        background: true,
      });
      res.json({ job });
    })
  );

  // (Legacy V5 /api/rankings/latest and /api/rankings/history removed in V7; use /api/v7/dashboard & /api/v7/scanner.)

  // ---- Stock Details (Strictly DB-only on view; explicit /refresh endpoint for manual 30m fetch) ----
  router.get('/stocks/:symbol/candles', (req: Request, res: Response) => {
    const db = getDb();
    const symbol = String(req.params.symbol).toUpperCase();
    const tfParam = req.query.timeframe?.toString();
    const tf: '30m' | '1h' | '1d' =
      tfParam === '1d' ? '1d' : tfParam === '1h' ? '1h' : '30m';
    const adj =
      req.query.adjustmentMode?.toString() ??
      getAppSetting(db, 'adjustment_mode', 'TRADINGVIEW_ADJUSTED');

    if (tf === '1d') {
      const rows = db
        .prepare(`SELECT * FROM daily_candles WHERE symbol = ? AND adjustment_mode = ? ORDER BY session_date ASC`)
        .all(symbol, adj);
      res.json({ symbol, timeframe: '1d', count: rows.length, candles: rows });
      return;
    }

    let rows = db
      .prepare(
        `SELECT * FROM market_candles WHERE symbol = ? AND timeframe = ? AND adjustment_mode = ? ORDER BY candle_start ASC`
      )
      .all(symbol, tf, adj) as Array<Record<string, unknown>>;
    if (rows.length === 0 && adj !== 'RAW') {
      rows = db
        .prepare(
          `SELECT * FROM market_candles WHERE symbol = ? AND timeframe = ? AND adjustment_mode = 'RAW' ORDER BY candle_start ASC`
        )
        .all(symbol, tf) as Array<Record<string, unknown>>;
    }
    res.json({ symbol, timeframe: tf, count: rows.length, candles: rows });
  });

  router.post(
    '/stocks/:symbol/refresh',
    heavyActionLimiter,
    asyncHandler(async (req: Request, res: Response) => {
      const db = getDb();
      const symbol = String(req.params.symbol).toUpperCase();
      const instrumentId = `NSE:${symbol}`;
      const adj = getAppSetting(db, 'adjustment_mode', 'TRADINGVIEW_ADJUSTED') as AdjustmentMode;
      const includeShort = getAppSetting(db, 'include_shortened_closing_candle', 'true') !== 'false';
      const latestSlot = getLatestCompleted30mCandle(new Date(), includeShort);

      db.prepare(
        `INSERT OR IGNORE INTO instruments (id, symbol, company_name, exchange, series, is_non_equity, listing_status, updated_at)
         VALUES (?, ?, ?, 'NSE', 'EQ', 0, 'ACTIVE', ?)`
      ).run(instrumentId, symbol, symbol, new Date().toISOString());

      const [benchRes, stockRes] = await Promise.all([
        providerManager.syncBenchmark30m(db, 'NIFTY50', {
          targetCandleStart: latestSlot.candleStart,
          includeShortenedClosingCandle: includeShort,
        }),
        providerManager.syncInstrument30m(db, {
          instrumentId,
          symbol,
          exchange: 'NSE',
          adjustmentMode: adj,
          targetCandleStart: latestSlot.candleStart,
          fullRebuild: req.body?.fullRebuild === true,
          includeShortenedClosingCandle: includeShort,
        }),
      ]);

      res.json({ symbol, timeframe: activeTf, stock: stockRes, benchmark: benchRes });
    })
  );

  router.get('/stocks/:symbol/analysis', (req: Request, res: Response) => {
    const db = getDb();
    const symbol = String(req.params.symbol).toUpperCase();
    const instrumentId = `NSE:${symbol}`;

    const instRow = db
      .prepare(`SELECT * FROM instruments WHERE id = ? OR symbol = ? LIMIT 1`)
      .get(instrumentId, symbol) as Record<string, unknown> | undefined;

    if (!instRow) {
      res.status(404).json({ error: 'not_found', message: `Instrument ${symbol} not found.` });
      return;
    }

    const indConfig = getLatestIndicatorConfig(db);
    const rankConfig = getLatestRankingConfig(db);
    const adj = getAppSetting(db, 'adjustment_mode', 'TRADINGVIEW_ADJUSTED') as AdjustmentMode;
    const includeShort = getAppSetting(db, 'include_shortened_closing_candle', 'true') !== 'false';
    const durationClause = includeShort ? '' : 'AND duration_minutes >= 30';
    const nowIso = new Date().toISOString();

    let rows = db
      .prepare(
        `SELECT * FROM market_candles
         WHERE instrument_id = ? AND timeframe = ? AND adjustment_mode = ?
           AND candle_end <= ? ${durationClause}
         ORDER BY candle_start ASC`
      )
      .all(String(instRow.id), activeTf, adj, nowIso) as Array<Record<string, unknown>>;

    if (rows.length === 0 && adj !== 'RAW') {
      rows = db
        .prepare(
          `SELECT * FROM market_candles
           WHERE instrument_id = ? AND timeframe = ? AND adjustment_mode = 'RAW'
             AND candle_end <= ? ${durationClause}
           ORDER BY candle_start ASC`
        )
        .all(String(instRow.id), activeTf, nowIso) as Array<Record<string, unknown>>;
    }

    const candles: MarketCandle[] = rows.map((r) => ({
      instrumentId: String(r.instrument_id),
      symbol: String(r.symbol),
      exchange: String(r.exchange),
      timeframe: activeTf,
      candleStart: String(r.candle_start),
      candleEnd: String(r.candle_end),
      durationMinutes: Number(r.duration_minutes),
      isSessionPartial: Boolean(r.is_session_partial),
      sessionDate: String(r.session_date),
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      volume: Number(r.volume),
      source: String(r.source),
      sourceInterval: r.source_interval ? String(r.source_interval) : undefined,
      adjustmentMode: String(r.adjustment_mode),
      isFinal: Boolean(r.is_final),
      fetchedAt: String(r.fetched_at),
    }));

    const benchRows = db
      .prepare(
        `SELECT * FROM benchmark_market_candles
         WHERE symbol = ? AND timeframe = ? AND candle_end <= ? ${durationClause}
         ORDER BY candle_start ASC`
      )
      .all(indConfig.mansfield.benchmarkSymbol, activeTf, nowIso) as Array<Record<string, unknown>>;

    const benchmarkCandles: BenchmarkCandle[] = benchRows.map((b) => ({
      symbol: String(b.symbol),
      exchange: String(b.exchange),
      timeframe: activeTf,
      candleStart: String(b.candle_start),
      candleEnd: String(b.candle_end),
      durationMinutes: Number(b.duration_minutes),
      sessionDate: String(b.session_date),
      open: Number(b.open),
      high: Number(b.high),
      low: Number(b.low),
      close: Number(b.close),
      volume: Number(b.volume),
      source: String(b.source),
      isFinal: Boolean(b.is_final),
      fetchedAt: String(b.fetched_at),
    }));

    const instrument: Instrument = {
      id: String(instRow.id),
      symbol: String(instRow.symbol),
      companyName: String(instRow.company_name),
      exchange: (instRow.exchange as 'NSE' | 'BSE') ?? 'NSE',
      isin: instRow.isin ? String(instRow.isin) : null,
      series: String(instRow.series),
      sector: instRow.sector ? String(instRow.sector) : null,
      isNonEquity: Boolean(instRow.is_non_equity),
      listingStatus: (instRow.listing_status as Instrument['listingStatus']) ?? 'ACTIVE',
      dataCoverageDays: Number(instRow.data_coverage_days ?? 0),
      dataCoverage1h: Number(instRow.data_coverage_1h ?? 0),
      dataCoverage30m: Number(instRow.data_coverage_30m ?? candles.length),
      latestSessionDate: instRow.latest_session_date ? String(instRow.latest_session_date) : null,
      latest1hCandle: instRow.latest_1h_candle ? String(instRow.latest_1h_candle) : null,
      latest30mCandle: instRow.latest_30m_candle ? String(instRow.latest_30m_candle) : null,
      latestClose: instRow.latest_close !== null ? Number(instRow.latest_close) : null,
      prevClose: instRow.prev_close !== null ? Number(instRow.prev_close) : null,
      latest1hClose: instRow.latest_1h_close !== null ? Number(instRow.latest_1h_close) : null,
      prev1hClose: instRow.prev_1h_close !== null ? Number(instRow.prev_1h_close) : null,
      latest30mClose: instRow.latest_30m_close !== null ? Number(instRow.latest_30m_close) : null,
      prev30mClose: instRow.prev_30m_close !== null ? Number(instRow.prev_30m_close) : null,
      avgTradedValue20d:
        instRow.avg_traded_value_20d !== null ? Number(instRow.avg_traded_value_20d) : null,
      primarySource: instRow.primary_source ? String(instRow.primary_source) : null,
    };

    const latestBenchCandle =
      benchmarkCandles.length > 0 ? benchmarkCandles[benchmarkCandles.length - 1].candleStart! : null;
    let evalCandles = candles;
    if (latestBenchCandle && candles.length > 0 && candles[candles.length - 1].candleStart > latestBenchCandle) {
      const aligned = candles.filter((c) => c.candleStart <= latestBenchCandle);
      if (aligned.length >= 1) evalCandles = aligned;
    }

    const shared = buildSharedIndicatorSeries(evalCandles, indConfig);
    const ranking = evaluateAndScoreStock(instrument, evalCandles, benchmarkCandles, indConfig, rankConfig, false, {
      expectedTimeframe: activeTf,
    });

    const ds = evaluateDailySwingPro(evalCandles, indConfig.dailySwing, { shared, expectedTimeframe: activeTf });
    const mrs = evaluateMansfieldRS(evalCandles, benchmarkCandles, indConfig.mansfield, {
      expectedTimeframe: activeTf,
    });
    const sqz = evaluateSqueezeMomentum(evalCandles, indConfig.squeeze, { shared, expectedTimeframe: activeTf });
    const ce = evaluateChandelierExit(evalCandles, indConfig.chandelier, { shared, expectedTimeframe: activeTf });
    const vcp = evaluateVcpMinervini(evalCandles, indConfig.vcp, { shared, expectedTimeframe: activeTf });

    res.json({
      timeframe: activeTf,
      instrument,
      ranking,
      indicatorConfig: indConfig,
      rankingConfig: rankConfig,
      candles: evalCandles,
      chartSeries: {
        dailySwing: ds.series,
        markers: ds.historicalMarkers,
        mansfield: mrs.series,
        squeeze: sqz.series,
        chandelier: ce.series,
        vcp: vcp.series,
      },
    });
  });

  router.get('/stocks/:symbol/signals', (req: Request, res: Response) => {
    const db = getDb();
    const symbol = String(req.params.symbol).toUpperCase();
    const rows = db
      .prepare(
        `SELECT candle_start, session_date, indicator_id, direction, event, event_date, signal_age, strength
         FROM hourly_indicator_results WHERE instrument_id = ? AND timeframe = ? ORDER BY candle_start DESC LIMIT 200`
      )
      .all(`NSE:${symbol}`, activeTf);
    res.json({ symbol, timeframe: activeTf, signals: rows });
  });

  // ---- Settings ----
  router.get('/settings/indicators', (_req: Request, res: Response) => {
    const db = getDb();
    const current = getLatestIndicatorConfig(db);
    const history = db
      .prepare(
        `SELECT version, label, is_default_mode, created_at FROM indicator_configurations ORDER BY version DESC LIMIT 20`
      )
      .all();
    res.json({ current, history, defaults: DEFAULT_INDICATOR_CONFIG });
  });

  router.put('/settings/indicators', (req: Request, res: Response) => {
    const db = getDb();
    const body = req.body as Record<string, unknown>;
    if (body?.resetToDefaults === true) {
      db.prepare(
        `INSERT INTO indicator_configurations (label, is_default_mode, config_json, created_at) VALUES (?, 1, ?, ?)`
      ).run(
        DEFAULT_INDICATOR_CONFIG.label,
        JSON.stringify(DEFAULT_INDICATOR_CONFIG),
        new Date().toISOString()
      );
      res.json({ current: getLatestIndicatorConfig(db) });
      return;
    }

    const current = getLatestIndicatorConfig(db);
    const profile: StrategyProfile =
      body?.strategyProfile === 'EXPERIMENTAL_SWING_30M'
        ? 'EXPERIMENTAL_SWING_30M'
        : body?.strategyProfile === 'SOURCE_PARITY_30M'
          ? 'SOURCE_PARITY_30M'
          : current.strategyProfile ?? 'SOURCE_PARITY_30M';

    const merged = {
      label:
        typeof body?.label === 'string' && body.label.trim()
          ? body.label.trim()
          : profile === 'EXPERIMENTAL_SWING_30M'
            ? 'Experimental 30M Swing Profile'
            : 'Custom 30M Configuration',
      isDefaultMode: false,
      strategyProfile: profile,
      dailySwing: { ...current.dailySwing, ...(body?.dailySwing as object) },
      mansfield: { ...current.mansfield, ...(body?.mansfield as object) },
      squeeze: { ...current.squeeze, ...(body?.squeeze as object) },
      chandelier: { ...current.chandelier, ...(body?.chandelier as object) },
      vcp: { ...current.vcp, ...(body?.vcp as object) },
    };

    db.prepare(
      `INSERT INTO indicator_configurations (label, is_default_mode, config_json, created_at) VALUES (?, 0, ?, ?)`
    ).run(merged.label, JSON.stringify(merged), new Date().toISOString());

    res.json({ current: getLatestIndicatorConfig(db) });
  });

  router.get('/settings/ranking', (_req: Request, res: Response) => {
    const db = getDb();
    const current = getLatestRankingConfig(db);
    const appSettingsRows = db.prepare(`SELECT key, value FROM app_settings`).all() as Array<{
      key: string;
      value: string;
    }>;
    const appSettings: Record<string, string> = {};
    for (const r of appSettingsRows) appSettings[r.key] = r.value;
    res.json({
      current,
      defaults: DEFAULT_RANKING_CONFIG,
      defaultOpportunityWeights: DEFAULT_OPPORTUNITY_WEIGHTS,
      appSettings,
    });
  });

  router.put('/settings/ranking', (req: Request, res: Response) => {
    const db = getDb();
    const body = req.body as Record<string, unknown>;
    const now = new Date().toISOString();

    if (body?.resetToDefaults === true) {
      db.prepare(`INSERT INTO ranking_configurations (config_json, created_at) VALUES (?, ?)`).run(
        JSON.stringify(DEFAULT_RANKING_CONFIG),
        now
      );
      res.json({ current: getLatestRankingConfig(db) });
      return;
    }

    const current = getLatestRankingConfig(db);
    const nextConfig = {
      weights: { ...current.weights, ...(body?.weights as object) },
      opportunityWeights: {
        ...(current.opportunityWeights ?? DEFAULT_OPPORTUNITY_WEIGHTS),
        ...(body?.opportunityWeights as object),
      },
      minConfluenceScore: Number(body?.minConfluenceScore ?? current.minConfluenceScore),
      minAlignedBidirectional: Number(body?.minAlignedBidirectional ?? current.minAlignedBidirectional),
      minOpposingMargin: Number(body?.minOpposingMargin ?? current.minOpposingMargin),
      liquidityFilters: { ...current.liquidityFilters, ...(body?.liquidityFilters as object) },
      staleSignalThresholdDays: Number(body?.staleSignalThresholdDays ?? current.staleSignalThresholdDays),
    };

    db.prepare(`INSERT INTO ranking_configurations (config_json, created_at) VALUES (?, ?)`).run(
      JSON.stringify(nextConfig),
      now
    );

    if (body?.appSettings && typeof body.appSettings === 'object') {
      const stmt = db.prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      );
      for (const [k, v] of Object.entries(body.appSettings as Record<string, unknown>)) {
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
          stmt.run(k, String(v), now);
        }
      }
    }

    res.json({ current: getLatestRankingConfig(db) });
  });

  // ============================================================================
  // MarketLens V7 — Operational Multi-Timeframe Early-Entry & Swing API Routes
  // (All Lab, Parity, Backtest, and obsolete V5/V6 UI-exposed routes removed.)
  // ============================================================================
  mountV7Routes(router);

  return router;
}
