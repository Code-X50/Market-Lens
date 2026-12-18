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
import { createSafeSqliteBackup } from '../server/database/db.ts';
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
  'provider_telemetry',
  'historical_import_jobs',
  'indicator_configurations',
  'ranking_configurations',
  'v7_parameters',
  'daily_candles',
  'market_candles',
  'benchmark_candles',
  'benchmark_market_candles',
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
  'v7_published_snapshots',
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

  const source = new DatabaseSync(resolvedSqlite, { readOnly: true });
  let db = source;
  if (options.mode === 'verify-only') source.exec('BEGIN');
  const existingTables = listSqliteTables(db);
  if (options.mode !== 'dry-run' && (!existingTables.has('instruments') || !existingTables.has('v7_scan_runs'))) {
    source.close();
    throw new Error('Expected a MarketLens V7 SQLite source. Refusing to copy or verify an unrelated database.');
  }
  let tables = MIGRATION_TABLE_ORDER.map((t) => inspectSqliteTable(db, t, existingTables));
  let totalSqliteRows = tables.reduce((acc, t) => acc + t.sqliteRowCount, 0);

  const dbUrl = (options.databaseUrl ?? process.env.DATABASE_URL ?? '').trim();
  const redactedUrl = redactPostgresUrl(dbUrl);
  const notes: string[] = [];
  const inventory = new Set<string>(MIGRATION_TABLE_ORDER);
  const excluded = [...existingTables].filter(table => !inventory.has(table) && !table.startsWith('sqlite_'));
  if (excluded.length) {
    notes.push(`Outside the V7 copy and verification scope (preserved in SQLite): ${excluded.join(', ')}.`);
  }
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

        // Copy and verify the exact backed-up image even if the live source keeps changing.
        db = new DatabaseSync(backup.path, { readOnly: true });
        tables = MIGRATION_TABLE_ORDER.map(t => inspectSqliteTable(db, t, existingTables));
        totalSqliteRows = tables.reduce((sum, table) => sum + table.sqliteRowCount, 0);
        const mig = await runPgMigrations(pool);
        appliedPgMigrations = mig.appliedVersions;
      }

      if (options.mode !== 'dry-run') {
        // Verification stages source rows in transaction-scoped temporary tables only.
        await withPgTransaction(pool, async (client) => {
          for (const inv of tables) {
            // PostgreSQL owns its own migration history.
            if (!inv.existsInSqlite || inv.table === 'schema_migrations') continue;
            const sqliteCols = getSqliteColumns(db, inv.table);
            const pgCols = await client.query<{ column_name: string; column_default: string | null }>(
              `SELECT column_name, column_default FROM information_schema.columns
               WHERE table_schema = current_schema() AND table_name = $1`, [inv.table]
            );
            const pgNames = new Set(pgCols.rows.map(r => r.column_name));
            // PostgreSQL uses the natural candle keys instead of SQLite's synthetic row IDs.
            const columns = sqliteCols.filter(c => !(c === 'id' && inv.table.endsWith('_candles')));
            if (!columns.length || columns.some(c => !pgNames.has(c))) {
              throw new Error(`Incompatible PostgreSQL schema for ${inv.table}.`);
            }
            const colList = columns.map(c => `"${c}"`).join(', ');
            const table = `"${inv.table}"`;
            const stage = `"stage_${inv.table}"`;
            await client.query(`CREATE TEMP TABLE ${stage} ON COMMIT DROP AS SELECT ${colList} FROM ${table} WITH NO DATA`);
            const rows = db.prepare(`SELECT ${colList} FROM ${table}`);
            const values: unknown[] = [];
            const placeholders: string[] = [];
            const flush = async () => {
              if (!values.length) return;
              await client.query(`INSERT INTO ${stage} VALUES ${placeholders.join(',')}`, values);
              values.length = placeholders.length = 0;
            };
            for (const row of rows.iterate()) {
              placeholders.push('(' + columns.map(c => '$' + values.push(row[c] ?? null)).join(',') + ')');
              if (placeholders.length === 250) await flush();
            }
            await flush();
            if (options.mode === 'execute') {
              await client.query(`INSERT INTO ${table} (${colList}) SELECT * FROM ${stage} ON CONFLICT DO NOTHING`);
            }
            const check = await client.query(
              `SELECT 1 FROM ((SELECT * FROM ${stage} EXCEPT ALL SELECT ${colList} FROM ${table})
                UNION ALL (SELECT ${colList} FROM ${table} EXCEPT ALL SELECT * FROM ${stage})) diff LIMIT 1`
            );
            if (check.rowCount) throw new Error(`Conflicting target data in ${inv.table}. Copy rolled back.`);
            const serial = pgCols.rows.find(c => c.column_default?.startsWith('nextval('));
            if (options.mode === 'execute' && serial && inv.sqliteRowCount) {
              const col = serial.column_name;
              await client.query(
                `SELECT setval(pg_get_serial_sequence($1, $2), MAX("${col}"), true) FROM ${table}`,
                [inv.table, col]
              );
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
          // SQLite and PostgreSQL keep independent schema version histories.
          if (inv.table !== 'schema_migrations' && !inv.rowCountMatch) allMatch = false;
        } catch {
          inv.pgRowCount = null;
          inv.rowCountMatch = null;
          allMatch = false;
        }
      }
      totalPgRows = pgSum;
      livePostgresVerification = options.mode === 'dry-run' ? 'UNVERIFIED' : allMatch ? 'VERIFIED' : 'FAILED';
    } finally {
      await pool.end().catch(() => {});
    }
  } finally {
    if (db !== source) db.close();
    source.close();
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
  let sqlitePath = process.env.SQLITE_PATH || './data/marketlens.db';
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
      if (args.mode !== 'dry-run' && report.livePostgresVerification !== 'VERIFIED') {
        process.exitCode = 1;
      }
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
