/**
 * MarketLens V7 — Operational Express API Routes.
 *
 * Exposes ONLY operational V7 endpoints:
 *   GET  /api/v7/dashboard
 *   GET  /api/v7/scanner
 *   GET  /api/v7/symbols/:symbol
 *   POST /api/v7/sync-and-scan
 *   POST /api/v7/retry-missing
 *   GET  /api/v7/sync-status
 *   GET  /api/v7/coverage
 *   GET  /api/v7/alerts
 *   POST /api/v7/alerts/ack
 *   GET  /api/v7/parameters
 *   PUT  /api/v7/parameters
 *   GET  /api/v7/positions
 *   POST /api/v7/positions
 *   POST /api/v7/positions/:id/close
 */

import type { Request, Response, Router } from 'express';
import { getDb } from '../database/db.ts';
import { getSchedulerStatus } from '../jobs/scheduler.ts';
import { getUniverseInstrumentIds } from '../universe/universes.ts';
import { getDefaultV7SetupParams, V7_CONFIG } from '../quant/v7/config.ts';
import {
  acknowledgeV7Alerts,
  closeTrackedPositionV7,
  createTrackedPositionV7,
  getLatestV7Parameters,
  getV7CoverageSummary,
  listOpenPositionsV7,
  listV7Alerts,
  loadAllV7Evaluations,
  loadLatestV7SyncProgress,
  loadV7EvaluationBySymbol,
  loadV7EventsForSymbol,
  saveV7Parameters,
} from '../quant/v7/persistence.ts';
import {
  evaluateSingleSymbolFromDbV7,
  getActiveV7SyncProgress,
  isV7SyncRunning,
  runV7LocalScan,
  startV7SyncAndScanAsync,
} from '../quant/v7/syncEngine.ts';

export function mountV7Routes(router: Router): void {
  router.get('/v7/dashboard', (req: Request, res: Response) => {
    const db = getDb();
    const universeId = String(req.query.universeId || 'NIFTY_500').trim().toUpperCase();

    let allEvals = loadAllV7Evaluations(db);
    if (allEvals.length === 0) {
      try {
        const local = runV7LocalScan(db, {
          universeId,
          isCachedSnapshot: true,
          isHistoricalHydration: true,
        });
        allEvals = local.evaluations;
      } catch (err) {
        console.error('Initial V7 local cached evaluation failed:', err);
      }
    }

    let scoped = allEvals;
    if (universeId && universeId !== 'ALL_NSE_EQ') {
      const memIds = new Set(getUniverseInstrumentIds(db, universeId).map((id) => id.toUpperCase()));
      if (memIds.size > 0) {
        scoped = allEvals.filter((e) => memIds.has(e.instrumentId.toUpperCase()));
      }
    }

    const earlyEntries = scoped.filter((e) => e.dashboardGroup === 'EARLY_ENTRIES');
    const preparing = scoped.filter((e) => e.dashboardGroup === 'PREPARING');
    const breakoutsAndRetests = scoped.filter((e) => e.dashboardGroup === 'BREAKOUTS_AND_RETESTS');
    const positions = listOpenPositionsV7(db);
    const positionMap = new Map(positions.map((p) => [p.symbol, p]));
    const positionEvaluations = allEvals.filter(
      (e) => e.dashboardGroup === 'POSITIONS_AND_EXITS' || positionMap.has(e.symbol)
    );

    const coverage = getV7CoverageSummary(db, 0);
    const syncProgress = getActiveV7SyncProgress() ?? loadLatestV7SyncProgress(db);
    const alerts = listV7Alerts(db, { limit: 25 });
    const unacknowledgedAlertsCount = alerts.filter((a) => !a.acknowledged).length;
    const scheduler = getSchedulerStatus(db);

    const lastDataTimestamp =
      (
        db.prepare(`SELECT MAX(candle_end) as t FROM market_candles WHERE timeframe = '30m'`).get() as
          | { t: string | null }
          | undefined
      )?.t ??
      (
        db.prepare(`SELECT MAX(session_date) as t FROM daily_candles`).get() as
          | { t: string | null }
          | undefined
      )?.t ??
      null;

    const anyCached = scoped.some((e) => e.eligibility.isCachedSnapshot);
    const anyDelayed = scoped.some((e) => e.eligibility.isDelayed);
    const anyStale = scoped.some((e) => e.eligibility.isStale);

    const emptyEarlyEntriesReason =
      earlyEntries.length > 0
        ? null
        : coverage.triggerEligible === 0
          ? coverage.watchEligible === 0
            ? 'No NSE symbols have complete history yet. Click "Sync & Scan" to backfill daily & 30M bars.'
            : 'Viewing cached snapshot or delayed intraday bars. Run "Sync & Scan" to evaluate live 30M early triggers.'
          : preparing.length > 0
            ? `${preparing.length} stock${preparing.length === 1 ? '' : 's'} preparing below resistance; none have cleared their 30M early reversal trigger yet.`
            : 'No symbols currently qualify for a below-resistance 30M early reversal. Already-broken-out moves are listed separately below.';

    res.json({
      engineVersion: V7_CONFIG.engineVersion,
      universeId,
      lastDataTimestamp,
      syncRunning: isV7SyncRunning(),
      syncProgress,
      dataStatus: {
        isCached: anyCached && coverage.triggerEligible === 0,
        isDelayed: anyDelayed,
        isStale: anyStale,
        warning:
          coverage.watchEligible === 0
            ? 'Incomplete history: run Sync & Scan or Retry missing data in Settings.'
            : anyCached && coverage.triggerEligible === 0
              ? 'Viewing cached snapshot — live alerts are suppressed until fresh Sync & Scan.'
              : coverage.delayed > 0 || coverage.stale > 0
                ? `${coverage.delayed} delayed, ${coverage.stale} stale symbol(s) excluded from live triggers.`
                : null,
      },
      coverage: {
        totalSymbols: coverage.totalSymbols,
        watchEligible: coverage.watchEligible,
        triggerEligible: coverage.triggerEligible,
        insufficient: coverage.insufficient,
        delayed: coverage.delayed,
        stale: coverage.stale,
        newlyListed: coverage.newlyListed,
        benchmarkStatus: coverage.benchmarkStatus,
      },
      emptyEarlyEntriesReason,
      sections: {
        earlyEntries,
        preparing,
        breakoutsAndRetests,
        positionsAndExits: positionEvaluations,
      },
      openPositions: positions,
      alerts,
      unacknowledgedAlertsCount,
      marketStatus: scheduler.marketStatus,
      scheduler: {
        enabled: scheduler.enabled,
        mode: scheduler.mode,
        nextScheduledSync: scheduler.nextScheduledSync,
        lastSyncAt: scheduler.lastSyncAt,
      },
    });
  });

  router.get('/v7/scanner', (req: Request, res: Response) => {
    const db = getDb();
    const universeId = String(req.query.universeId || 'NIFTY_500').trim().toUpperCase();
    const group = req.query.group ? String(req.query.group).trim().toUpperCase() : 'ALL';
    const status = req.query.status ? String(req.query.status).trim().toUpperCase() : 'ALL';
    const setupType = req.query.setupType ? String(req.query.setupType).trim().toUpperCase() : 'ALL';
    const eligibilityFilter = req.query.eligibility ? String(req.query.eligibility).trim().toUpperCase() : 'ALL';
    const minOpp = req.query.minOpportunityScore ? Number(req.query.minOpportunityScore) : 0;
    const minTrend = req.query.minTrendStrength ? Number(req.query.minTrendStrength) : 0;
    const search = String(req.query.search || '').trim().toUpperCase();
    const limit = Math.min(600, Math.max(1, Number(req.query.limit ?? 500)));

    let items = loadAllV7Evaluations(db);
    if (universeId && universeId !== 'ALL_NSE_EQ') {
      const memIds = new Set(getUniverseInstrumentIds(db, universeId).map((id) => id.toUpperCase()));
      if (memIds.size > 0) {
        items = items.filter((e) => memIds.has(e.instrumentId.toUpperCase()));
      }
    }

    const filtered = items.filter((e) => {
      if (group !== 'ALL' && e.dashboardGroup !== group) return false;
      if (status !== 'ALL' && e.status !== status) return false;
      if (setupType !== 'ALL' && e.setupType !== setupType) return false;
      if (eligibilityFilter === 'WATCH_ELIGIBLE' && !e.eligibility.watchEligible) return false;
      if (eligibilityFilter === 'TRIGGER_ELIGIBLE' && !e.eligibility.triggerEligible) return false;
      if (eligibilityFilter === 'DATA_BLOCKED' && e.eligibility.watchEligible) return false;
      if (minOpp > 0 && e.scores.earlyOpportunityScore < minOpp) return false;
      if (minTrend > 0 && e.scores.trendStrength < minTrend) return false;
      if (search && !e.symbol.includes(search) && !e.companyName.toUpperCase().includes(search)) {
        return false;
      }
      return true;
    });

    res.json({
      engineVersion: V7_CONFIG.engineVersion,
      universeId,
      totalInUniverse: items.length,
      filteredCount: filtered.length,
      items: filtered.slice(0, limit),
    });
  });

  router.get('/v7/symbols/:symbol', (req: Request, res: Response) => {
    const db = getDb();
    const symbol = String(req.params.symbol || '').trim().toUpperCase();
    if (!symbol) {
      res.status(400).json({ error: 'invalid_symbol', message: 'Symbol is required.' });
      return;
    }

    let evaluation = loadV7EvaluationBySymbol(db, symbol);
    if (!evaluation) {
      evaluation = evaluateSingleSymbolFromDbV7(db, symbol, {
        isCachedSnapshot: true,
        isHistoricalHydration: true,
        persist: false,
      });
    }
    const eventHistory = loadV7EventsForSymbol(db, symbol, 50);

    res.json({
      symbol,
      evaluation,
      eventHistory,
    });
  });

  router.post('/v7/sync-and-scan', (req: Request, res: Response) => {
    const db = getDb();
    const body = (req.body ?? {}) as {
      universeId?: string;
      symbols?: string[];
      maxSymbols?: number;
      concurrency?: number;
      forceRefreshDaily?: boolean;
    };

    const result = startV7SyncAndScanAsync(db, {
      mode: 'SYNC_AND_SCAN',
      universeId: body.universeId ?? 'NIFTY_500',
      symbols: Array.isArray(body.symbols) && body.symbols.length > 0 ? body.symbols : undefined,
      maxSymbols: body.maxSymbols,
      concurrency: body.concurrency ?? V7_CONFIG.sync.defaultConcurrency,
      forceRefreshDaily: Boolean(body.forceRefreshDaily),
      isHistoricalHydration: false,
    });

    res.status(202).json({
      started: result.started,
      syncRunning: isV7SyncRunning(),
      progress: result.progress ?? loadLatestV7SyncProgress(db),
    });
  });

  router.post('/v7/retry-missing', (req: Request, res: Response) => {
    const db = getDb();
    const body = (req.body ?? {}) as { universeId?: string; maxSymbols?: number; concurrency?: number };

    const result = startV7SyncAndScanAsync(db, {
      mode: 'RETRY_MISSING',
      universeId: body.universeId ?? 'NIFTY_500',
      onlyMissing: true,
      maxSymbols: body.maxSymbols,
      concurrency: body.concurrency ?? V7_CONFIG.sync.defaultConcurrency,
      isHistoricalHydration: true,
    });

    res.status(202).json({
      started: result.started,
      syncRunning: isV7SyncRunning(),
      progress: result.progress ?? loadLatestV7SyncProgress(db),
    });
  });

  router.get('/v7/sync-status', (_req: Request, res: Response) => {
    const db = getDb();
    res.json({
      syncRunning: isV7SyncRunning(),
      progress: getActiveV7SyncProgress() ?? loadLatestV7SyncProgress(db),
    });
  });

  router.get('/v7/coverage', (req: Request, res: Response) => {
    const db = getDb();
    const limit = Math.min(2000, Math.max(50, Number(req.query.limit ?? 600)));
    const summary = getV7CoverageSummary(db, limit);
    res.json(summary);
  });

  router.get('/v7/alerts', (req: Request, res: Response) => {
    const db = getDb();
    const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 50)));
    const onlyUnacknowledged = req.query.unacknowledged === 'true';
    const alerts = listV7Alerts(db, { limit, onlyUnacknowledged });
    res.json({
      alerts,
      unacknowledgedCount: alerts.filter((a) => !a.acknowledged).length,
    });
  });

  router.post('/v7/alerts/ack', (req: Request, res: Response) => {
    const db = getDb();
    const ids = Array.isArray(req.body?.ids)
      ? (req.body.ids as unknown[]).map((x) => Number(x)).filter((n) => Number.isFinite(n))
      : undefined;
    const updated = acknowledgeV7Alerts(db, ids);
    res.json({ acknowledged: updated });
  });

  router.get('/v7/parameters', (_req: Request, res: Response) => {
    const db = getDb();
    const current = getLatestV7Parameters(db);
    res.json({
      current,
      defaults: getDefaultV7SetupParams(),
    });
  });

  router.put('/v7/parameters', (req: Request, res: Response) => {
    const db = getDb();
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.resetToDefaults === true) {
      const current = saveV7Parameters(db, { resetToDefaults: true });
      res.json({ current, defaults: getDefaultV7SetupParams() });
      return;
    }
    const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim() : 'Custom V7 Parameters';
    const nextParams = (body.params && typeof body.params === 'object' ? body.params : body) as Record<
      string,
      unknown
    >;
    const current = saveV7Parameters(db, nextParams, label);
    res.json({ current, defaults: getDefaultV7SetupParams() });
  });

  router.get('/v7/positions', (_req: Request, res: Response) => {
    const db = getDb();
    res.json({ positions: listOpenPositionsV7(db) });
  });

  router.post('/v7/positions', (req: Request, res: Response) => {
    const db = getDb();
    const body = (req.body ?? {}) as {
      symbol?: string;
      assumedEntryPrice?: number;
      entryPrice?: number;
      initialStop?: number;
      stopLoss?: number;
      targetPrice?: number | null;
      strategySetup?: string;
      notes?: string | null;
      isSimulation?: boolean;
    };

    const symbol = String(body.symbol || '').trim().toUpperCase();
    const entry = Number(body.assumedEntryPrice ?? body.entryPrice);
    const stop = Number(body.initialStop ?? body.stopLoss);

    if (!symbol || !Number.isFinite(entry) || entry <= 0 || !Number.isFinite(stop) || stop <= 0) {
      res.status(400).json({
        error: 'validation_error',
        message: 'Valid symbol, assumedEntryPrice, and initialStop are required.',
      });
      return;
    }

    const pos = createTrackedPositionV7(db, {
      symbol,
      assumedEntryPrice: entry,
      initialStop: stop,
      targetPrice: body.targetPrice !== undefined && body.targetPrice !== null ? Number(body.targetPrice) : null,
      strategySetup: body.strategySetup,
      notes: body.notes ?? null,
      isSimulation: Boolean(body.isSimulation),
    });

    // Re-evaluate symbol immediately in local DB so Dashboard reflects position state
    try {
      evaluateSingleSymbolFromDbV7(db, symbol, {
        isCachedSnapshot: true,
        isHistoricalHydration: true,
        persist: true,
      });
    } catch {
      // non-fatal
    }

    res.status(201).json({ position: pos });
  });

  router.post('/v7/positions/:id/close', (req: Request, res: Response) => {
    const db = getDb();
    const id = String(req.params.id || '').trim();
    const exitPrice =
      req.body?.exitPrice !== undefined && req.body?.exitPrice !== null
        ? Number(req.body.exitPrice)
        : null;
    const exitReason = typeof req.body?.exitReason === 'string' ? req.body.exitReason : undefined;

    const existing = listOpenPositionsV7(db).find((p) => p.id === id);
    const ok = closeTrackedPositionV7(db, id, { exitPrice, exitReason });
    if (!ok) {
      res.status(404).json({ error: 'not_found', message: 'Position not found.' });
      return;
    }

    if (existing) {
      try {
        evaluateSingleSymbolFromDbV7(db, existing.symbol, {
          isCachedSnapshot: true,
          isHistoricalHydration: true,
          persist: true,
        });
      } catch {
        // non-fatal
      }
    }

    res.json({ closed: true, id });
  });
}
