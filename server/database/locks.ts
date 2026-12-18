/**
 * Persistent SQLite Job Locks & Deterministic Idempotency Keys for MarketLens V5.
 * Ensures concurrent internal timers, external cron triggers, or container restarts
 * can never run overlapping sync/scan cycles for the same universe & 30m interval.
 */
import os from 'node:os';
import type { DatabaseSync } from 'node:sqlite';

export interface ActiveJobLock {
  lockKey: string;
  jobId: string;
  ownerId: string;
  acquiredAt: string;
  heartbeatAt: string;
  leaseExpiresAt: string;
  metadata: Record<string, unknown> | null;
}

const PROCESS_OWNER_ID = `${os.hostname()}:${process.pid}`;

export function getProcessOwnerId(): string {
  return PROCESS_OWNER_ID;
}

/**
 * Deterministic idempotency key for a 30m sync+scan interval.
 * Format: <UNIVERSE>:<TIMEFRAME>:<SESSION_DATE>:<CANDLE_START>:<CONFIG_VERSION>
 */
export function buildIntervalJobKey(params: {
  universeId: string;
  timeframe: string;
  sessionDate: string;
  candleStart: string;
  configVersion: string | number;
}): string {
  return [
    params.universeId.trim().toUpperCase(),
    params.timeframe.trim().toLowerCase(),
    params.sessionDate.trim(),
    params.candleStart.trim(),
    String(params.configVersion),
  ].join(':');
}

export function cleanupExpiredLocks(db: DatabaseSync, nowMs = Date.now()): number {
  const nowIso = new Date(nowMs).toISOString();
  const res = db
    .prepare(`DELETE FROM job_locks WHERE lease_expires_at <= ?`)
    .run(nowIso);
  return Number(res.changes ?? 0);
}

export function getActiveJobLock(
  db: DatabaseSync,
  lockKey: string,
  nowMs = Date.now()
): ActiveJobLock | null {
  const nowIso = new Date(nowMs).toISOString();
  const row = db
    .prepare(
      `SELECT lock_key, job_id, owner_id, acquired_at, heartbeat_at, lease_expires_at, metadata_json
       FROM job_locks
       WHERE lock_key = ? AND lease_expires_at > ?
       LIMIT 1`
    )
    .get(lockKey, nowIso) as
    | {
        lock_key: string;
        job_id: string;
        owner_id: string;
        acquired_at: string;
        heartbeat_at: string;
        lease_expires_at: string;
        metadata_json: string | null;
      }
    | undefined;

  if (!row) return null;
  let metadata: Record<string, unknown> | null = null;
  if (row.metadata_json) {
    try {
      metadata = JSON.parse(row.metadata_json) as Record<string, unknown>;
    } catch {
      metadata = null;
    }
  }
  return {
    lockKey: row.lock_key,
    jobId: row.job_id,
    ownerId: row.owner_id,
    acquiredAt: row.acquired_at,
    heartbeatAt: row.heartbeat_at,
    leaseExpiresAt: row.lease_expires_at,
    metadata,
  };
}

/**
 * Atomically acquires a durable lease lock. Returns `{ acquired: true }` if acquired,
 * or `{ acquired: false, existing }` if another live holder owns the lock.
 */
export function acquireJobLock(
  db: DatabaseSync,
  params: {
    lockKey: string;
    jobId: string;
    leaseMs?: number;
    ownerId?: string;
    metadata?: Record<string, unknown>;
    nowMs?: number;
  }
): { acquired: true; lock: ActiveJobLock } | { acquired: false; existing: ActiveJobLock } {
  const nowMs = params.nowMs ?? Date.now();
  const leaseMs = Math.max(5_000, params.leaseMs ?? 12 * 60 * 1000);
  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(nowMs + leaseMs).toISOString();
  const ownerId = params.ownerId ?? PROCESS_OWNER_ID;
  const metadataJson = params.metadata ? JSON.stringify(params.metadata) : null;

  db.exec('BEGIN IMMEDIATE');
  try {
    // Evict expired lock for this key if present
    db.prepare(`DELETE FROM job_locks WHERE lock_key = ? AND lease_expires_at <= ?`).run(
      params.lockKey,
      nowIso
    );

    const existing = db
      .prepare(
        `SELECT lock_key, job_id, owner_id, acquired_at, heartbeat_at, lease_expires_at, metadata_json
         FROM job_locks WHERE lock_key = ? LIMIT 1`
      )
      .get(params.lockKey) as
      | {
          lock_key: string;
          job_id: string;
          owner_id: string;
          acquired_at: string;
          heartbeat_at: string;
          lease_expires_at: string;
          metadata_json: string | null;
        }
      | undefined;

    if (existing) {
      db.exec('COMMIT');
      return {
        acquired: false,
        existing: {
          lockKey: existing.lock_key,
          jobId: existing.job_id,
          ownerId: existing.owner_id,
          acquiredAt: existing.acquired_at,
          heartbeatAt: existing.heartbeat_at,
          leaseExpiresAt: existing.lease_expires_at,
          metadata: existing.metadata_json ? JSON.parse(existing.metadata_json) : null,
        },
      };
    }

    db.prepare(
      `INSERT INTO job_locks (lock_key, job_id, owner_id, acquired_at, heartbeat_at, lease_expires_at, metadata_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(params.lockKey, params.jobId, ownerId, nowIso, nowIso, expiresIso, metadataJson);

    db.exec('COMMIT');
    return {
      acquired: true,
      lock: {
        lockKey: params.lockKey,
        jobId: params.jobId,
        ownerId,
        acquiredAt: nowIso,
        heartbeatAt: nowIso,
        leaseExpiresAt: expiresIso,
        metadata: params.metadata ?? null,
      },
    };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function renewJobLock(
  db: DatabaseSync,
  lockKey: string,
  jobId: string,
  leaseMs = 12 * 60 * 1000,
  nowMs = Date.now()
): boolean {
  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(nowMs + Math.max(5_000, leaseMs)).toISOString();
  const res = db
    .prepare(
      `UPDATE job_locks
       SET heartbeat_at = ?, lease_expires_at = ?
       WHERE lock_key = ? AND job_id = ?`
    )
    .run(nowIso, expiresIso, lockKey, jobId);
  return Number(res.changes ?? 0) > 0;
}

export function releaseJobLock(db: DatabaseSync, lockKey: string, jobId?: string): boolean {
  const res = jobId
    ? db.prepare(`DELETE FROM job_locks WHERE lock_key = ? AND job_id = ?`).run(lockKey, jobId)
    : db.prepare(`DELETE FROM job_locks WHERE lock_key = ?`).run(lockKey);
  return Number(res.changes ?? 0) > 0;
}

export function releaseAllLocksForOwner(db: DatabaseSync, ownerId = PROCESS_OWNER_ID): number {
  const res = db.prepare(`DELETE FROM job_locks WHERE owner_id = ?`).run(ownerId);
  return Number(res.changes ?? 0);
}
