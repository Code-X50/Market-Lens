/**
 * MarketLens V7.1 — Explicit Storage Backend Resolution & Fail-Closed Diagnostics.
 *
 * Enforces:
 *  - Explicit `DB_BACKEND=sqlite|postgres` selection (default `sqlite` for local development)
 *  - Fail-closed if a PostgreSQL URL is mistakenly passed to `SQLITE_PATH`
 *  - Fail-closed if `DB_BACKEND=postgres` without a valid `DATABASE_URL` (NEVER silently falls back to empty DB)
 *  - Zero credential leakage in health diagnostics, logs, or API payloads
 */

import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isLiveEntryDeliveryEnabled } from '../quant/v7/config.ts';
import { checkPgHealth, isPostgresUrl, redactPostgresUrl } from './pg.ts';

export type StorageBackendKind = 'sqlite' | 'postgres';

export interface ResolvedStorageConfig {
  backend: StorageBackendKind;
  sqlitePath: string | null;
  postgresUrlRedacted: string | null;
  hasPostgresUrl: boolean;
  isEphemeralWarning: boolean;
  warnings: string[];
}

export function resolveStorageConfig(env: NodeJS.ProcessEnv = process.env): ResolvedStorageConfig {
  const rawBackend = (env.DB_BACKEND ?? '').trim().toLowerCase();
  const rawSqlitePath = (env.SQLITE_PATH ?? '').trim();
  const rawDatabaseUrl = (env.DATABASE_URL ?? '').trim();

  // Fail closed if someone placed a Postgres URL into SQLITE_PATH
  if (isPostgresUrl(rawSqlitePath)) {
    throw new Error(
      'Invalid storage configuration: SQLITE_PATH contains a PostgreSQL connection URL. ' +
        'Set DB_BACKEND=postgres and DATABASE_URL instead so MarketLens never opens an accidental empty SQLite file.'
    );
  }

  let backend: StorageBackendKind;
  if (rawBackend === 'postgres' || rawBackend === 'postgresql') {
    backend = 'postgres';
  } else if (rawBackend === '' || rawBackend === 'sqlite') {
    backend = 'sqlite';
  } else {
    throw new Error(
      `Unsupported DB_BACKEND="${rawBackend}". Supported values are "sqlite" and "postgres".`
    );
  }

  if (backend === 'postgres' && !isPostgresUrl(rawDatabaseUrl)) {
    throw new Error(
      'DB_BACKEND=postgres requires a valid DATABASE_URL (postgres:// or postgresql://). ' +
        'Refusing to fall back to an empty SQLite database.'
    );
  }

  const sqlitePath = backend === 'sqlite' ? path.resolve(rawSqlitePath || './data/marketlens.db') : null;
  const warnings: string[] = [];
  let isEphemeralWarning = false;

  if (backend === 'sqlite') {
    if (env.VERCEL || env.AWS_LAMBDA_FUNCTION_NAME || env.RENDER || env.RAILWAY_ENVIRONMENT) {
      isEphemeralWarning = true;
      warnings.push(
        'SQLite is active on a cloud/container runtime whose local filesystem may be ephemeral across redeploys. ' +
          'Configure persistent PostgreSQL (DB_BACKEND=postgres + DATABASE_URL) for production durability.'
      );
    }
    if (sqlitePath && /^\/tmp(\/|$)/.test(sqlitePath)) {
      isEphemeralWarning = true;
      warnings.push('SQLITE_PATH points to /tmp, which does not survive machine restarts.');
    }
  }

  return {
    backend,
    sqlitePath,
    postgresUrlRedacted: redactPostgresUrl(rawDatabaseUrl),
    hasPostgresUrl: isPostgresUrl(rawDatabaseUrl),
    isEphemeralWarning,
    warnings,
  };
}

export interface StorageHealthReport {
  backend: StorageBackendKind;
  status: 'HEALTHY' | 'DEGRADED' | 'MISCONFIGURED';
  persistenceVerified: boolean;
  schemaVersion: number;
  sqliteFilePath: string | null;
  sqliteFileBytes: number | null;
  sqliteJournalMode: string | null;
  postgresConfigured: boolean;
  postgresUrlRedacted: string | null;
  postgresConnected: boolean | null;
  liveEntryDeliveryEnabled: boolean;
  warnings: string[];
  checkedAt: string;
}

export function getSqliteStorageHealth(db: DatabaseSync): StorageHealthReport {
  const checkedAt = new Date().toISOString();
  let config: ResolvedStorageConfig;
  try {
    config = resolveStorageConfig();
  } catch (err) {
    return {
      backend: 'sqlite',
      status: 'MISCONFIGURED',
      persistenceVerified: false,
      schemaVersion: 0,
      sqliteFilePath: null,
      sqliteFileBytes: null,
      sqliteJournalMode: null,
      postgresConfigured: isPostgresUrl(process.env.DATABASE_URL),
      postgresUrlRedacted: redactPostgresUrl(process.env.DATABASE_URL),
      postgresConnected: null,
      liveEntryDeliveryEnabled: isLiveEntryDeliveryEnabled(),
      warnings: [err instanceof Error ? err.message : 'Storage configuration error'],
      checkedAt,
    };
  }

  let schemaVersion = 0;
  let sqliteJournalMode: string | null = null;
  let persistenceVerified = false;
  let sqliteFileBytes: number | null = null;
  let sqliteFileDisplay: string | null = null;

  try {
    const m = db.prepare(`SELECT MAX(version) as v FROM schema_migrations`).get() as
      | { v: number | null }
      | undefined;
    schemaVersion = Number(m?.v ?? 0);
    const jm = db.prepare(`PRAGMA journal_mode`).get() as { journal_mode?: string } | undefined;
    sqliteJournalMode = jm?.journal_mode ?? null;

    const dbList = db.prepare(`PRAGMA database_list`).all() as Array<{ name: string; file: string }>;
    const mainFile = dbList.find((d) => d.name === 'main')?.file ?? '';
    if (mainFile && fs.existsSync(mainFile)) {
      sqliteFileBytes = fs.statSync(mainFile).size;
      sqliteFileDisplay = path.basename(mainFile);
      persistenceVerified = schemaVersion >= 3 && !config.isEphemeralWarning;
    } else if (mainFile === '') {
      sqliteFileDisplay = ':memory:';
      persistenceVerified = false;
    }
  } catch {
    persistenceVerified = false;
  }

  return {
    backend: config.backend,
    status: config.warnings.length > 0 ? 'DEGRADED' : 'HEALTHY',
    persistenceVerified,
    schemaVersion,
    sqliteFilePath: sqliteFileDisplay,
    sqliteFileBytes,
    sqliteJournalMode,
    postgresConfigured: config.hasPostgresUrl,
    postgresUrlRedacted: config.postgresUrlRedacted,
    postgresConnected: null,
    liveEntryDeliveryEnabled: isLiveEntryDeliveryEnabled(),
    warnings: config.warnings,
    checkedAt,
  };
}

export async function getFullStorageHealth(db: DatabaseSync): Promise<StorageHealthReport> {
  const base = getSqliteStorageHealth(db);
  if (base.postgresConfigured) {
    const pg = await checkPgHealth();
    base.postgresConnected = pg.connected;
    if (base.backend === 'postgres') {
      base.persistenceVerified = pg.connected && (pg.migrationVersion ?? 0) >= 3;
      base.status = pg.connected ? 'HEALTHY' : 'MISCONFIGURED';
      if (pg.error) base.warnings = [...base.warnings, pg.error];
    }
  }
  return base;
}
