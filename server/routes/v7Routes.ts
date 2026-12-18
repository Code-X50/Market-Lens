/**
 * MarketLens V7.1 — Operational Express API Routes (Strictly Read-Only Reads + Durable Runs).
 *
 * Guarantees:
 *  - GET /v7/dashboard, /v7/scanner, /v7/scanner/export.csv, /v7/symbols/:symbol, /v7/coverage
 *    are STRICTLY READ-ONLY (zero DB mutations or background scans on page load).
 *  - Every read endpoint is scoped strictly to the selected universe/run via LEFT JOIN from frozen
 *    membership (never falls through to unrelated symbols or sums overlapping eligibility counts).
 *  - Full-universe POST /v7/sync-and-scan and POST /v7/retry-missing IGNORE legacy `maxSymbols` caps
 *    and coordinate via durable `v7_scan_runs` + `v7_scan_work_items`.
 */

import type { Request, Response, Router } from 'express';
import { getDb } from '../database/db.ts';
import { getSqliteStorageHealth } from '../database/storage.ts';
import { getSchedulerStatus } from '../jobs/scheduler.ts';
import {
  getDefaultV7SetupParams,
  isLiveEntryDeliveryEnabled,
  V7_CONFIG,
  validateV7SetupParams,
} from '../quant/v7/config.ts';
import { sortV7Evaluations, STATUS_PRECEDENCE } from '../quant/v7/evaluator.ts';
import {
  acknowledgeV7Alerts,
  closeTrackedPositionV7,
  createTrackedPositionV7,
  getLatestV7Parameters,
  getV7CoverageSummary,
  listOpenPositionsV7,
  listV7AlertOutbox,
  listV7Alerts,
  loadAllV7Evaluations,
  loadLatestV7SyncProgress,
  loadPublishedV7Snapshot,
  loadScopedV7Evaluations,
  loadV7EvaluationBySymbol,
  loadV7EventsForSymbol,
  saveV7Parameters,
} from '../quant/v7/persistence.ts';
import {
  evaluateSingleSymbolFromDbV7,
  getActiveV7SyncProgress,
  isV7SyncRunning,
  requestCancelV7Run,
  startV7SyncAndScanAsync,
} from '../quant/v7/syncEngine.ts';
import type { V7Status, V7SymbolEvaluation } from '../quant/v7/types.ts';
import { getMembershipAuditSummary } from '../universe/universes.ts';

function matchesAlphaGroup(symbol: string, alphaGroup: string): boolean {
  if (!alphaGroup || alphaGroup === 'ALL') return true;
  const ch = (symbol || '').trim().toUpperCase().charCodeAt(0);
  if (Number.isNaN(ch)) return false;
  switch (alphaGroup.toUpperCase()) {
    case 'A-E':
      return ch >= 65 && ch <= 69;
    case 'F-J':
      return ch >= 70 && ch <= 74;
    case 'K-O':
      return ch >= 75 && ch <= 79;
    case 'P-T':
      return ch >= 80 && ch <= 84;
    case 'U-Z':
      return ch >= 85 && ch <= 90;
    case '0-9':
      return ch >= 48 && ch <= 57;
    default:
      return true;
  }
}

function csvEscapeCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  // Neutralize spreadsheet formula injection on leading =, +, -, @
  const safe = /^[=+\-@]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function buildPendingStubEvaluation(row: {
  instrumentId: string;
  symbol: string;
  companyName: string;
  sector: string | null;
  processingOutcome: string;
  failureCategory: string | null;
  failureDetail: string | null;
}): Partial<V7SymbolEvaluation> & {
  symbol: string;
  instrumentId: string;
  companyName: string;
  sector: string | null;
  processingOutcome: string;
  status: string;
  dashboardGroup: string;
  setupType: string;
  setupLabel: string;
  triggerLabel: string;
  nextActionText: string;
} {
  const statusLabel =
    row.processingOutcome === 'PENDING' || row.processingOutcome === 'AWAITING_DATA'
      ? 'Awaiting Sync & Scan'
      : row.processingOutcome === 'IN_PROGRESS'
        ? 'Sync in progress'
        : row.processingOutcome === 'RETRY_SCHEDULED'
          ? 'Retry scheduled'
          : row.failureDetail ?? 'Data blocked';

  return {
    symbol: row.symbol,
    instrumentId: row.instrumentId,
    companyName: row.companyName,
    exchange: 'NSE',
    sector: row.sector,
    engineVersion: V7_CONFIG.engineVersion,
    configVersion: 1,
    evaluatedAt: '',
    benchmarkSymbol: V7_CONFIG.operationalBenchmark,
    processingOutcome: (row.processingOutcome ?? 'PENDING') as NonNullable<V7SymbolEvaluation['processingOutcome']>,
    status: 'DATA_BLOCKED',
    dashboardGroup: 'OTHER',
    setupType: 'NONE',
    setupLabel: row.processingOutcome,
    triggerLabel: row.failureCategory ?? row.processingOutcome,
    nextActionText: statusLabel,
    signalAgeLabel: '—',
    signalTimestamp: null,
    eligibility: {
      watchEligible: false,
      triggerEligible: false,
      watchOnlyMissingIntraday: false,
      isCachedSnapshot: true,
      isDelayed: false,
      isStale: false,
      dataStatusLabel: 'INCOMPLETE',
      blockingReasons: [statusLabel],
      warnings: [],
      timeframes: {
        '1d': {
          symbol: row.symbol,
          instrumentId: row.instrumentId,
          timeframe: '1d',
          barsAvailable: 0,
          barsRequired: V7_CONFIG.requiredBars['1d'],
          expectedTimestamp: null,
          receivedTimestamp: null,
          provider: null,
          failureCategory: (row.failureCategory as 'MISSING_HISTORY') ?? 'MISSING_HISTORY',
          failureDetail: statusLabel,
          lagTradingSlots: 0,
          lastSyncAttemptAt: null,
          lastSyncSuccessAt: null,
        },
        '1w': {
          symbol: row.symbol,
          instrumentId: row.instrumentId,
          timeframe: '1w',
          barsAvailable: 0,
          barsRequired: V7_CONFIG.requiredBars['1w'],
          expectedTimestamp: null,
          receivedTimestamp: null,
          provider: null,
          failureCategory: 'MISSING_HISTORY',
          failureDetail: statusLabel,
          lagTradingSlots: 0,
          lastSyncAttemptAt: null,
          lastSyncSuccessAt: null,
        },
        '2h': {
          symbol: row.symbol,
          instrumentId: row.instrumentId,
          timeframe: '2h',
          barsAvailable: 0,
          barsRequired: V7_CONFIG.requiredBars['2h'],
          expectedTimestamp: null,
          receivedTimestamp: null,
          provider: null,
          failureCategory: 'MISSING_HISTORY',
          failureDetail: statusLabel,
          lagTradingSlots: 0,
          lastSyncAttemptAt: null,
          lastSyncSuccessAt: null,
        },
        '30m': {
          symbol: row.symbol,
          instrumentId: row.instrumentId,
          timeframe: '30m',
          barsAvailable: 0,
          barsRequired: V7_CONFIG.requiredBars['30m'],
          expectedTimestamp: null,
          receivedTimestamp: null,
          provider: null,
          failureCategory: 'MISSING_HISTORY',
          failureDetail: statusLabel,
          lagTradingSlots: 0,
          lastSyncAttemptAt: null,
          lastSyncSuccessAt: null,
        },
      },
    },
    price: {
      displayPrice: null,
      displayPriceSource: 'NONE',
      displayPriceTimestamp: null,
      dailyClose: null,
      dailySessionDate: null,
      dailyChangePct: null,
      intraday30mClose: null,
      intraday30mTimestamp: null,
      intraday30mSessionDate: null,
      discrepancyPct: null,
      hasDiscrepancyWarning: false,
      discrepancyNote: null,
    },
    pivotResolution: {
      mainPivot: null,
      pivotSource: 'NONE',
      pivotSourceDate: null,
      pivotConfirmationDate: null,
      nearestOverheadBarrier: null,
      nearestOverheadSource: null,
      nativeOatPivot: null,
      nativeVcpPivot: null,
      hasUnresolvedConflict: false,
      conflictDetail: null,
    },
    activePlan: null,
    risk: {
      referenceEntry: null,
      nextTrigger: null,
      mainResistance: null,
      invalidationLevel: null,
      maxAllowedEntryPrice: null,
      riskPerShare: null,
      rewardPerShare: null,
      riskPct: null,
      roomToResistancePct: null,
      rewardToRisk: null,
      rawRewardToRisk: null,
      atrAboveTrigger: null,
      atrAboveEma21: null,
      riskValid: false,
      riskNotes: [statusLabel],
    },
    scores: {
      trendStrength: 0,
      earlyOpportunityScore: 0,
      trendComponents: [],
      opportunityComponents: [],
    },
    structuralZones: [],
    position: null,
    positionExitSignal: null,
    reasons: [],
    blockers: [statusLabel],
    events: [],
    alertCandidates: [],
  };
}

function loadRunSummaryRow(db: ReturnType<typeof getDb>, row: Record<string, unknown> | undefined) {
  if (!row) return null;
  const pendingCount = Number(row.pending_count ?? 0);
  const runningCount = Number(row.running_count ?? 0);
  const retryDueCount = Number(row.retry_due_count ?? 0);
  const analyzedCount = Number(row.analyzed_count ?? 0);
  const blockedCount = Number(row.blocked_count ?? 0);
  const terminalErrorCount = Number(row.terminal_error_count ?? 0);
  const terminalBlocked = blockedCount + terminalErrorCount;
  const processedSymbols = analyzedCount + terminalBlocked;

  return {
    runId: String(row.run_id),
    mode: String(row.mode),
    universeId: String(row.universe_id),
    membershipSnapshotId: row.membership_snapshot_id ? String(row.membership_snapshot_id) : null,
    targetCandle: String(row.target_candle),
    configVersion: Number(row.config_version ?? 1),
    status: String(row.status),
    totalSymbols: Number(row.total_symbols ?? 0),
    processedSymbols,
    pendingCount,
    runningCount,
    retryDueCount,
    analyzedCount,
    blockedCount,
    terminalErrorCount,
    partitionCounts: {
      pending: pendingCount,
      running: runningCount,
      retryDue: retryDueCount,
      analyzed: analyzedCount,
      terminalBlocked,
    },
    watchEligibleCount: Number(row.watch_eligible_count ?? 0),
    triggerEligibleCount: Number(row.trigger_eligible_count ?? 0),
    isCompleteSnapshot: Boolean(row.is_complete_snapshot),
    startedAt: String(row.started_at),
    updatedAt: String(row.updated_at),
    completedAt: row.completed_at ? String(row.completed_at) : null,
    message: row.message ? String(row.message) : null,
    errorSummary: row.error_summary ? String(row.error_summary) : null,
  };
}

function computeScopedBreadthSummary(
  rows: Array<{ sector: string | null; evaluation: V7SymbolEvaluation | null }>,
  membershipCount: number
) {
  let validDailyCount = 0;
  let validDailyChangeCount = 0;
  let validEma21Count = 0;
  let validSma50Count = 0;
  let validSma200Count = 0;
  let advances = 0;
  let declines = 0;
  let unchanged = 0;
  let missingPriceCount = 0;
  let aboveEma21 = 0;
  let aboveSma50 = 0;
  let aboveSma200 = 0;
  let latestDailyDate: string | null = null;
  const sectorMap = new Map<string, { total: number; watchEligible: number; trendSum: number; advances: number }>();

  for (const r of rows) {
    const ev = r.evaluation;
    const sec = ev?.sector || r.sector || 'Unclassified';
    const secRec = sectorMap.get(sec) ?? { total: 0, watchEligible: 0, trendSum: 0, advances: 0 };
    secRec.total++;

    if (!ev) {
      missingPriceCount++;
      sectorMap.set(sec, secRec);
      continue;
    }

    if (ev.eligibility.watchEligible) {
      secRec.watchEligible++;
      secRec.trendSum += ev.scores.trendStrength;
    }

    const dailyDiag = ev.eligibility.timeframes['1d'];
    const bars1d = Number(dailyDiag?.barsAvailable ?? 0);
    const close = ev.price.dailyClose;
    const changePct = ev.price.dailyChangePct;

    if (close === null || !Number.isFinite(close)) {
      missingPriceCount++;
    } else {
      if (bars1d >= 50) validDailyCount++;
      if (ev.price.dailySessionDate && (!latestDailyDate || ev.price.dailySessionDate > latestDailyDate)) {
        latestDailyDate = ev.price.dailySessionDate;
      }

      if (changePct === null || !Number.isFinite(changePct)) {
        missingPriceCount++;
      } else {
        validDailyChangeCount++;
        if (changePct > 0) {
          advances++;
          secRec.advances++;
        } else if (changePct < 0) {
          declines++;
        } else {
          unchanged++;
        }
      }

      const m = ev.rawModules?.dsp?.metrics ?? {};
      // Per-metric valid denominators: never let short histories pollute longer moving-average denominators!
      if (bars1d >= 21 && typeof m.ema21 === 'number' && Number.isFinite(m.ema21)) {
        validEma21Count++;
        if (close > m.ema21) aboveEma21++;
      }
      if (bars1d >= 50 && typeof m.sma50 === 'number' && Number.isFinite(m.sma50)) {
        validSma50Count++;
        if (close > m.sma50) aboveSma50++;
      }
      if (bars1d >= 200 && typeof m.sma200 === 'number' && Number.isFinite(m.sma200)) {
        validSma200Count++;
        if (close > m.sma200) aboveSma200++;
      }
    }

    sectorMap.set(sec, secRec);
  }

  const coverageRatio = membershipCount > 0 ? Math.round((validDailyCount / membershipCount) * 1000) / 10 : 0;
  const isMarketWideRepresentative = coverageRatio >= 80;
  const pctOf = (n: number, denom: number) =>
    denom > 0 ? Math.round((n / denom) * 1000) / 10 : null;

  const sectorRanking = Array.from(sectorMap.entries())
    .map(([sector, s]) => ({
      sector,
      symbolsInUniverse: s.total,
      watchEligible: s.watchEligible,
      avgTrendStrength: s.watchEligible > 0 ? Math.round((s.trendSum / s.watchEligible) * 10) / 10 : null,
      avgTrendStrengthBasis: 'WATCH_ELIGIBLE_ONLY' as const,
      advances: s.advances,
    }))
    .sort((a, b) => (b.avgTrendStrength ?? -1) - (a.avgTrendStrength ?? -1))
    .slice(0, 12);

  return {
    asOfDate: latestDailyDate,
    validCoverageCount: validDailyCount,
    membershipCount,
    coveragePct: coverageRatio,
    isRepresentative: isMarketWideRepresentative,
    coverageNotice: isMarketWideRepresentative
      ? null
      : `Computed over per-metric valid subsets (${validDailyCount}/${membershipCount} with >=50 daily bars; EMA21 n=${validEma21Count}, SMA50 n=${validSma50Count}, SMA200 n=${validSma200Count}) — not representative of the full universe.`,
    advances,
    declines,
    unchanged,
    missingPriceCount,
    pctAboveEma21: pctOf(aboveEma21, validEma21Count),
    pctAboveSma50: pctOf(aboveSma50, validSma50Count),
    pctAboveSma200: pctOf(aboveSma200, validSma200Count),
    metricDenominators: {
      ema21: validEma21Count,
      sma50: validSma50Count,
      sma200: validSma200Count,
      dailyChange: validDailyChangeCount,
    },
    sectorRanking,
  };
}

function validateRunIdForUniverse(
  db: ReturnType<typeof getDb>,
  universeId: string,
  runId: string | null
): string | null {
  if (!runId) return null;
  const row = db
    .prepare(`SELECT universe_id FROM v7_scan_runs WHERE run_id = ?`)
    .get(runId) as { universe_id: string } | undefined;
  if (!row) {
    return `Requested runId "${runId}" does not exist.`;
  }
  if (row.universe_id.trim().toUpperCase() !== universeId.trim().toUpperCase()) {
    return `Requested runId "${runId}" belongs to universe "${row.universe_id}", not "${universeId}".`;
  }
  return null;
}

export function mountV7Routes(router: Router): void {
  // Strictly read-only Dashboard endpoint
  router.get('/v7/dashboard', (req: Request, res: Response) => {
    const db = getDb();
    const universeId = String(req.query.universeId || 'NIFTY_500').trim().toUpperCase();
    const requestedRunId = req.query.runId ? String(req.query.runId).trim() : null;

    const runMismatch = validateRunIdForUniverse(db, universeId, requestedRunId);
    if (runMismatch) {
      res.status(400).json({ error: 'mismatched_run_id', message: runMismatch });
      return;
    }

    const published = loadPublishedV7Snapshot(db, universeId);
    const latestCompleteRow = (published
      ? (db
          .prepare(`SELECT * FROM v7_scan_runs WHERE run_id = ?`)
          .get(published.publishedRunId) as Record<string, unknown> | undefined)
      : undefined) ??
      (db
        .prepare(
          `SELECT * FROM v7_scan_runs
           WHERE universe_id = ? AND is_complete_snapshot = 1 AND mode NOT IN ('SINGLE_SYMBOL', 'RETRY_MISSING')
           ORDER BY completed_at DESC LIMIT 1`
        )
        .get(universeId) as Record<string, unknown> | undefined);
    const latestAnyRow = db
      .prepare(
        `SELECT * FROM v7_scan_runs
         WHERE universe_id = ? AND mode != 'SINGLE_SYMBOL'
         ORDER BY started_at DESC LIMIT 1`
      )
      .get(universeId) as Record<string, unknown> | undefined;

    const lastCompleteSnapshot = loadRunSummaryRow(db, latestCompleteRow);
    const activeRun =
      latestAnyRow && (!latestCompleteRow || latestAnyRow.run_id !== latestCompleteRow.run_id)
        ? loadRunSummaryRow(db, latestAnyRow)
        : null;

    const scoped = loadScopedV7Evaluations(db, {
      universeId,
      runId: requestedRunId ?? lastCompleteSnapshot?.runId ?? activeRun?.runId ?? null,
    });

    const evaluatedList = sortV7Evaluations(
      scoped.rows
        .map((r) => r.evaluation)
        .filter((e): e is V7SymbolEvaluation => e !== null)
    );

    const earlyEntries = evaluatedList.filter((e) => e.dashboardGroup === 'EARLY_ENTRIES');
    const preparing = evaluatedList.filter((e) => e.dashboardGroup === 'PREPARING');
    const breakoutsAndRetests = evaluatedList.filter(
      (e) => e.dashboardGroup === 'BREAKOUTS_AND_RETESTS'
    );

    const positions = listOpenPositionsV7(db);
    const positionMap = new Map(positions.map((p) => [p.symbol, p]));
    const allLatest = loadAllV7Evaluations(db);
    const positionEvaluations = allLatest.filter(
      (e) => e.dashboardGroup === 'POSITIONS_AND_EXITS' || positionMap.has(e.symbol)
    );

    const coverage = getV7CoverageSummary(db, 0, {
      universeId,
      runId: scoped.runId,
      membershipSnapshotId: scoped.membershipSnapshotId,
    });
    const syncProgress = getActiveV7SyncProgress() ?? loadLatestV7SyncProgress(db, universeId);
    const alerts = listV7Alerts(db, { limit: 25 });
    const unacknowledgedAlertsCount = alerts.filter((a) => !a.acknowledged).length;
    const scheduler = getSchedulerStatus(db);
    const breadth = computeScopedBreadthSummary(scoped.rows, scoped.membershipCount);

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

    const anyCached = evaluatedList.some((e) => e.eligibility.isCachedSnapshot);
    const anyDelayed = evaluatedList.some((e) => e.eligibility.isDelayed);
    const anyStale = evaluatedList.some((e) => e.eligibility.isStale);

    const emptyEarlyEntriesReason =
      earlyEntries.length > 0
        ? null
        : coverage.totalSymbols === 0
          ? `No active members stored for ${universeId}. Verify official index membership in Settings.`
          : coverage.triggerEligible === 0
            ? coverage.watchEligible === 0
              ? 'No symbols in this universe have complete history yet. Click "Sync & Scan" to backfill daily & 30M bars.'
              : 'Watchlist setups are available on 1D/1W data, but fresh 30M/2H intraday bars are required before live triggers fire.'
            : preparing.length > 0
              ? `${preparing.length} stock${preparing.length === 1 ? '' : 's'} preparing below resistance; none have cleared their 30M early reversal trigger yet.`
              : 'No symbols currently qualify for a below-resistance 30M early reversal. Already-broken-out moves are listed separately below.';

    res.json({
      engineVersion: V7_CONFIG.engineVersion,
      profileVersion: V7_CONFIG.profileVersion,
      universeId,
      runId: scoped.runId,
      membershipSnapshotId: scoped.membershipSnapshotId,
      asOfTime: new Date().toISOString(),
      lastDataTimestamp,
      lastCompleteSnapshot,
      activeRun,
      syncRunning: isV7SyncRunning(),
      syncProgress,
      liveEntryDeliveryEnabled: isLiveEntryDeliveryEnabled(),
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
        watchOnlyCount: coverage.watchOnlyCount,
        insufficient: coverage.insufficient,
        delayed: coverage.delayed,
        stale: coverage.stale,
        newlyListed: coverage.newlyListed,
        partitionCounts: {
          pending: coverage.pendingCount ?? 0,
          running: coverage.runningCount ?? 0,
          retryDue: coverage.retryDueCount ?? 0,
          analyzed: coverage.analyzedCount ?? 0,
          terminalBlocked: coverage.terminalBlockedCount ?? 0,
        },
        benchmarkStatus: coverage.benchmarkStatus,
      },
      breadth,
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

  // Strictly read-only, server-paginated Market Scanner scoped to frozen universe membership
  router.get('/v7/scanner', (req: Request, res: Response) => {
    const db = getDb();
    const universeId = String(req.query.universeId || 'NIFTY_500').trim().toUpperCase();
    const runId = req.query.runId ? String(req.query.runId).trim() : null;
    const group = req.query.group ? String(req.query.group).trim().toUpperCase() : 'ALL';
    const status = req.query.status ? String(req.query.status).trim().toUpperCase() : 'ALL';
    const setupType = req.query.setupType ? String(req.query.setupType).trim().toUpperCase() : 'ALL';
    const eligibilityFilter = req.query.eligibility
      ? String(req.query.eligibility).trim().toUpperCase()
      : 'ALL';
    const alphaGroup = req.query.alphaGroup ? String(req.query.alphaGroup).trim().toUpperCase() : 'ALL';
    const minOpp = req.query.minOpportunityScore ? Number(req.query.minOpportunityScore) : 0;
    const minTrend = req.query.minTrendStrength ? Number(req.query.minTrendStrength) : 0;
    const search = String(req.query.search || '').trim().toUpperCase();
    const sortBy = String(req.query.sortBy || 'SCORE').trim().toUpperCase();
    const page = Math.max(1, Number(req.query.page ?? 1));
    const pageSize = Math.min(600, Math.max(1, Number(req.query.pageSize ?? req.query.limit ?? 50)));

    const runMismatch = validateRunIdForUniverse(db, universeId, runId);
    if (runMismatch) {
      res.status(400).json({ error: 'mismatched_run_id', message: runMismatch });
      return;
    }

    const scoped = loadScopedV7Evaluations(db, { universeId, runId });
    const allItems = scoped.rows.map((r) =>
      r.evaluation
        ? { ...r.evaluation, processingOutcome: r.processingOutcome }
        : buildPendingStubEvaluation(r)
    );

    const filtered = allItems.filter((e) => {
      if (group !== 'ALL' && e.dashboardGroup !== group) return false;
      if (status !== 'ALL' && e.status !== status) return false;
      if (setupType !== 'ALL' && e.setupType !== setupType) return false;
      if (eligibilityFilter === 'WATCH_ELIGIBLE' && !e.eligibility?.watchEligible) return false;
      if (eligibilityFilter === 'TRIGGER_ELIGIBLE' && !e.eligibility?.triggerEligible) return false;
      if (eligibilityFilter === 'WATCH_ONLY' && !e.eligibility?.watchOnlyMissingIntraday) return false;
      if (eligibilityFilter === 'DATA_BLOCKED' && e.eligibility?.watchEligible) return false;
      if (!matchesAlphaGroup(e.symbol, alphaGroup)) return false;
      if (minOpp > 0 && (e.scores?.earlyOpportunityScore ?? 0) < minOpp) return false;
      if (minTrend > 0 && (e.scores?.trendStrength ?? 0) < minTrend) return false;
      if (
        search &&
        !e.symbol.includes(search) &&
        !(e.companyName ?? '').toUpperCase().includes(search)
      ) {
        return false;
      }
      return true;
    });

    filtered.sort((a, b) => {
      if (sortBy === 'SYMBOL') return a.symbol.localeCompare(b.symbol);
      if (sortBy === 'TREND') {
        return (
          (b.scores?.trendStrength ?? 0) - (a.scores?.trendStrength ?? 0) ||
          (b.scores?.earlyOpportunityScore ?? 0) - (a.scores?.earlyOpportunityScore ?? 0) ||
          a.symbol.localeCompare(b.symbol)
        );
      }
      // Default SCORE sort: status precedence first, then earlyOpportunityScore DESC, trendStrength DESC, symbol ASC
      const pDiff =
        (STATUS_PRECEDENCE[a.status as V7Status] ?? 99) -
        (STATUS_PRECEDENCE[b.status as V7Status] ?? 99);
      if (pDiff !== 0) return pDiff;
      return (
        (b.scores?.earlyOpportunityScore ?? 0) - (a.scores?.earlyOpportunityScore ?? 0) ||
        (b.scores?.trendStrength ?? 0) - (a.scores?.trendStrength ?? 0) ||
        a.symbol.localeCompare(b.symbol)
      );
    });

    const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
    const safePage = Math.min(page, totalPages);
    const startIdx = (safePage - 1) * pageSize;

    res.json({
      engineVersion: V7_CONFIG.engineVersion,
      universeId,
      runId: scoped.runId,
      membershipSnapshotId: scoped.membershipSnapshotId,
      totalInUniverse: scoped.membershipCount,
      filteredCount: filtered.length,
      page: safePage,
      pageSize,
      totalPages,
      items: filtered.slice(startIdx, startIdx + pageSize),
    });
  });

  // Full filtered CSV export (all matching rows, not just current page!)
  router.get('/v7/scanner/export.csv', (req: Request, res: Response) => {
    const db = getDb();
    const universeId = String(req.query.universeId || 'NIFTY_500').trim().toUpperCase();
    const runId = req.query.runId ? String(req.query.runId).trim() : null;
    const group = req.query.group ? String(req.query.group).trim().toUpperCase() : 'ALL';
    const status = req.query.status ? String(req.query.status).trim().toUpperCase() : 'ALL';
    const eligibilityFilter = req.query.eligibility
      ? String(req.query.eligibility).trim().toUpperCase()
      : 'ALL';
    const alphaGroup = req.query.alphaGroup ? String(req.query.alphaGroup).trim().toUpperCase() : 'ALL';
    const search = String(req.query.search || '').trim().toUpperCase();

    const runMismatch = validateRunIdForUniverse(db, universeId, runId);
    if (runMismatch) {
      res.status(400).json({ error: 'mismatched_run_id', message: runMismatch });
      return;
    }

    const scoped = loadScopedV7Evaluations(db, { universeId, runId });
    const filtered = scoped.rows
      .map((r) =>
        r.evaluation
          ? { ...r.evaluation, processingOutcome: r.processingOutcome }
          : buildPendingStubEvaluation(r)
      )
      .filter((e) => {
        if (group !== 'ALL' && e.dashboardGroup !== group) return false;
        if (status !== 'ALL' && e.status !== status) return false;
        if (eligibilityFilter === 'WATCH_ELIGIBLE' && !e.eligibility?.watchEligible) return false;
        if (eligibilityFilter === 'TRIGGER_ELIGIBLE' && !e.eligibility?.triggerEligible) return false;
        if (eligibilityFilter === 'DATA_BLOCKED' && e.eligibility?.watchEligible) return false;
        if (!matchesAlphaGroup(e.symbol, alphaGroup)) return false;
        if (
          search &&
          !e.symbol.includes(search) &&
          !(e.companyName ?? '').toUpperCase().includes(search)
        ) {
          return false;
        }
        return true;
      });

    const headers = [
      'Symbol',
      'Company',
      'Sector',
      'Outcome',
      'Status',
      'SetupType',
      'WatchEligible',
      'TriggerEligible',
      'DailyClose',
      'DailyDate',
      'Intraday30mClose',
      'Intraday30mTime',
      'TriggerLevel',
      'MainPivot',
      'Invalidation',
      'RewardToRisk',
      'TrendStrength',
      'EarlyOpportunityScore',
      'Bars1d',
      'Bars30m',
      'NextAction',
    ];
    const lines = [headers.join(',')];
    for (const e of filtered) {
      lines.push(
        [
          e.symbol,
          e.companyName,
          e.sector ?? '',
          e.processingOutcome ?? '',
          e.status,
          e.setupType,
          e.eligibility?.watchEligible ? 'YES' : 'NO',
          e.eligibility?.triggerEligible ? 'YES' : 'NO',
          e.price?.dailyClose ?? '',
          e.price?.dailySessionDate ?? '',
          e.price?.intraday30mClose ?? '',
          e.price?.intraday30mTimestamp ?? '',
          e.risk?.nextTrigger ?? '',
          e.risk?.mainResistance ?? '',
          e.risk?.invalidationLevel ?? '',
          e.risk?.rewardToRisk ?? '',
          e.scores?.trendStrength ?? 0,
          e.scores?.earlyOpportunityScore ?? 0,
          e.eligibility?.timeframes?.['1d']?.barsAvailable ?? 0,
          e.eligibility?.timeframes?.['30m']?.barsAvailable ?? 0,
          e.nextActionText ?? '',
        ]
          .map(csvEscapeCell)
          .join(',')
      );
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="marketlens_${universeId.toLowerCase()}_${new Date().toISOString().slice(0, 10)}.csv"`
    );
    res.send(lines.join('\n'));
  });

  // Strictly read-only symbol detail route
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

  // Full-universe Sync & Scan (explicitly ignores legacy maxSymbols truncation!)
  router.post('/v7/sync-and-scan', (req: Request, res: Response) => {
    const db = getDb();
    const body = (req.body ?? {}) as {
      universeId?: string;
      symbols?: string[];
      concurrency?: number;
      forceRefreshDaily?: boolean;
      resumeRunId?: string;
    };

    const explicitSymbols =
      Array.isArray(body.symbols) && body.symbols.length > 0 ? body.symbols : undefined;

    const result = startV7SyncAndScanAsync(db, {
      mode: explicitSymbols ? 'SINGLE_SYMBOL' : 'SYNC_AND_SCAN',
      universeId: body.universeId ?? 'NIFTY_500',
      symbols: explicitSymbols,
      concurrency: body.concurrency ?? V7_CONFIG.sync.defaultConcurrency,
      forceRefreshDaily: Boolean(body.forceRefreshDaily),
      resumeRunId: body.resumeRunId,
      isHistoricalHydration: false,
    });

    res.status(202).json({
      started: result.started,
      reusedActiveJob: result.reusedActiveJob,
      runId: result.runId,
      syncRunning: isV7SyncRunning(),
      progress: result.progress ?? loadLatestV7SyncProgress(db, body.universeId),
    });
  });

  // Full-universe Retry Missing (explicitly ignores legacy maxSymbols truncation!)
  router.post('/v7/retry-missing', (req: Request, res: Response) => {
    const db = getDb();
    const body = (req.body ?? {}) as {
      universeId?: string;
      symbols?: string[];
      concurrency?: number;
      resumeRunId?: string;
    };

    const explicitSymbols =
      Array.isArray(body.symbols) && body.symbols.length > 0 ? body.symbols : undefined;

    const result = startV7SyncAndScanAsync(db, {
      mode: explicitSymbols ? 'SINGLE_SYMBOL' : 'RETRY_MISSING',
      universeId: body.universeId ?? 'NIFTY_500',
      symbols: explicitSymbols,
      onlyMissing: !explicitSymbols,
      concurrency: body.concurrency ?? V7_CONFIG.sync.defaultConcurrency,
      resumeRunId: body.resumeRunId,
      isHistoricalHydration: true,
    });

    res.status(202).json({
      started: result.started,
      reusedActiveJob: result.reusedActiveJob,
      runId: result.runId,
      syncRunning: isV7SyncRunning(),
      progress: result.progress ?? loadLatestV7SyncProgress(db, body.universeId),
    });
  });

  router.get('/v7/sync-status', (req: Request, res: Response) => {
    const db = getDb();
    const universeId = req.query.universeId ? String(req.query.universeId).trim().toUpperCase() : undefined;
    res.json({
      syncRunning: isV7SyncRunning(),
      progress: getActiveV7SyncProgress() ?? loadLatestV7SyncProgress(db, universeId),
    });
  });

  router.get('/v7/runs', (req: Request, res: Response) => {
    const db = getDb();
    const universeId = req.query.universeId ? String(req.query.universeId).trim().toUpperCase() : null;
    const limit = Math.min(50, Math.max(1, Number(req.query.limit ?? 15)));
    const rows = universeId
      ? (db
          .prepare(`SELECT * FROM v7_scan_runs WHERE universe_id = ? ORDER BY started_at DESC LIMIT ?`)
          .all(universeId, limit) as Array<Record<string, unknown>>)
      : (db
          .prepare(`SELECT * FROM v7_scan_runs ORDER BY started_at DESC LIMIT ?`)
          .all(limit) as Array<Record<string, unknown>>);

    const scheduler = getSchedulerStatus(db);
    res.json({
      syncRunning: isV7SyncRunning(),
      runs: rows.map((r) => loadRunSummaryRow(db, r)),
      scheduler,
    });
  });

  router.post('/v7/runs/:runId/cancel', (req: Request, res: Response) => {
    const db = getDb();
    const runId = String(req.params.runId || '').trim();
    const ok = requestCancelV7Run(db, runId);
    res.json({ cancelled: ok, runId });
  });

  router.post('/v7/runs/:runId/resume', (req: Request, res: Response) => {
    const db = getDb();
    const runId = String(req.params.runId || '').trim();
    const row = db
      .prepare(`SELECT mode, universe_id FROM v7_scan_runs WHERE run_id = ?`)
      .get(runId) as { mode: 'SYNC_AND_SCAN' | 'RETRY_MISSING' | 'SCHEDULED_30M'; universe_id: string } | undefined;
    if (!row) {
      res.status(404).json({ error: 'not_found', message: `Run ${runId} not found.` });
      return;
    }
    const result = startV7SyncAndScanAsync(db, {
      mode: row.mode,
      universeId: row.universe_id,
      resumeRunId: runId,
    });
    res.status(202).json({
      started: result.started,
      reusedActiveJob: result.reusedActiveJob,
      runId,
      syncRunning: isV7SyncRunning(),
      progress: result.progress,
    });
  });

  // Scoped read-only coverage summary
  router.get('/v7/coverage', (req: Request, res: Response) => {
    const db = getDb();
    const universeId = req.query.universeId ? String(req.query.universeId).trim().toUpperCase() : undefined;
    const runId = req.query.runId ? String(req.query.runId).trim() : null;
    const limit = Math.min(2000, Math.max(50, Number(req.query.limit ?? 600)));
    if (universeId && runId) {
      const runMismatch = validateRunIdForUniverse(db, universeId, runId);
      if (runMismatch) {
        res.status(400).json({ error: 'mismatched_run_id', message: runMismatch });
        return;
      }
    }
    const summary = getV7CoverageSummary(db, limit, universeId ? { universeId, runId } : undefined);
    res.json(summary);
  });

  router.get('/v7/storage-health', (_req: Request, res: Response) => {
    const db = getDb();
    res.json(getSqliteStorageHealth(db));
  });

  router.get('/v7/membership-audit', (req: Request, res: Response) => {
    const db = getDb();
    const universeId = String(req.query.universeId || 'NIFTY_500').trim().toUpperCase();
    res.json(getMembershipAuditSummary(db, universeId));
  });

  router.get('/v7/alerts', (req: Request, res: Response) => {
    const db = getDb();
    const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 50)));
    const onlyUnacknowledged = req.query.unacknowledged === 'true';
    const alerts = listV7Alerts(db, { limit, onlyUnacknowledged });
    const outbox = listV7AlertOutbox(db, { limit });
    res.json({
      alerts,
      outbox,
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
    const label =
      typeof body.label === 'string' && body.label.trim() ? body.label.trim() : 'Custom V7 Parameters';
    const nextParams = (
      body.params && typeof body.params === 'object' ? body.params : body
    ) as Record<string, unknown>;
    const existing = getLatestV7Parameters(db).params;
    const validated = validateV7SetupParams(nextParams, existing);
    if (!validated.ok) {
      res.status(400).json({
        error: 'validation_error',
        message: validated.errors.join(' '),
        details: validated.errors,
      });
      return;
    }
    const current = saveV7Parameters(db, validated.params, label);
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
      targetPrice:
        body.targetPrice !== undefined && body.targetPrice !== null ? Number(body.targetPrice) : null,
      strategySetup: body.strategySetup,
      notes: body.notes ?? null,
      isSimulation: Boolean(body.isSimulation),
    });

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
