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
import { getDb } from '../database/db.ts';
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
import { isScanRunning } from './scanner.ts';
import { isSyncRunning } from './sync.ts';
import { getLatestV7Parameters } from '../quant/v7/persistence.ts';
import { getAdjustmentMode, isV7SyncRunning, runV7LocalScan, runV7SyncAndScan } from '../quant/v7/syncEngine.ts';

const GLOBAL_AUTO_LOCK_KEY = 'AUTO_30M_CYCLE_LOCK';
const DEFAULT_SCHEDULER_WORKER_ID = 'marketlens-scheduler-primary';

let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let lastTriggeredCandleStart: string | null = null;
let lastAttemptCounts = new Map<string, number>();
let cycleBusy = false;
let missedIntervalsCount = 0;
let startupReady = false;
let lastCycleMessage: string | null = null;
let lastHeartbeatAt: string | null = null;

export interface SchedulerHeartbeatRecord {
  workerId: string;
  lastHeartbeatAt: string;
  lastCycleStartedAt: string | null;
  lastCycleCompletedAt: string | null;
  lastSuccessAt: string | null;
  nextDueAt: string | null;
  backlogCount: number;
  lastStatus: string;
  lastError: string | null;
  details: Record<string, unknown> | null;
}

export function getSchedulerBacklogCount(db: DatabaseSync): number {
  try {
    const row = db
      .prepare(
        `SELECT COUNT(*) as c
         FROM v7_scan_work_items w
         JOIN v7_scan_runs r ON r.run_id = w.run_id
         WHERE r.status IN ('PENDING', 'RUNNING', 'PARTIAL')
           AND w.state IN ('PENDING', 'AWAITING_DATA', 'RETRY_SCHEDULED', 'RETRY_DUE')`
      )
      .get() as { c: number } | undefined;
    return Number(row?.c ?? 0);
  } catch {
    return 0;
  }
}

export function recordSchedulerHeartbeat(
  db: DatabaseSync,
  update: {
    workerId?: string;
    nowIso?: string;
    lastCycleStartedAt?: string | null;
    lastCycleCompletedAt?: string | null;
    lastSuccessAt?: string | null;
    nextDueAt?: string | null;
    backlogCount?: number;
    lastStatus: string;
    lastError?: string | null;
    details?: Record<string, unknown> | null;
  }
): SchedulerHeartbeatRecord {
  const workerId = update.workerId ?? DEFAULT_SCHEDULER_WORKER_ID;
  const nowIso = update.nowIso ?? new Date().toISOString();
  const backlogCount = update.backlogCount ?? getSchedulerBacklogCount(db);
  const detailsJson = update.details ? JSON.stringify(update.details) : null;

  try {
    db.prepare(`
      INSERT INTO v7_scheduler_heartbeats (
        worker_id, last_heartbeat_at, last_cycle_started_at, last_cycle_completed_at,
        last_success_at, next_due_at, backlog_count, last_status, last_error, details_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(worker_id) DO UPDATE SET
        last_heartbeat_at = excluded.last_heartbeat_at,
        last_cycle_started_at = COALESCE(excluded.last_cycle_started_at, v7_scheduler_heartbeats.last_cycle_started_at),
        last_cycle_completed_at = COALESCE(excluded.last_cycle_completed_at, v7_scheduler_heartbeats.last_cycle_completed_at),
        last_success_at = COALESCE(excluded.last_success_at, v7_scheduler_heartbeats.last_success_at),
        next_due_at = COALESCE(excluded.next_due_at, v7_scheduler_heartbeats.next_due_at),
        backlog_count = excluded.backlog_count,
        last_status = excluded.last_status,
        last_error = excluded.last_error,
        details_json = COALESCE(excluded.details_json, v7_scheduler_heartbeats.details_json)
    `).run(
      workerId,
      nowIso,
      update.lastCycleStartedAt ?? null,
      update.lastCycleCompletedAt ?? null,
      update.lastSuccessAt ?? null,
      update.nextDueAt ?? null,
      backlogCount,
      update.lastStatus,
      update.lastError ?? null,
      detailsJson
    );
  } catch {
    // Non-fatal if table does not exist in legacy test harness
  }

  return getLatestSchedulerHeartbeat(db, workerId) ?? {
    workerId,
    lastHeartbeatAt: nowIso,
    lastCycleStartedAt: update.lastCycleStartedAt ?? null,
    lastCycleCompletedAt: update.lastCycleCompletedAt ?? null,
    lastSuccessAt: update.lastSuccessAt ?? null,
    nextDueAt: update.nextDueAt ?? null,
    backlogCount,
    lastStatus: update.lastStatus,
    lastError: update.lastError ?? null,
    details: update.details ?? null,
  };
}

export function getLatestSchedulerHeartbeat(
  db: DatabaseSync,
  workerId = DEFAULT_SCHEDULER_WORKER_ID
): SchedulerHeartbeatRecord | null {
  try {
    const row = db
      .prepare(`SELECT * FROM v7_scheduler_heartbeats WHERE worker_id = ?`)
      .get(workerId) as Record<string, unknown> | undefined;
    if (!row) return null;
    let details: Record<string, unknown> | null = null;
    if (typeof row.details_json === 'string' && row.details_json) {
      try {
        details = JSON.parse(row.details_json) as Record<string, unknown>;
      } catch {
        details = null;
      }
    }
    return {
      workerId: String(row.worker_id),
      lastHeartbeatAt: String(row.last_heartbeat_at),
      lastCycleStartedAt: row.last_cycle_started_at ? String(row.last_cycle_started_at) : null,
      lastCycleCompletedAt: row.last_cycle_completed_at ? String(row.last_cycle_completed_at) : null,
      lastSuccessAt: row.last_success_at ? String(row.last_success_at) : null,
      nextDueAt: row.next_due_at ? String(row.next_due_at) : null,
      backlogCount: Number(row.backlog_count ?? 0),
      lastStatus: String(row.last_status),
      lastError: row.last_error ? String(row.last_error) : null,
      details,
    };
  } catch {
    return null;
  }
}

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
  backlogCount: number;
  heartbeat: SchedulerHeartbeatRecord | null;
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
  v7RunId?: string;
  reusedV7RunId?: string;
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
  skipMembershipRefresh?: boolean;
  skipBenchmarks?: boolean;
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
  if (!options?.force && (!isAutoScanEnabled(db) || latestSlot.sessionDate !== ist.date ||
      now.getTime() < latestSlot.endMs + cfg.publicationDelaySeconds * 1000)) {
    return { skipped: true, reason: 'Automation disabled or waiting for candle publication.' };
  }
  const version = getLatestV7Parameters(db).version;
  const adjustment = getAdjustmentMode(db);
  const configVersion = `v7-${version}-${adjustment}`;
  const idempotencyKey = buildIntervalJobKey({
    universeId,
    timeframe: '30m',
    sessionDate: latestSlot.sessionDate,
    candleStart: latestSlot.candleStart,
    configVersion,
  });

  // An interrupted publication, failed attempt or old configuration is never a completed slot.
  if (!options?.force) {
    const existingV7Done = db.prepare(
      `SELECT r.run_id FROM v7_published_snapshots p
       JOIN v7_scan_runs r ON r.run_id = p.published_run_id
       WHERE p.universe_id = ? AND p.target_candle = ? AND p.config_version = ?
         AND p.adjustment_mode = ? AND p.total_symbols > 0 AND r.is_complete_snapshot = 1
         AND r.status = 'COMPLETED' AND r.mode IN ('SCHEDULED_30M','SYNC_AND_SCAN')`
    ).get(universeId, latestSlot.candleStart, version, adjustment) as { run_id: string } | undefined;
    if (existingV7Done) {
      return {
        skipped: true,
        reason: `V7 interval ${latestSlot.candleStart} already completed for ${universeId}.`,
        universeId,
        idempotencyKey,
        v7RunId: existingV7Done.run_id,
        reusedV7RunId: existingV7Done.run_id,
        targetCandleStart: latestSlot.candleStart,
        candleSynced: true,
      };
    }
  }

  // Acquire durable persistent lock (survives concurrent internal + external triggers)
  const cycleJobId = `auto_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  if (cycleBusy || isV7SyncRunning()) {
    missedIntervalsCount++;
    const activeV7InProc = db
      .prepare(
        `SELECT run_id FROM v7_scan_runs
         WHERE universe_id = ? AND status IN ('PENDING', 'RUNNING')
         ORDER BY started_at DESC LIMIT 1`
      )
      .get(universeId) as { run_id: string } | undefined;
    return {
      skipped: true,
      reason: 'V7 30m sync/scan cycle already active in this process.',
      universeId,
      idempotencyKey,
      reusedV7RunId: activeV7InProc?.run_id,
      targetCandleStart: latestSlot.candleStart,
    };
  }

  // Coordinate with any already-running durable V7 run for this universe so manual + scheduled runs never collide
  try {
    const activeV7 = db
      .prepare(
        `SELECT run_id FROM v7_scan_runs
         WHERE universe_id = ? AND status = 'RUNNING'
         ORDER BY started_at DESC LIMIT 1`
      )
      .get(universeId) as { run_id: string } | undefined;
    if (activeV7) {
      missedIntervalsCount++;
      recordSchedulerHeartbeat(db, {
        nextDueAt: getNextScheduled30mSync(now, cfg.publicationDelaySeconds, includeShort).scheduledAt,
        lastStatus: 'DEFERRED_ACTIVE_V7_RUN',
        lastError: null,
        details: { universeId, reusedV7RunId: activeV7.run_id },
      });
      return {
        skipped: true,
        reason: `Active durable V7 run ${activeV7.run_id} already in progress for ${universeId}.`,
        universeId,
        idempotencyKey,
        reusedV7RunId: activeV7.run_id,
        targetCandleStart: latestSlot.candleStart,
      };
    }
  } catch {
    // ignore if table absent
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

  const cycleStartedIso = new Date().toISOString();
  recordSchedulerHeartbeat(db, {
    nowIso: cycleStartedIso,
    lastCycleStartedAt: cycleStartedIso,
    nextDueAt: getNextScheduled30mSync(now, cfg.publicationDelaySeconds, includeShort).scheduledAt,
    lastStatus: 'RUNNING',
    lastError: null,
    details: { universeId, targetCandleStart: latestSlot.candleStart, idempotencyKey },
  });

  cycleBusy = true;
  const renewTimer = setInterval(() => {
    renewJobLock(db, GLOBAL_AUTO_LOCK_KEY, cycleJobId, cfg.lockLeaseMs);
  }, Math.floor(cfg.lockLeaseMs / 3));
  renewTimer.unref();
  try {
    // Daily lightweight official Nifty 500 membership verification (safe retention on failure)
    if (universeId === 'NIFTY_500' && !options?.skipSync && !options?.skipMembershipRefresh) {
      try {
        await ensureVerifiedNifty500Universe(db, { maxAgeHours: 24, timeoutMs: 10_000 });
      } catch {
        // Non-fatal: continue with last verified Nifty 500 membership
      }
    }

    // Unified MarketLens V7 deterministic multi-timeframe pipeline (single pass — zero legacy double-download!)
    let v7RunId: string | undefined;
    let v7CompletedCleanly = false;
    let v7ErrorDetail: string | null = null;

    if (!options?.skipSync) {
      renewJobLock(db, GLOBAL_AUTO_LOCK_KEY, cycleJobId, cfg.lockLeaseMs);
      const interrupted = db.prepare(
        `SELECT run_id FROM v7_scan_runs WHERE mode = 'SCHEDULED_30M'
         AND status = 'PARTIAL' AND universe_id = ? AND target_candle = ?
         AND config_version = ? AND adjustment_mode = ?
         ORDER BY started_at DESC LIMIT 1`
      ).get(universeId, latestSlot.candleStart, version, adjustment);
      const v7Sync = await runV7SyncAndScan(db, {
        universeId,
        resumeRunId: interrupted ? String(interrupted.run_id) : undefined,
        mode: 'SCHEDULED_30M',
        targetCandle: latestSlot.candleStart,
        skipBenchmarks: options?.skipBenchmarks,
        now,
      });
      v7RunId = v7Sync.runId;
      // Success requires actual V7 completion for the finalized slot (NEVER NIFTY50 candle alone!)
      v7CompletedCleanly =
        v7Sync.isCompleteSnapshot &&
        v7Sync.progress.status === 'COMPLETED' &&
        v7Sync.progress.intraday30mFailed === 0 &&
        v7Sync.progress.terminalErrorCount === 0 &&
        Boolean(db.prepare(
          'SELECT 1 FROM v7_published_snapshots WHERE universe_id = ? AND published_run_id = ?'
        ).get(universeId, v7RunId));
      if (!v7CompletedCleanly) {
        v7ErrorDetail =
          v7Sync.progress.message ||
          `V7 scheduled run finished ${v7Sync.progress.status} (30mFailed=${v7Sync.progress.intraday30mFailed}, terminalErrors=${v7Sync.progress.terminalErrorCount}).`;
      }
    } else {
      const localRes = runV7LocalScan(db, {
        universeId,
        now,
        isCachedSnapshot: true,
        isHistoricalHydration: false,
      });
      v7RunId = localRes.scanId;
      v7CompletedCleanly = localRes.triggerEligibleCount > 0;
    }

    const nowIso = new Date().toISOString();
    if (v7CompletedCleanly && v7RunId) {
      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ('last_published_snapshot_id', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).run(v7RunId, nowIso);
    }

    lastCycleMessage = v7CompletedCleanly
      ? `Completed V7 scheduled sync & scan for ${universeId} (${latestSlot.startTimeIst}-${latestSlot.endTimeIst} IST, run ${v7RunId}).`
      : `V7 scheduled scan for ${universeId} did not cleanly certify ${latestSlot.candleStart}: ${v7ErrorDetail ?? 'provider delayed or incomplete'}`;

    recordSchedulerHeartbeat(db, {
      nowIso,
      lastCycleCompletedAt: nowIso,
      lastSuccessAt: v7CompletedCleanly ? nowIso : null,
      nextDueAt: getNextScheduled30mSync(now, cfg.publicationDelaySeconds, includeShort).scheduledAt,
      lastStatus: v7CompletedCleanly ? 'COMPLETED' : 'COMPLETED_DELAYED',
      lastError: v7ErrorDetail,
      details: { universeId, v7RunId, candleSynced: v7CompletedCleanly, targetCandle: latestSlot.candleStart },
    });

    return {
      universeId,
      idempotencyKey,
      v7RunId,
      targetCandleStart: latestSlot.candleStart,
      candleSynced: v7CompletedCleanly,
      providerDelayed: !v7CompletedCleanly,
    };
  } catch (err) {
    const errIso = new Date().toISOString();
    recordSchedulerHeartbeat(db, {
      nowIso: errIso,
      lastCycleCompletedAt: errIso,
      lastStatus: 'ERROR',
      lastError: err instanceof Error ? err.message : 'Automated 30m cycle failed',
      details: { universeId, idempotencyKey },
    });
    throw err;
  } finally {
    clearInterval(renewTimer);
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
  const nowForTick = options?.now ?? new Date();
  const includeShortTick =
    (
      db.prepare(`SELECT value FROM app_settings WHERE key = 'include_shortened_closing_candle'`).get() as
        | { value: string }
        | undefined
    )?.value !== 'false';
  const nextDueTick = getNextScheduled30mSync(nowForTick, cfg.publicationDelaySeconds, includeShortTick).scheduledAt;
  try {
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ('scheduler_last_heartbeat_at', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(lastHeartbeatAt, lastHeartbeatAt);
  } catch {
    // ignore
  }
  recordSchedulerHeartbeat(db, {
    nowIso: lastHeartbeatAt,
    nextDueAt: nextDueTick,
    lastStatus: cycleBusy || isV7SyncRunning() ? 'RUNNING' : isAutoScanEnabled(db) ? 'IDLE_HEARTBEAT' : 'DISABLED',
    lastError: null,
  });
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

  const attemptKey = `${cfg.universe}:${latestSlot.candleStart}:${getLatestV7Parameters(db).version}:${getAdjustmentMode(db)}`;
  if ((lastAttemptCounts.get(attemptKey) ?? 0) >= cfg.maxPublicationRetries) {
    return {
      skipped: true,
      reason: 'Publication retries exhausted for this 30m slot.',
      targetCandleStart: latestSlot.candleStart,
      candleSynced: false,
      providerDelayed: true,
    };
  }

  const res = await runAutomated30mCycle({
    db,
    now,
    universeId: cfg.universe,
    skipSync: options?.skipSync,
  });

  if (res.skipped && !res.candleSynced) return res;

  if (!res.candleSynced) {
    if (lastAttemptCounts.size > 32) lastAttemptCounts.clear();
    lastAttemptCounts.set(attemptKey, (lastAttemptCounts.get(attemptKey) ?? 0) + 1);
  } else if (lastTriggeredCandleStart !== latestSlot.candleStart) {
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
      `MarketLens V7.2 Scheduler: SCHEDULER_MODE=external (internal timer disabled; awaiting POST /api/jobs/30m-scan for ${cfg.universe}).`
    );
    return;
  }
  if (schedulerTimer) return;

  console.log(
    `MarketLens V7.2 Scheduler: SCHEDULER_MODE=internal started for ${cfg.universe} (30m, publication delay ${cfg.publicationDelaySeconds}s).`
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

  let latestPublishedV7: { run_id: string; published_at: string } | undefined;
  try {
    latestPublishedV7 = db
      .prepare(
        `SELECT published_run_id AS run_id, published_at FROM v7_published_snapshots
         WHERE universe_id = ?`
      )
      .get(cfg.universe) as { run_id: string; published_at: string } | undefined;
  } catch {
    latestPublishedV7 = undefined;
  }

  const latestV7Run = db
    .prepare(
      `SELECT run_id, completed_at, started_at FROM v7_scan_runs
       WHERE universe_id = ? AND is_complete_snapshot = 1 AND status IN ('COMPLETED', 'COMPLETED_WITH_ERRORS')
       ORDER BY completed_at DESC LIMIT 1`
    )
    .get(cfg.universe) as { run_id: string; completed_at: string | null; started_at: string } | undefined;

  const latestLegacyScan =
    !latestPublishedV7 && !latestV7Run
      ? (db
          .prepare(
            `SELECT id, completed_at, started_at FROM scan_jobs
             WHERE job_type = 'SCAN' AND status = 'COMPLETED'
             ORDER BY completed_at DESC LIMIT 1`
          )
          .get() as { id: string; completed_at: string | null; started_at: string } | undefined)
      : undefined;

  const activeLock = getActiveJobLock(db, GLOBAL_AUTO_LOCK_KEY);
  const currentJobStatus: SchedulerStatus['currentJobStatus'] =
    isV7SyncRunning() || isSyncRunning()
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

  const heartbeat = getLatestSchedulerHeartbeat(db);
  const backlogCount = getSchedulerBacklogCount(db);
  const persistedHeartbeat =
    heartbeat?.lastHeartbeatAt ??
    (
      db.prepare(`SELECT value FROM app_settings WHERE key = 'scheduler_last_heartbeat_at'`).get() as
        | { value: string }
        | undefined
    )?.value ??
    lastHeartbeatAt;

  return {
    running: schedulerTimer !== null,
    enabled: isAutoScanEnabled(db),
    mode: cfg.schedulerMode,
    universe: cfg.universe,
    cycleBusy: cycleBusy || Boolean(activeLock) || isV7SyncRunning(),
    timeframe: MARKET_CONFIG.timeframe,
    settlementDelayMinutes: Math.round(cfg.publicationDelaySeconds / 60),
    publicationDelaySeconds: cfg.publicationDelaySeconds,
    lastTriggeredCandleStart: persistedLast,
    lastSyncAt: latestV7Run?.completed_at ?? latestV7Run?.started_at ?? latestPublishedV7?.published_at ?? latestLegacyScan?.completed_at ?? null,
    lastScanAt: latestPublishedV7?.published_at ?? latestV7Run?.completed_at ?? latestV7Run?.started_at ?? latestLegacyScan?.completed_at ?? null,
    lastPublishedSnapshotId: latestPublishedV7?.run_id ?? latestV7Run?.run_id ?? latestLegacyScan?.id ?? null,
    currentJobStatus,
    missedIntervalsCount,
    startupReady,
    lastHeartbeatAt: persistedHeartbeat,
    backlogCount,
    heartbeat,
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
