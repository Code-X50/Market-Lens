/**
 * MarketLens V5 — Automated Nifty 500 30-Minute Synchronization & Scanning Orchestrator.
 *
 * Operates autonomously without an open browser (24x7 ready):
 * - Dedicated AUTO_SCAN_UNIVERSE = 'NIFTY_500' (independent of browser UI universe selector).
 * - Mansfield RS benchmark remains NIFTY50 (^NSEI) fetched once per interval.
 * - Supports SCHEDULER_MODE = 'internal' | 'external' sharing this exact orchestration pipeline.
 * - Durable SQLite job_locks + deterministic idempotency keys prevent overlapping/duplicate runs.
 * - Respects NSE calendar (2025-2027 holidays + special sessions) and configurable publication delay.
 */
import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { getAutomationConfig, MARKET_CONFIG, type SchedulerMode } from '../config/market.ts';
import { getDb, getLatestIndicatorConfig, getLatestRankingConfig } from '../database/db.ts';
import {
  acquireJobLock,
  buildIntervalJobKey,
  getActiveJobLock,
  releaseJobLock,
  renewJobLock,
} from '../database/locks.ts';
import {
  ensureVerifiedNifty500Universe,
  getUniverseVerificationMeta,
  type UniverseVerificationMeta,
} from '../universe/universes.ts';
import {
  getIstNowAt,
  getLatestCompleted30mCandle,
  getMarketSessionStatus,
  getNextScheduled30mSync,
  isNseTradingDay,
} from './calendar.ts';
import { isScanRunning, startMarketScanJob } from './scanner.ts';
import { getSyncJob, isSyncRunning, startMarketSyncJob } from './sync.ts';
import { runV7LocalScan } from '../quant/v7/syncEngine.ts';

const GLOBAL_AUTO_LOCK_KEY = 'AUTO_30M_CYCLE_LOCK';

let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let lastTriggeredCandleStart: string | null = null;
let lastAttemptCounts = new Map<string, number>();
let cycleBusy = false;
let missedIntervalsCount = 0;
let startupReady = false;
let lastCycleMessage: string | null = null;
let lastHeartbeatAt: string | null = null;

export function markStartupReady(ready = true): void {
  startupReady = ready;
}

export function isStartupReady(): boolean {
  return startupReady;
}

export interface SchedulerStatus {
  running: boolean;
  enabled: boolean;
  mode: SchedulerMode;
  universe: string;
  cycleBusy: boolean;
  timeframe: string;
  settlementDelayMinutes: number;
  publicationDelaySeconds: number;
  lastTriggeredCandleStart: string | null;
  lastSyncAt: string | null;
  lastScanAt: string | null;
  lastPublishedSnapshotId: string | null;
  currentJobStatus: 'IDLE' | 'SYNCING' | 'SCANNING' | 'LOCKED';
  missedIntervalsCount: number;
  startupReady: boolean;
  lastHeartbeatAt: string | null;
  lastMessage: string | null;
  marketStatus: ReturnType<typeof getMarketSessionStatus>;
  nifty500Meta: UniverseVerificationMeta;
  nextScheduledSync: ReturnType<typeof getNextScheduled30mSync>;
}

export function isAutoScanEnabled(db: DatabaseSync): boolean {
  const cfg = getAutomationConfig();
  if (!cfg.enabled) return false;
  const auto30m = db
    .prepare(`SELECT value FROM app_settings WHERE key = 'auto_30m_sync'`)
    .get() as { value: string } | undefined;
  if (auto30m) return auto30m.value !== 'false';
  const autoLegacy = db
    .prepare(`SELECT value FROM app_settings WHERE key = 'auto_hourly_sync'`)
    .get() as { value: string } | undefined;
  return autoLegacy ? autoLegacy.value !== 'false' : true;
}

export function setAutoScanEnabled(db: DatabaseSync, enabled: boolean): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('auto_30m_sync', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(enabled ? 'true' : 'false', now);
}

export interface AutomatedCycleResult {
  skipped?: boolean;
  reason?: string;
  universeId?: string;
  idempotencyKey?: string;
  syncJobId?: string;
  scanJobId?: string;
  targetCandleStart?: string;
  candleSynced?: boolean;
  providerDelayed?: boolean;
}

/**
 * Shared orchestration service used by internal timer, external cron endpoint, and manual triggers.
 * Always targets `AUTOMATION_CONFIG.universe` (`NIFTY_500`) unless explicitly overridden by caller.
 */
export async function runAutomated30mCycle(options?: {
  db?: DatabaseSync;
  universeId?: string;
  syncMode?: 'FULL_MARKET' | 'OPTIMIZED';
  now?: Date;
  force?: boolean;
  skipSync?: boolean;
}): Promise<AutomatedCycleResult> {
  const db = options?.db ?? getDb();
  const cfg = getAutomationConfig();
  const now = options?.now ?? new Date();
  const ist = getIstNowAt(now);

  if (!options?.force && !isNseTradingDay(ist.date)) {
    return { skipped: true, reason: `${ist.date} is not an NSE trading session.` };
  }

  // Dedicated automation universe — completely decoupled from browser UI default_universe
  const universeId = (options?.universeId ?? cfg.universe ?? 'NIFTY_500').trim().toUpperCase();

  const includeShort =
    (
      db.prepare(`SELECT value FROM app_settings WHERE key = 'include_shortened_closing_candle'`).get() as
        | { value: string }
        | undefined
    )?.value !== 'false';

  const latestSlot = getLatestCompleted30mCandle(now, includeShort);
  const indCfg = getLatestIndicatorConfig(db);
  const rankCfg = getLatestRankingConfig(db);
  const configVersion = `i${indCfg.version}-r${rankCfg.version}-${MARKET_CONFIG.engineVersion}`;
  const idempotencyKey = buildIntervalJobKey({
    universeId,
    timeframe: '30m',
    sessionDate: latestSlot.sessionDate,
    candleStart: latestSlot.candleStart,
    configVersion,
  });

  // Check if an idempotent completed scan already exists for this exact interval & universe
  if (!options?.force) {
    const existingDone = db
      .prepare(
        `SELECT id FROM scan_jobs
         WHERE job_type = 'SCAN' AND idempotency_key = ? AND status = 'COMPLETED'
         LIMIT 1`
      )
      .get(idempotencyKey) as { id: string } | undefined;
    if (existingDone) {
      return {
        skipped: true,
        reason: `Interval ${latestSlot.candleStart} already completed for ${universeId}.`,
        universeId,
        idempotencyKey,
        scanJobId: existingDone.id,
        targetCandleStart: latestSlot.candleStart,
        candleSynced: true,
      };
    }
  }

  // Acquire durable persistent lock (survives concurrent internal + external triggers)
  const cycleJobId = `auto_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  if (cycleBusy || isSyncRunning()) {
    missedIntervalsCount++;
    return {
      skipped: true,
      reason: '30m sync/scan cycle already active in this process.',
      universeId,
      idempotencyKey,
      targetCandleStart: latestSlot.candleStart,
    };
  }

  const lockResult = acquireJobLock(db, {
    lockKey: GLOBAL_AUTO_LOCK_KEY,
    jobId: cycleJobId,
    leaseMs: cfg.lockLeaseMs,
    metadata: { universeId, idempotencyKey, targetCandleStart: latestSlot.candleStart },
  });

  if (!lockResult.acquired) {
    missedIntervalsCount++;
    return {
      skipped: true,
      reason: `Active durable job lock held by ${lockResult.existing.ownerId} (${lockResult.existing.jobId}).`,
      universeId,
      idempotencyKey,
      targetCandleStart: latestSlot.candleStart,
    };
  }

  const syncMode =
    options?.syncMode ??
    ((
      db.prepare(`SELECT value FROM app_settings WHERE key = 'sync_mode'`).get() as
        | { value: string }
        | undefined
    )?.value as 'FULL_MARKET' | 'OPTIMIZED' | undefined) ??
    'OPTIMIZED';

  cycleBusy = true;
  try {
    // Daily lightweight official Nifty 500 membership verification (safe retention on failure)
    if (universeId === 'NIFTY_500' && !options?.skipSync) {
      try {
        await ensureVerifiedNifty500Universe(db, { maxAgeHours: 24, timeoutMs: 10_000 });
      } catch {
        // Non-fatal: continue with last verified Nifty 500 membership
      }
    }

    let syncJobId: string | undefined;
    if (!options?.skipSync && cfg.syncBeforeScan) {
      const { job: syncJob } = await startMarketSyncJob(db, {
        universeId,
        syncMode,
        idempotencyKey: `${idempotencyKey}:SYNC`,
        lockKey: GLOBAL_AUTO_LOCK_KEY,
        lockJobId: cycleJobId,
        targetCandleStart: latestSlot.candleStart,
      });
      syncJobId = syncJob.id;

      // Wait for sync job completion (max 9 min guard) while renewing lock lease
      const started = Date.now();
      while (Date.now() - started < 540_000) {
        const current = getSyncJob(db, syncJob.id);
        if (!current || (current.status !== 'RUNNING' && current.status !== 'PENDING')) break;
        renewJobLock(db, GLOBAL_AUTO_LOCK_KEY, cycleJobId, cfg.lockLeaseMs);
        await new Promise((r) => setTimeout(r, 1000));
      }
    }

    const latestBench = db
      .prepare(
        `SELECT MAX(candle_start) as c FROM benchmark_market_candles WHERE symbol = 'NIFTY50' AND timeframe = '30m'`
      )
      .get() as { c: string | null } | undefined;

    const candleSynced = Boolean(latestBench?.c && latestBench.c >= latestSlot.candleStart);

    // Process B: Strictly local DB scan (0 external API calls)
    const scanJob = await startMarketScanJob(db, {
      universeId,
      idempotencyKey,
    });

    // Run MarketLens V7 deterministic multi-timeframe evaluation (0 external API calls)
    try {
      runV7LocalScan(db, {
        universeId,
        now,
        isCachedSnapshot: !candleSynced,
        isHistoricalHydration: false,
      });
    } catch (v7Err) {
      console.error('V7 post-sync evaluation error (non-fatal):', v7Err);
    }

    const nowIso = new Date().toISOString();
    if (scanJob.status === 'COMPLETED' || scanJob.status === 'INCOMPLETE') {
      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ('last_published_snapshot_id', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).run(scanJob.id, nowIso);
    }

    lastCycleMessage = candleSynced
      ? `Synced & scanned ${universeId} for completed 30m slot ${latestSlot.startTimeIst}-${latestSlot.endTimeIst} IST.`
      : `Scanned ${universeId} from local DB; upstream candle ${latestSlot.candleStart} delayed.`;

    return {
      universeId,
      idempotencyKey,
      syncJobId,
      scanJobId: scanJob.id,
      targetCandleStart: latestSlot.candleStart,
      candleSynced,
      providerDelayed: !candleSynced,
    };
  } finally {
    releaseJobLock(db, GLOBAL_AUTO_LOCK_KEY, cycleJobId);
    cycleBusy = false;
  }
}

/**
 * Evaluates a single scheduler tick (purely testable with injectable db/now).
 */
export async function runSchedulerTick(options?: {
  db?: DatabaseSync;
  now?: Date;
  skipSync?: boolean;
}): Promise<AutomatedCycleResult> {
  const db = options?.db ?? getDb();
  const cfg = getAutomationConfig();
  lastHeartbeatAt = new Date().toISOString();
  try {
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ('scheduler_last_heartbeat_at', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(lastHeartbeatAt, lastHeartbeatAt);
  } catch {
    // ignore
  }
  if (!isAutoScanEnabled(db)) {
    return { skipped: true, reason: 'Automatic 30m scan is disabled.' };
  }

  const now = options?.now ?? new Date();
  const ist = getIstNowAt(now);
  if (!isNseTradingDay(ist.date)) {
    return { skipped: true, reason: `${ist.date} is not an NSE trading day.` };
  }

  const includeShort =
    (
      db.prepare(`SELECT value FROM app_settings WHERE key = 'include_shortened_closing_candle'`).get() as
        | { value: string }
        | undefined
    )?.value !== 'false';

  const latestSlot = getLatestCompleted30mCandle(now, includeShort);
  const delayMs = cfg.publicationDelaySeconds * 1000;

  if (latestSlot.sessionDate !== ist.date) {
    return { skipped: true, reason: 'No completed 30m slot yet in current NSE session.' };
  }
  if (now.getTime() < latestSlot.endMs + delayMs) {
    return {
      skipped: true,
      reason: `Waiting for ${cfg.publicationDelaySeconds}s candle publication buffer after ${latestSlot.endTimeIst} IST.`,
    };
  }

  const persistedLast = (
    db.prepare(`SELECT value FROM app_settings WHERE key = 'last_scheduled_30m_candle'`).get() as
      | { value: string }
      | undefined
  )?.value;

  if (lastTriggeredCandleStart === latestSlot.candleStart || persistedLast === latestSlot.candleStart) {
    return {
      skipped: true,
      reason: `Completed 30m slot ${latestSlot.candleStart} already processed.`,
      targetCandleStart: latestSlot.candleStart,
      candleSynced: true,
    };
  }

  const attempts = (lastAttemptCounts.get(latestSlot.candleStart) ?? 0) + 1;
  lastAttemptCounts.set(latestSlot.candleStart, attempts);
  if (lastAttemptCounts.size > 32) {
    lastAttemptCounts = new Map([[latestSlot.candleStart, attempts]]);
  }

  const res = await runAutomated30mCycle({
    db,
    now,
    universeId: cfg.universe,
    skipSync: options?.skipSync,
  });

  if (res.skipped) return res;

  // Mark slot idempotently complete only when provider candle published or bounded retries exhausted
  if (res.candleSynced || attempts >= cfg.maxPublicationRetries) {
    lastTriggeredCandleStart = latestSlot.candleStart;
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ('last_scheduled_30m_candle', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(latestSlot.candleStart, new Date().toISOString());
  }

  return res;
}

/**
 * Starts the autonomous server-side NSE 30m Nifty 500 scheduler (checks every 60s).
 * Respects SCHEDULER_MODE: runs internal timer in 'internal' mode; in 'external' mode,
 * does not start an internal loop and relies on authenticated POST /api/jobs/30m-scan calls.
 */
export function start30mScheduler(): void {
  const cfg = getAutomationConfig();
  if (cfg.schedulerMode === 'external') {
    console.log(
      `MarketLens V5 Scheduler: SCHEDULER_MODE=external (internal timer disabled; awaiting POST /api/jobs/30m-scan for ${cfg.universe}).`
    );
    return;
  }
  if (schedulerTimer) return;

  console.log(
    `MarketLens V5 Scheduler: SCHEDULER_MODE=internal started for ${cfg.universe} (30m, publication delay ${cfg.publicationDelaySeconds}s).`
  );

  schedulerTimer = setInterval(() => {
    void runSchedulerTick().catch((err) => {
      console.error('Background 30m scheduler tick error:', err);
    });
  }, 60_000);

  if (typeof schedulerTimer.unref === 'function') {
    schedulerTimer.unref();
  }
}

export function stop30mScheduler(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

export function resetSchedulerRuntimeStateForTests(): void {
  lastTriggeredCandleStart = null;
  lastAttemptCounts.clear();
  cycleBusy = false;
  missedIntervalsCount = 0;
  lastCycleMessage = null;
}

export function getSchedulerStatus(dbOverride?: DatabaseSync): SchedulerStatus {
  const db = dbOverride ?? getDb();
  const cfg = getAutomationConfig();
  const includeShort =
    (
      db.prepare(`SELECT value FROM app_settings WHERE key = 'include_shortened_closing_candle'`).get() as
        | { value: string }
        | undefined
    )?.value !== 'false';

  const latestSync = db
    .prepare(
      `SELECT completed_at, started_at FROM scan_jobs
       WHERE job_type = 'SYNC' AND timeframe = '30m'
       ORDER BY started_at DESC LIMIT 1`
    )
    .get() as { completed_at: string | null; started_at: string } | undefined;

  const latestScan = db
    .prepare(
      `SELECT id, completed_at, started_at FROM scan_jobs
       WHERE job_type = 'SCAN' AND timeframe = '30m' AND status IN ('COMPLETED', 'INCOMPLETE')
       ORDER BY started_at DESC LIMIT 1`
    )
    .get() as { id: string; completed_at: string | null; started_at: string } | undefined;

  const activeLock = getActiveJobLock(db, GLOBAL_AUTO_LOCK_KEY);
  const currentJobStatus: SchedulerStatus['currentJobStatus'] = isSyncRunning()
    ? 'SYNCING'
    : isScanRunning()
      ? 'SCANNING'
      : activeLock || cycleBusy
        ? 'LOCKED'
        : 'IDLE';

  const persistedLast = (
    db.prepare(`SELECT value FROM app_settings WHERE key = 'last_scheduled_30m_candle'`).get() as
      | { value: string }
      | undefined
  )?.value ?? lastTriggeredCandleStart;

  const persistedHeartbeat = (
    db.prepare(`SELECT value FROM app_settings WHERE key = 'scheduler_last_heartbeat_at'`).get() as
      | { value: string }
      | undefined
  )?.value ?? lastHeartbeatAt;

  return {
    running: schedulerTimer !== null,
    enabled: isAutoScanEnabled(db),
    mode: cfg.schedulerMode,
    universe: cfg.universe,
    cycleBusy: cycleBusy || Boolean(activeLock),
    timeframe: MARKET_CONFIG.timeframe,
    settlementDelayMinutes: Math.round(cfg.publicationDelaySeconds / 60),
    publicationDelaySeconds: cfg.publicationDelaySeconds,
    lastTriggeredCandleStart: persistedLast,
    lastSyncAt: latestSync?.completed_at ?? latestSync?.started_at ?? null,
    lastScanAt: latestScan?.completed_at ?? latestScan?.started_at ?? null,
    lastPublishedSnapshotId: latestScan?.id ?? null,
    currentJobStatus,
    missedIntervalsCount,
    startupReady,
    lastHeartbeatAt: persistedHeartbeat,
    lastMessage: lastCycleMessage,
    marketStatus: getMarketSessionStatus(),
    nifty500Meta: getUniverseVerificationMeta(db, cfg.universe, 24),
    nextScheduledSync: getNextScheduled30mSync(
      new Date(),
      cfg.publicationDelaySeconds,
      includeShort
    ),
  };
}

// Backwards-compatible aliases
export const runAutomatedHourlyCycle = runAutomated30mCycle;
export const startHourlyScheduler = start30mScheduler;
export const stopHourlyScheduler = stop30mScheduler;
