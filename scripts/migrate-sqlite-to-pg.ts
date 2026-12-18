#!/usr/bin/env tsx
/**
 * MarketLens V7.1 — Repeatable SQLite -> PostgreSQL Migration & Verification CLI.
 *
 * Usage:
 *   npx tsx scripts/migrate-sqlite-to-pg.ts --dry-run [--sqlite ./data/marketlens.db]
 *   npx tsx scripts/migrate-sqlite-to-pg.ts --execute [--sqlite ./data/marketlens.db] [--backup-dir ./data/backups]
 *   npx tsx scripts/migrate-sqlite-to-pg.ts --verify-only [--sqlite ./data/marketlens.db]
 *
 * Safety Guarantees:
 *  - Defaults to --dry-run (zero mutations)
 *  - Never logs or prints DATABASE_URL credentials
 *  - Always creates a consistent SQLite backup (`VACUUM INTO`) before --execute
 *  - Preserves foreign keys, instrument history, positions, trade events, watchlists, custom parameters, and V7 state
 *  - Marks live PostgreSQL verification honestly as UNVERIFIED when no reachable DATABASE_URL is configured
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSafeSqliteBackup, getDbPath } from '../server/database/db.ts';
import {
  checkPgHealth,
  getPgPool,
  isPostgresUrl,
  redactPostgresUrl,
  runPgMigrations,
  withPgTransaction,
} from '../server/database/pg.ts';

export const MIGRATION_TABLE_ORDER = [
  'schema_migrations',
  'stock_universes',
  'instruments',
  'universe_memberships',
  'universe_membership_snapshots',
  'universe_membership_snapshot_rows',
  'app_settings',
  'watchlists',
  'data_sources',
  'indicator_configurations',
  'ranking_configurations',
  'v7_parameters',
  'daily_candles',
  'market_candles',
  'benchmark_candles',
  'sync_watermarks',
  'v6_research_positions',
  'v6_trade_events',
  'v7_setups',
  'v7_events',
  'v7_alerts',
  'v7_alert_outbox',
  'v7_evaluations',
  'v7_coverage_diagnostics',
  'v7_scan_runs',
  'v7_scan_work_items',
  'v7_run_evaluations',
  'v7_sync_jobs',
  'v7_scheduler_heartbeats',
] as const;

export interface TableInventory {
  table: string;
  existsInSqlite: boolean;
  sqliteRowCount: number;
  pgRowCount: number | null;
  rowCountMatch: boolean | null;
  sampleKey: string | null;
  minTimestamp: string | null;
  maxTimestamp: string | null;
}

export interface MigrationReport {
  mode: 'dry-run' | 'execute' | 'verify-only';
  sqlitePath: string;
  backupPath: string | null;
  backupBytes: number | null;
  postgresUrlRedacted: string | null;
  livePostgresVerification: 'VERIFIED' | 'UNVERIFIED' | 'FAILED';
  appliedPgMigrations: number[];
  tables: TableInventory[];
  totalSqliteRows: number;
  totalPgRows: number | null;
  rollbackSteps: string[];
  notes: string[];
  generatedAt: string;
}

function listSqliteTables(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function getSqliteColumns(db: DatabaseSync, table: string): string[] {
  const cols = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
  return cols.map((c) => c.name);
}

function inspectSqliteTable(db: DatabaseSync, table: string, existing: Set<string>): TableInventory {
  if (!existing.has(table)) {
    return {
      table,
      existsInSqlite: false,
      sqliteRowCount: 0,
      pgRowCount: null,
      rowCountMatch: null,
      sampleKey: null,
      minTimestamp: null,
      maxTimestamp: null,
    };
  }

  const countRow = db.prepare(`SELECT COUNT(*) as c FROM "${table}"`).get() as { c: number };
  const cols = getSqliteColumns(db, table);
  const tsCol = cols.find((c) =>
    ['updated_at', 'created_at', 'evaluated_at', 'session_date', 'candle_start', 'applied_at'].includes(c)
  );
  const keyCol = cols[0] ?? null;

  let minTimestamp: string | null = null;
  let maxTimestamp: string | null = null;
  if (tsCol && countRow.c > 0) {
    const range = db
      .prepare(`SELECT MIN("${tsCol}") as mn, MAX("${tsCol}") as mx FROM "${table}"`)
      .get() as { mn: string | null; mx: string | null };
    minTimestamp = range.mn ? String(range.mn) : null;
    maxTimestamp = range.mx ? String(range.mx) : null;
  }

  let sampleKey: string | null = null;
  if (keyCol && countRow.c > 0) {
    const sample = db.prepare(`SELECT "${keyCol}" as k FROM "${table}" LIMIT 1`).get() as
      | { k: unknown }
      | undefined;
    sampleKey = sample?.k !== undefined && sample?.k !== null ? String(sample.k) : null;
  }

  return {
    table,
    existsInSqlite: true,
    sqliteRowCount: Number(countRow.c),
    pgRowCount: null,
    rowCountMatch: null,
    sampleKey,
    minTimestamp,
    maxTimestamp,
  };
}

export async function runSqliteToPostgresMigration(options: {
  mode: 'dry-run' | 'execute' | 'verify-only';
  sqlitePath: string;
  databaseUrl?: string;
  backupDir?: string;
}): Promise<MigrationReport> {
  const resolvedSqlite = path.resolve(options.sqlitePath);
  if (!fs.existsSync(resolvedSqlite)) {
    throw new Error(`SQLite database not found at ${resolvedSqlite}`);
  }

  const db = new DatabaseSync(resolvedSqlite);
  const existingTables = listSqliteTables(db);
  const tables = MIGRATION_TABLE_ORDER.map((t) => inspectSqliteTable(db, t, existingTables));
  const totalSqliteRows = tables.reduce((acc, t) => acc + t.sqliteRowCount, 0);

  const dbUrl = (options.databaseUrl ?? process.env.DATABASE_URL ?? '').trim();
  const redactedUrl = redactPostgresUrl(dbUrl);
  const notes: string[] = [];
  let backupPath: string | null = null;
  let backupBytes: number | null = null;
  let appliedPgMigrations: number[] = [];
  let livePostgresVerification: MigrationReport['livePostgresVerification'] = 'UNVERIFIED';
  let totalPgRows: number | null = null;

  const rollbackSteps = [
    `1. Stop MarketLens server workers and keep V7_LIVE_ENTRY_DELIVERY_ENABLED=false.`,
    `2. Set DB_BACKEND=sqlite and SQLITE_PATH="${resolvedSqlite}" (or restore from the VACUUM INTO snapshot).`,
    `3. Restart the server and verify GET /api/v7/storage-health returns backend="sqlite" and expected row counts.`,
    `4. Inspect v7_scan_runs and v7_alert_outbox before re-enabling scheduled cycles.`,
  ];

  try {
    if (!isPostgresUrl(dbUrl)) {
      notes.push(
        'DATABASE_URL is not configured. Completed SQLite inventory and dry-run plan; live PostgreSQL target verification is UNVERIFIED.'
      );
      if (options.mode === 'dry-run') {
        notes.push(
          `Before running --execute, take a WAL-safe snapshot via VACUUM INTO or pass --backup-dir (done automatically by --execute).`
        );
      }
      return {
        mode: options.mode,
        sqlitePath: resolvedSqlite,
        backupPath,
        backupBytes,
        postgresUrlRedacted: redactedUrl,
        livePostgresVerification: 'UNVERIFIED',
        appliedPgMigrations,
        tables,
        totalSqliteRows,
        totalPgRows,
        rollbackSteps,
        notes,
        generatedAt: new Date().toISOString(),
      };
    }

    const health = await checkPgHealth(dbUrl);
    if (!health.connected) {
      notes.push(`PostgreSQL target unreachable: ${health.error ?? 'connection failed'}`);
      return {
        mode: options.mode,
        sqlitePath: resolvedSqlite,
        backupPath,
        backupBytes,
        postgresUrlRedacted: redactedUrl,
        livePostgresVerification: 'FAILED',
        appliedPgMigrations,
        tables,
        totalSqliteRows,
        totalPgRows,
        rollbackSteps,
        notes,
        generatedAt: new Date().toISOString(),
      };
    }

    const pool = getPgPool(dbUrl);
    try {
      if (options.mode === 'execute') {
        const bDir = path.resolve(options.backupDir ?? './data/backups');
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const bFile = path.join(bDir, `marketlens-pre-pg-migration-${stamp}.db`);
        const backup = createSafeSqliteBackup(db, bFile);
        backupPath = backup.path;
        backupBytes = backup.bytes;
        notes.push(`Created WAL-consistent SQLite backup (${backup.bytes} bytes).`);

        const mig = await runPgMigrations(pool);
        appliedPgMigrations = mig.appliedVersions;

        await withPgTransaction(pool, async (client) => {
          for (const inv of tables) {
            if (!inv.existsInSqlite || inv.sqliteRowCount === 0) continue;
            const sqliteCols = getSqliteColumns(db, inv.table);
            const pgColsRes = await client.query<{ column_name: string }>(
              `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`,
              [inv.table]
            );
            const pgColSet = new Set(pgColsRes.rows.map((r) => r.column_name));
            const commonCols = sqliteCols.filter((c) => pgColSet.has(c));
            if (commonCols.length === 0) continue;

            const rows = db
              .prepare(`SELECT ${commonCols.map((c) => `"${c}"`).join(', ')} FROM "${inv.table}"`)
              .all() as Array<Record<string, unknown>>;

            const colList = commonCols.map((c) => `"${c}"`).join(', ');
            const placeholders = commonCols.map((_, idx) => `$${idx + 1}`).join(', ');
            const insertSql = `INSERT INTO "${inv.table}" (${colList}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`;

            for (const row of rows) {
              const vals = commonCols.map((c) => row[c] ?? null);
              await client.query(insertSql, vals);
            }
          }
        });
      }

      // Verify counts against PostgreSQL (for dry-run if tables exist, execute, and verify-only)
      let pgSum = 0;
      let allMatch = true;
      for (const inv of tables) {
        try {
          const r = await pool.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM "${inv.table}"`);
          inv.pgRowCount = Number(r.rows[0]?.c ?? 0);
          inv.rowCountMatch = inv.pgRowCount === inv.sqliteRowCount;
          pgSum += inv.pgRowCount;
          if (!inv.rowCountMatch) allMatch = false;
        } catch {
          inv.pgRowCount = null;
          inv.rowCountMatch = null;
          allMatch = false;
        }
      }
      totalPgRows = pgSum;
      livePostgresVerification = allMatch ? 'VERIFIED' : options.mode === 'dry-run' ? 'UNVERIFIED' : 'FAILED';
    } finally {
      await pool.end().catch(() => {});
    }
  } finally {
    db.close();
  }

  return {
    mode: options.mode,
    sqlitePath: resolvedSqlite,
    backupPath,
    backupBytes,
    postgresUrlRedacted: redactedUrl,
    livePostgresVerification,
    appliedPgMigrations,
    tables,
    totalSqliteRows,
    totalPgRows,
    rollbackSteps,
    notes,
    generatedAt: new Date().toISOString(),
  };
}

function parseCliArgs(argv: string[]): {
  mode: 'dry-run' | 'execute' | 'verify-only';
  sqlitePath: string;
  backupDir?: string;
  asJson: boolean;
} {
  let mode: 'dry-run' | 'execute' | 'verify-only' = 'dry-run';
  let sqlitePath = getDbPath();
  let backupDir: string | undefined;
  let asJson = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') mode = 'dry-run';
    else if (a === '--execute') mode = 'execute';
    else if (a === '--verify-only') mode = 'verify-only';
    else if (a === '--json') asJson = true;
    else if (a === '--sqlite' && argv[i + 1]) sqlitePath = argv[++i];
    else if (a === '--backup-dir' && argv[i + 1]) backupDir = argv[++i];
  }
  return { mode, sqlitePath, backupDir, asJson };
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isDirectRun) {
  const args = parseCliArgs(process.argv.slice(2));
  runSqliteToPostgresMigration(args)
    .then((report) => {
      if (args.asJson) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(`MarketLens SQLite -> PostgreSQL Migration (${report.mode})`);
        console.log(`SQLite Source: ${report.sqlitePath}`);
        console.log(`Postgres Target: ${report.postgresUrlRedacted ?? 'NOT_CONFIGURED'}`);
        console.log(`Live Postgres Verification: ${report.livePostgresVerification}`);
        console.log(`Total SQLite Rows: ${report.totalSqliteRows}`);
        if (report.backupPath) {
          console.log(`Backup Snapshot: ${report.backupPath} (${report.backupBytes} bytes)`);
        }
        console.log('\nTable Inventory:');
        for (const t of report.tables) {
          if (!t.existsInSqlite && t.sqliteRowCount === 0) continue;
          console.log(
            `  - ${t.table.padEnd(36)} sqlite=${String(t.sqliteRowCount).padStart(7)}  pg=${
              t.pgRowCount === null ? 'N/A' : String(t.pgRowCount)
            }  range=${t.minTimestamp ?? '—'}..${t.maxTimestamp ?? '—'}`
          );
        }
        if (report.notes.length > 0) {
          console.log('\nNotes:');
          for (const n of report.notes) console.log(`  * ${n}`);
        }
        console.log('\nRollback Steps:');
        for (const step of report.rollbackSteps) console.log(`  ${step}`);
      }
    })
    .catch((err) => {
      console.error('Migration failed:', err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
