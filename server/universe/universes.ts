/**
 * MarketLens V7.1 — Official NSE Index Membership Ingestion, Validation, Audit & Frozen Snapshots.
 *
 * Guarantees:
 *  - Every raw CSV row receives an explicit disposition (`ACCEPTED`, `EXCLUDED`, `DUPLICATE`, `RENAMED`, `UNMAPPED`, `SUSPENDED`)
 *  - Per-index expected constituent size bounds (no 20-row or 400-row shortcuts!)
 *  - Source, header, uniqueness, effective-date, and <= 20% churn guards before atomic promotion
 *  - Corrupt or failed downloads retain the last good verified membership + age without mutating live rows
 *  - Every scan run pins to an immutable `membership_snapshot_id` via `freezeUniverseMembershipSnapshot`
 */

import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export const OFFICIAL_NIFTY_INDEX_FEEDS: ReadonlyArray<{
  universeId: string;
  name: string;
  url: string;
  expectedMin: number;
  expectedMax: number;
}> = [
  {
    universeId: 'NIFTY_50',
    name: 'Nifty 50',
    url: 'https://www.niftyindices.com/IndexConstituent/ind_nifty50list.csv',
    expectedMin: 45,
    expectedMax: 55,
  },
  {
    universeId: 'NIFTY_100',
    name: 'Nifty 100',
    url: 'https://www.niftyindices.com/IndexConstituent/ind_nifty100list.csv',
    expectedMin: 95,
    expectedMax: 105,
  },
  {
    universeId: 'NIFTY_200',
    name: 'Nifty 200',
    url: 'https://www.niftyindices.com/IndexConstituent/ind_nifty200list.csv',
    expectedMin: 190,
    expectedMax: 210,
  },
  {
    universeId: 'NIFTY_500',
    name: 'Nifty 500',
    url: 'https://www.niftyindices.com/IndexConstituent/ind_nifty500list.csv',
    expectedMin: 480,
    expectedMax: 520,
  },
  {
    universeId: 'NIFTY_MIDCAP',
    name: 'Nifty Midcap 150',
    url: 'https://www.niftyindices.com/IndexConstituent/ind_niftymidcap150list.csv',
    expectedMin: 140,
    expectedMax: 160,
  },
  {
    universeId: 'NIFTY_SMALLCAP',
    name: 'Nifty Smallcap 250',
    url: 'https://www.niftyindices.com/IndexConstituent/ind_niftysmallcap250list.csv',
    expectedMin: 235,
    expectedMax: 265,
  },
];

export const UNIVERSE_SIZE_BOUNDS: Record<string, { min: number; max: number }> = Object.fromEntries(
  OFFICIAL_NIFTY_INDEX_FEEDS.map((f) => [f.universeId, { min: f.expectedMin, max: f.expectedMax }])
);

/**
 * Emergency offline seed ONLY used if database has zero instruments and live Nifty Indices sync
 * has not yet executed. Clearly marked as UNVERIFIED_OFFLINE_SEED — never treated as authoritative.
 */
export const OFFLINE_FALLBACK_NIFTY_50: string[] = [
  'ADANIENT', 'ADANIPORTS', 'APOLLOHOSP', 'ASIANPAINT', 'AXISBANK',
  'BAJAJ-AUTO', 'BAJFINANCE', 'BAJAJFINSV', 'BEL', 'BHARTIARTL',
  'CIPLA', 'COALINDIA', 'DRREDDY', 'EICHERMOT', 'ETERNAL',
  'GRASIM', 'HCLTECH', 'HDFCBANK', 'HDFCLIFE', 'HINDALCO',
  'HINDUNILVR', 'ICICIBANK', 'INDIGO', 'INFY', 'ITC',
  'JIOFIN', 'JSWSTEEL', 'KOTAKBANK', 'LT', 'M&M',
  'MARUTI', 'MAXHEALTH', 'NESTLEIND', 'NTPC', 'ONGC',
  'POWERGRID', 'RELIANCE', 'SBILIFE', 'SBIN', 'SHRIRAMFIN',
  'SUNPHARMA', 'TATACONSUM', 'TATAMOTORS', 'TATASTEEL', 'TCS',
  'TECHM', 'TITAN', 'TRENT', 'ULTRACEMCO', 'WIPRO',
];

const NON_EQUITY_SERIES = new Set([
  'GB', 'GS', 'SG', 'N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'W1', 'W2', 'E1', 'IV', 'RR',
]);

const NON_EQUITY_PATTERNS = [
  /ETF$/i,
  /BEES$/i,
  /REIT$/i,
  /INVIT$/i,
  /^NIFTY/i,
  /^SENSEX/i,
  /^GILT/i,
  /^LIQUID/i,
  /^GOLD/i,
  /^SILVER/i,
  /-RE$/i,
  /^DUMMY/i,
];

export function detectNonEquity(symbol: string, series: string, companyName: string): boolean {
  const s = (series || '').trim().toUpperCase();
  if (NON_EQUITY_SERIES.has(s)) return true;
  if (s !== 'EQ' && s !== 'BE' && s !== 'BZ' && s !== 'SM' && s !== 'ST') return true;
  const upperSym = (symbol || '').trim().toUpperCase();
  if (!upperSym || NON_EQUITY_PATTERNS.some((re) => re.test(upperSym))) return true;
  if (/\b(ETF|REIT|INVIT|WARRANT|PREFERENCE|BOND|DEBENTURE)\b/i.test(companyName || '')) return true;
  return false;
}

export type MembershipRowDisposition =
  | 'ACCEPTED'
  | 'EXCLUDED'
  | 'DUPLICATE'
  | 'RENAMED'
  | 'UNMAPPED'
  | 'SUSPENDED';

export interface OfficialConstituentRow {
  symbol: string;
  companyName: string;
  industry: string | null;
  series: string;
  isin: string | null;
}

export interface MembershipAuditRow {
  rawSymbol: string;
  canonicalSymbol: string;
  instrumentId: string | null;
  companyName: string;
  industry: string | null;
  series: string;
  isin: string | null;
  disposition: MembershipRowDisposition;
  reason: string | null;
  rawRow: string[];
}

export interface ParsedOfficialCsvAudit {
  headerValid: boolean;
  error: string | null;
  rawRowCount: number;
  accepted: OfficialConstituentRow[];
  auditRows: MembershipAuditRow[];
  counts: Record<MembershipRowDisposition, number>;
  rawCsvSha256: string;
}

function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

/**
 * Parses an official Nifty Indices constituent CSV and assigns an explicit audit disposition
 * to EVERY raw data row (no silent drops!).
 */
export function parseOfficialNiftyCsvWithAudit(csvText: string): ParsedOfficialCsvAudit {
  const rawCsvSha256 = crypto.createHash('sha256').update(csvText || '').digest('hex');
  const counts: Record<MembershipRowDisposition, number> = {
    ACCEPTED: 0,
    EXCLUDED: 0,
    DUPLICATE: 0,
    RENAMED: 0,
    UNMAPPED: 0,
    SUSPENDED: 0,
  };

  if (!csvText || /<html|<body|<!doctype/i.test(csvText.slice(0, 400))) {
    return {
      headerValid: false,
      error: 'Response appears to be HTML/error page rather than a valid constituent CSV.',
      rawRowCount: 0,
      accepted: [],
      auditRows: [],
      counts,
      rawCsvSha256,
    };
  }

  const lines = csvText
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length < 2) {
    return {
      headerValid: false,
      error: 'CSV contains fewer than 2 non-empty lines (missing header or constituent rows).',
      rawRowCount: 0,
      accepted: [],
      auditRows: [],
      counts,
      rawCsvSha256,
    };
  }

  const header = parseCsvLine(lines[0]).map((h) => h.toLowerCase().trim());
  const idxCompany = header.findIndex((h) => h.includes('company'));
  const idxIndustry = header.findIndex((h) => h.includes('industry') || h.includes('sector'));
  const idxSymbol = header.findIndex((h) => h === 'symbol');
  const idxSeries = header.findIndex((h) => h === 'series');
  const idxIsin = header.findIndex((h) => h.includes('isin'));

  if (idxSymbol === -1) {
    return {
      headerValid: false,
      error: `Missing required "Symbol" column in CSV header: [${header.join(', ')}]`,
      rawRowCount: lines.length - 1,
      accepted: [],
      auditRows: [],
      counts,
      rawCsvSha256,
    };
  }

  const seenSymbols = new Set<string>();
  const seenIsins = new Set<string>();
  const accepted: OfficialConstituentRow[] = [];
  const auditRows: MembershipAuditRow[] = [];

  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    const rawSym = (cols[idxSymbol] ?? '').trim().toUpperCase();
    const series = (idxSeries >= 0 ? cols[idxSeries] : 'EQ')?.trim().toUpperCase() || 'EQ';
    const companyName = (idxCompany >= 0 ? cols[idxCompany] : rawSym)?.trim() || rawSym;
    const industry = idxIndustry >= 0 && cols[idxIndustry]?.trim() ? cols[idxIndustry].trim() : null;
    const isin = idxIsin >= 0 && cols[idxIsin]?.trim() ? cols[idxIsin].trim().toUpperCase() : null;

    if (!rawSym) {
      counts.UNMAPPED++;
      auditRows.push({
        rawSymbol: '',
        canonicalSymbol: '',
        instrumentId: null,
        companyName,
        industry,
        series,
        isin,
        disposition: 'UNMAPPED',
        reason: `Row ${i + 1}: empty symbol`,
        rawRow: cols,
      });
      continue;
    }

    if (rawSym.startsWith('DUMMY')) {
      counts.EXCLUDED++;
      auditRows.push({
        rawSymbol: rawSym,
        canonicalSymbol: rawSym,
        instrumentId: null,
        companyName,
        industry,
        series,
        isin,
        disposition: 'EXCLUDED',
        reason: 'Placeholder/DUMMY constituent row in official index CSV',
        rawRow: cols,
      });
      continue;
    }

    if (/\bSUSPEND|DELIST/i.test(series) || /\b(SUSPENDED|DELISTED)\b/i.test(companyName)) {
      counts.SUSPENDED++;
      auditRows.push({
        rawSymbol: rawSym,
        canonicalSymbol: rawSym,
        instrumentId: `NSE:${rawSym}`,
        companyName,
        industry,
        series,
        isin,
        disposition: 'SUSPENDED',
        reason: `Suspended or delisted status (series=${series})`,
        rawRow: cols,
      });
      continue;
    }

    if (detectNonEquity(rawSym, series, companyName)) {
      counts.EXCLUDED++;
      auditRows.push({
        rawSymbol: rawSym,
        canonicalSymbol: rawSym,
        instrumentId: null,
        companyName,
        industry,
        series,
        isin,
        disposition: 'EXCLUDED',
        reason: `Non-equity series or security pattern (series=${series})`,
        rawRow: cols,
      });
      continue;
    }

    if (seenSymbols.has(rawSym)) {
      counts.DUPLICATE++;
      auditRows.push({
        rawSymbol: rawSym,
        canonicalSymbol: rawSym,
        instrumentId: `NSE:${rawSym}`,
        companyName,
        industry,
        series,
        isin,
        disposition: 'DUPLICATE',
        reason: `Duplicate symbol "${rawSym}" in CSV`,
        rawRow: cols,
      });
      continue;
    }

    if (isin && seenIsins.has(isin)) {
      counts.DUPLICATE++;
      auditRows.push({
        rawSymbol: rawSym,
        canonicalSymbol: rawSym,
        instrumentId: `NSE:${rawSym}`,
        companyName,
        industry,
        series,
        isin,
        disposition: 'DUPLICATE',
        reason: `Duplicate ISIN "${isin}" in CSV`,
        rawRow: cols,
      });
      continue;
    }

    seenSymbols.add(rawSym);
    if (isin) seenIsins.add(isin);
    counts.ACCEPTED++;
    accepted.push({
      symbol: rawSym,
      companyName,
      industry,
      series,
      isin,
    });
    auditRows.push({
      rawSymbol: rawSym,
      canonicalSymbol: rawSym,
      instrumentId: `NSE:${rawSym}`,
      companyName,
      industry,
      series,
      isin,
      disposition: 'ACCEPTED',
      reason: null,
      rawRow: cols,
    });
  }

  return {
    headerValid: true,
    error: null,
    rawRowCount: lines.length - 1,
    accepted,
    auditRows,
    counts,
    rawCsvSha256,
  };
}

/**
 * Backwards-compatible parser returning accepted official constituents.
 */
export function parseNiftyIndicesConstituentCsv(csvText: string): OfficialConstituentRow[] {
  return parseOfficialNiftyCsvWithAudit(csvText).accepted;
}

export interface SnapshotPromotionResult {
  promoted: boolean;
  snapshotId: string;
  universeId: string;
  validationStatus: 'PROMOTED' | 'REJECTED';
  validationNotes: string;
  rawRowCount: number;
  acceptedCount: number;
  excludedCount: number;
  duplicateCount: number;
  renamedCount: number;
  unmappedCount: number;
  suspendedCount: number;
  staleRemoved: number;
  churnRatio: number | null;
}

/**
 * Validates an official constituent CSV against header, uniqueness, expected per-index size bounds,
 * effective date, and <= 20% churn guard before atomically promoting a new snapshot.
 * If validation fails, records a REJECTED audit snapshot and retains the last good membership intact.
 */
export function validateAndPromoteOfficialSnapshot(
  db: DatabaseSync,
  options: {
    universeId: string;
    csvText: string;
    source?: string;
    effectiveDate?: string;
    maxChurnRatio?: number;
    allowEmptyBoundsOverride?: boolean;
  }
): SnapshotPromotionResult {
  const universeId = options.universeId.trim().toUpperCase();
  const source = options.source ?? 'NIFTY_INDICES_OFFICIAL';
  const now = new Date().toISOString();
  const effectiveDate = options.effectiveDate ?? now.slice(0, 10);
  const maxChurnRatio = options.maxChurnRatio ?? 0.2;
  const snapshotId = `msnap_${universeId.toLowerCase()}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

  const parsed = parseOfficialNiftyCsvWithAudit(options.csvText);
  const bounds = UNIVERSE_SIZE_BOUNDS[universeId];
  const existingRows = db
    .prepare(
      `SELECT m.instrument_id FROM universe_memberships m
       JOIN instruments i ON i.id = m.instrument_id
       WHERE m.universe_id = ? AND i.listing_status = 'ACTIVE' AND i.is_non_equity = 0`
    )
    .all(universeId) as Array<{ instrument_id: string }>;
  const prevIds = new Set(existingRows.map((r) => r.instrument_id.toUpperCase()));
  const nextIds = new Set(parsed.accepted.map((r) => `NSE:${r.symbol}`));

  let churnRatio: number | null = null;
  let staleRemoved = 0;
  if (prevIds.size > 0) {
    let added = 0;
    for (const id of prevIds) {
      if (!nextIds.has(id)) staleRemoved++;
    }
    for (const id of nextIds) {
      if (!prevIds.has(id)) added++;
    }
    churnRatio = Math.max(staleRemoved, added) / prevIds.size;
  }

  const rejectionReasons: string[] = [];
  if (!parsed.headerValid) {
    rejectionReasons.push(parsed.error ?? 'Invalid CSV header');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate)) {
    rejectionReasons.push(`Invalid effective date "${effectiveDate}"`);
  }
  if (bounds && !options.allowEmptyBoundsOverride) {
    if (parsed.accepted.length < bounds.min || parsed.accepted.length > bounds.max) {
      rejectionReasons.push(
        `Accepted constituent count ${parsed.accepted.length} outside expected bounds [${bounds.min}, ${bounds.max}] for ${universeId}`
      );
    }
  } else if (parsed.accepted.length === 0) {
    rejectionReasons.push('Zero accepted constituents in CSV');
  }
  if (
    churnRatio !== null &&
    prevIds.size >= (bounds?.min ?? 20) &&
    churnRatio > maxChurnRatio
  ) {
    rejectionReasons.push(
      `Unexpected churn ${(churnRatio * 100).toFixed(1)}% exceeds guard ${(maxChurnRatio * 100).toFixed(0)}% (removed=${staleRemoved} of ${prevIds.size}); retaining last good membership`
    );
  }

  if (rejectionReasons.length > 0) {
    const notes = rejectionReasons.join('; ');
    db.prepare(
      `INSERT INTO universe_membership_snapshots (
        snapshot_id, universe_id, source, effective_date, raw_row_count,
        accepted_count, excluded_count, duplicate_count, renamed_count,
        unmapped_count, suspended_count, validation_status, validation_notes,
        raw_csv_sha256, is_active, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'REJECTED', ?, ?, 0, ?)`
    ).run(
      snapshotId,
      universeId,
      source,
      effectiveDate,
      parsed.rawRowCount,
      parsed.counts.ACCEPTED,
      parsed.counts.EXCLUDED,
      parsed.counts.DUPLICATE,
      parsed.counts.RENAMED,
      parsed.counts.UNMAPPED,
      parsed.counts.SUSPENDED,
      notes,
      parsed.rawCsvSha256,
      now
    );

    return {
      promoted: false,
      snapshotId,
      universeId,
      validationStatus: 'REJECTED',
      validationNotes: notes,
      rawRowCount: parsed.rawRowCount,
      acceptedCount: parsed.counts.ACCEPTED,
      excludedCount: parsed.counts.EXCLUDED,
      duplicateCount: parsed.counts.DUPLICATE,
      renamedCount: parsed.counts.RENAMED,
      unmappedCount: parsed.counts.UNMAPPED,
      suspendedCount: parsed.counts.SUSPENDED,
      staleRemoved: 0,
      churnRatio,
    };
  }

  let renamedCount = 0;
  const upsertInst = db.prepare(`
    INSERT INTO instruments (
      id, symbol, company_name, exchange, isin, series, sector, is_non_equity, listing_status, updated_at
    ) VALUES (?, ?, ?, 'NSE', ?, ?, ?, 0, 'ACTIVE', ?)
    ON CONFLICT(id) DO UPDATE SET
      company_name = CASE
        WHEN excluded.company_name <> excluded.symbol THEN excluded.company_name
        ELSE instruments.company_name
      END,
      isin = COALESCE(excluded.isin, instruments.isin),
      series = excluded.series,
      sector = COALESCE(excluded.sector, instruments.sector),
      is_non_equity = 0,
      listing_status = 'ACTIVE',
      updated_at = excluded.updated_at
  `);
  const insertMem = db.prepare(`
    INSERT OR IGNORE INTO universe_memberships (universe_id, instrument_id, added_at)
    VALUES (?, ?, ?)
  `);
  const findByIsin = db.prepare(
    `SELECT id, symbol FROM instruments WHERE isin = ? AND exchange = 'NSE' AND id <> ? LIMIT 1`
  );
  const markRenamed = db.prepare(
    `UPDATE instruments SET listing_status = 'RENAMED', updated_at = ? WHERE id = ?`
  );
  const insertSnapRow = db.prepare(`
    INSERT INTO universe_membership_snapshot_rows (
      snapshot_id, universe_id, raw_symbol, canonical_symbol, instrument_id,
      company_name, industry, series, isin, disposition, reason, raw_row_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  db.exec('BEGIN IMMEDIATE');
  try {
    const renameAuditEntries: MembershipAuditRow[] = [];

    // Reconcile ISIN symbol renames without deleting historical candles/positions
    for (const row of parsed.accepted) {
      const id = `NSE:${row.symbol}`;
      if (row.isin) {
        const prev = findByIsin.get(row.isin, id) as { id: string; symbol: string } | undefined;
        if (prev) {
          renamedCount++;
          markRenamed.run(now, prev.id);
          renameAuditEntries.push({
            rawSymbol: prev.symbol,
            canonicalSymbol: row.symbol,
            instrumentId: id,
            companyName: row.companyName,
            industry: row.industry,
            series: row.series,
            isin: row.isin,
            disposition: 'RENAMED',
            reason: `ISIN ${row.isin} renamed from ${prev.symbol} -> ${row.symbol}`,
            rawRow: [prev.symbol, row.symbol, row.isin],
          });
        }
      }
    }

    // Replace active snapshot atomically
    db.prepare(`UPDATE universe_membership_snapshots SET is_active = 0 WHERE universe_id = ?`).run(
      universeId
    );
    const notes = `Promoted ${parsed.counts.ACCEPTED} accepted constituents (raw=${parsed.rawRowCount}, excluded=${parsed.counts.EXCLUDED}, dup=${parsed.counts.DUPLICATE}, renamed=${renamedCount}, staleRemoved=${staleRemoved}).`;
    db.prepare(
      `INSERT INTO universe_membership_snapshots (
        snapshot_id, universe_id, source, effective_date, raw_row_count,
        accepted_count, excluded_count, duplicate_count, renamed_count,
        unmapped_count, suspended_count, validation_status, validation_notes,
        raw_csv_sha256, is_active, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PROMOTED', ?, ?, 1, ?)`
    ).run(
      snapshotId,
      universeId,
      source,
      effectiveDate,
      parsed.rawRowCount,
      parsed.counts.ACCEPTED,
      parsed.counts.EXCLUDED,
      parsed.counts.DUPLICATE,
      renamedCount,
      parsed.counts.UNMAPPED,
      parsed.counts.SUSPENDED,
      notes,
      parsed.rawCsvSha256,
      now
    );

    for (const ar of [...parsed.auditRows, ...renameAuditEntries]) {
      insertSnapRow.run(
        snapshotId,
        universeId,
        ar.rawSymbol,
        ar.canonicalSymbol,
        ar.instrumentId,
        ar.companyName,
        ar.industry,
        ar.series,
        ar.isin,
        ar.disposition,
        ar.reason,
        JSON.stringify(ar.rawRow),
        now
      );
    }

    db.prepare(`DELETE FROM universe_memberships WHERE universe_id = ?`).run(universeId);
    for (const row of parsed.accepted) {
      const id = `NSE:${row.symbol}`;
      upsertInst.run(id, row.symbol, row.companyName, row.isin, row.series, row.industry, now);
      insertMem.run(universeId, id, now);
      insertMem.run('ALL_NSE_EQ', id, now);
    }

    db.prepare(
      `UPDATE stock_universes SET source = ?, updated_at = ? WHERE id = ?`
    ).run(source, now, universeId);

    db.exec('COMMIT');

    return {
      promoted: true,
      snapshotId,
      universeId,
      validationStatus: 'PROMOTED',
      validationNotes: notes,
      rawRowCount: parsed.rawRowCount,
      acceptedCount: parsed.counts.ACCEPTED,
      excludedCount: parsed.counts.EXCLUDED,
      duplicateCount: parsed.counts.DUPLICATE,
      renamedCount,
      unmappedCount: parsed.counts.UNMAPPED,
      suspendedCount: parsed.counts.SUSPENDED,
      staleRemoved,
      churnRatio,
    };
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw err;
  }
}

export interface OfficialUniverseSyncReport {
  syncedAt: string;
  results: Array<{
    universeId: string;
    name: string;
    status: 'VERIFIED' | 'FAILED';
    snapshotId: string | null;
    constituentCount: number;
    staleRemoved: number;
    error?: string;
  }>;
}

/**
 * Fetches verified official NSE index constituents directly from niftyindices.com,
 * validates against expected per-index bounds & churn guard, and atomically promotes snapshots.
 */
export async function syncOfficialNiftyUniverses(
  db: DatabaseSync,
  options?: { universeIds?: string[]; timeoutMs?: number }
): Promise<OfficialUniverseSyncReport> {
  const now = new Date().toISOString();
  const timeoutMs = options?.timeoutMs ?? 12_000;
  const targets =
    options?.universeIds && options.universeIds.length > 0
      ? OFFICIAL_NIFTY_INDEX_FEEDS.filter((f) => options.universeIds!.includes(f.universeId))
      : OFFICIAL_NIFTY_INDEX_FEEDS;

  const results: OfficialUniverseSyncReport['results'] = [];

  for (const feed of targets) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const res = await fetch(feed.url, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36',
          Accept: 'text/csv,text/plain,*/*',
        },
      });
      clearTimeout(timer);

      if (!res.ok) {
        results.push({
          universeId: feed.universeId,
          name: feed.name,
          status: 'FAILED',
          snapshotId: null,
          constituentCount: 0,
          staleRemoved: 0,
          error: `HTTP ${res.status}`,
        });
        continue;
      }

      const csv = await res.text();
      const promotion = validateAndPromoteOfficialSnapshot(db, {
        universeId: feed.universeId,
        csvText: csv,
        source: 'NIFTY_INDICES_OFFICIAL',
        effectiveDate: now.slice(0, 10),
      });

      if (!promotion.promoted) {
        results.push({
          universeId: feed.universeId,
          name: feed.name,
          status: 'FAILED',
          snapshotId: promotion.snapshotId,
          constituentCount: promotion.acceptedCount,
          staleRemoved: 0,
          error: promotion.validationNotes,
        });
        continue;
      }

      results.push({
        universeId: feed.universeId,
        name: feed.name,
        status: 'VERIFIED',
        snapshotId: promotion.snapshotId,
        constituentCount: promotion.acceptedCount,
        staleRemoved: promotion.staleRemoved,
      });
    } catch (err) {
      results.push({
        universeId: feed.universeId,
        name: feed.name,
        status: 'FAILED',
        snapshotId: null,
        constituentCount: 0,
        staleRemoved: 0,
        error: err instanceof Error ? err.message : 'Network error',
      });
    }
  }

  return { syncedAt: now, results };
}

export interface UniverseVerificationMeta {
  universeId: string;
  memberCount: number;
  source: string;
  lastVerifiedAt: string | null;
  ageHours: number | null;
  activeSnapshotId: string | null;
  isOfficialVerified: boolean;
  isStale: boolean;
}

export function getUniverseVerificationMeta(
  db: DatabaseSync,
  universeId = 'NIFTY_500',
  maxAgeHours = 24
): UniverseVerificationMeta {
  const normId = universeId.trim().toUpperCase();
  const row = db
    .prepare(`SELECT id, source, updated_at FROM stock_universes WHERE id = ? LIMIT 1`)
    .get(normId) as { id: string; source: string; updated_at: string } | undefined;
  const countRow = db
    .prepare(
      `SELECT COUNT(*) as c FROM universe_memberships m
       JOIN instruments i ON i.id = m.instrument_id
       WHERE m.universe_id = ? AND i.listing_status = 'ACTIVE' AND i.is_non_equity = 0`
    )
    .get(normId) as { c: number };
  const activeSnap = db
    .prepare(
      `SELECT snapshot_id, created_at FROM universe_membership_snapshots
       WHERE universe_id = ? AND is_active = 1 AND validation_status = 'PROMOTED'
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(normId) as { snapshot_id: string; created_at: string } | undefined;

  const bounds = UNIVERSE_SIZE_BOUNDS[normId];
  const withinBounds = bounds
    ? countRow.c >= bounds.min && countRow.c <= bounds.max
    : countRow.c > 0;
  const isOfficialVerified = row?.source === 'NIFTY_INDICES_OFFICIAL' && withinBounds;
  const verifiedTimestamp = activeSnap?.created_at ?? (row?.source === 'NIFTY_INDICES_OFFICIAL' ? row.updated_at : null);
  const updatedMs = verifiedTimestamp ? Date.parse(verifiedTimestamp) : 0;
  const ageHours = updatedMs > 0 ? Math.round(((Date.now() - updatedMs) / 3_600_000) * 10) / 10 : null;

  return {
    universeId: normId,
    memberCount: countRow.c,
    source: row?.source ?? 'UNKNOWN',
    lastVerifiedAt: verifiedTimestamp,
    ageHours,
    activeSnapshotId: activeSnap?.snapshot_id ?? null,
    isOfficialVerified,
    isStale: !isOfficialVerified || ageHours === null || ageHours > maxAgeHours,
  };
}

/**
 * Freezes the current active membership of `universeId` into an immutable snapshot for a scan run.
 * Reuses the current active promoted snapshot if its accepted members match live memberships.
 */
export function freezeUniverseMembershipSnapshot(
  db: DatabaseSync,
  universeId: string
): {
  snapshotId: string;
  universeId: string;
  memberIds: string[];
  source: string;
  effectiveDate: string;
} {
  const normId = universeId.trim().toUpperCase();
  const memberIds = getUniverseInstrumentIds(db, normId);

  const instMap = new Map<
    string,
    { symbol: string; company_name: string; sector: string | null; series: string; isin: string | null }
  >();
  for (const r of db
    .prepare(`SELECT id, symbol, company_name, sector, series, isin FROM instruments`)
    .all() as Array<{
    id: string;
    symbol: string;
    company_name: string;
    sector: string | null;
    series: string;
    isin: string | null;
  }>) {
    instMap.set(r.id.toUpperCase(), r);
  }

  const fingerprintCurrent = (ids: string[]): string => {
    const tokens = ids
      .map((id) => {
        const key = id.toUpperCase();
        const meta = instMap.get(key);
        const sym = (meta?.symbol ?? (id.includes(':') ? id.split(':')[1] : id)).trim().toUpperCase();
        const series = (meta?.series ?? 'EQ').trim().toUpperCase();
        const isin = (meta?.isin ?? '').trim().toUpperCase();
        return `${key}|${sym}|${series}|${isin}`;
      })
      .sort();
    return crypto.createHash('sha256').update(tokens.join('\n')).digest('hex');
  };

  const fingerprintSnapshot = (snapshotId: string): string => {
    const rows = db
      .prepare(
        `SELECT instrument_id, canonical_symbol, series, isin
         FROM universe_membership_snapshot_rows
         WHERE snapshot_id = ? AND disposition = 'ACCEPTED' AND instrument_id IS NOT NULL`
      )
      .all(snapshotId) as Array<{
      instrument_id: string;
      canonical_symbol: string;
      series: string | null;
      isin: string | null;
    }>;
    const tokens = rows
      .map((r) => {
        const key = String(r.instrument_id).trim().toUpperCase();
        const sym = String(r.canonical_symbol ?? '').trim().toUpperCase();
        const series = String(r.series ?? 'EQ').trim().toUpperCase();
        const isin = String(r.isin ?? '').trim().toUpperCase();
        return `${key}|${sym}|${series}|${isin}`;
      })
      .sort();
    return crypto.createHash('sha256').update(tokens.join('\n')).digest('hex');
  };

  const currentFp = fingerprintCurrent(memberIds);

  // Check active official PROMOTED snapshot first, then latest FROZEN_RUNTIME snapshot.
  // Never reuse by count alone: require exact constituent identity (instrumentId, symbol, series, ISIN) match!
  const candidateSnaps = db
    .prepare(
      `SELECT snapshot_id, source, effective_date, accepted_count, validation_status
       FROM universe_membership_snapshots
       WHERE universe_id = ?
         AND ((is_active = 1 AND validation_status = 'PROMOTED') OR validation_status = 'FROZEN_RUNTIME')
       ORDER BY CASE validation_status WHEN 'PROMOTED' THEN 0 ELSE 1 END ASC, created_at DESC
       LIMIT 3`
    )
    .all(normId) as Array<{
    snapshot_id: string;
    source: string;
    effective_date: string;
    accepted_count: number;
    validation_status: string;
  }>;

  if (memberIds.length > 0) {
    for (const snap of candidateSnaps) {
      if (snap.accepted_count !== memberIds.length) continue;
      if (fingerprintSnapshot(snap.snapshot_id) === currentFp) {
        return {
          snapshotId: snap.snapshot_id,
          universeId: normId,
          memberIds,
          source: snap.source,
          effectiveDate: snap.effective_date,
        };
      }
    }
  }

  const now = new Date().toISOString();
  const effectiveDate = now.slice(0, 10);
  const uniMeta = db
    .prepare(`SELECT source FROM stock_universes WHERE id = ?`)
    .get(normId) as { source: string } | undefined;
  const source = uniMeta?.source ?? 'RUNTIME_MEMBERSHIP';
  const snapshotId = `msnap_rt_${normId.toLowerCase()}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `INSERT INTO universe_membership_snapshots (
        snapshot_id, universe_id, source, effective_date, raw_row_count,
        accepted_count, excluded_count, duplicate_count, renamed_count,
        unmapped_count, suspended_count, validation_status, validation_notes,
        raw_csv_sha256, is_active, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, 'FROZEN_RUNTIME', ?, ?, 0, ?)`
    ).run(
      snapshotId,
      normId,
      source,
      effectiveDate,
      memberIds.length,
      memberIds.length,
      `Frozen runtime membership snapshot (unverified runtime copy; ${memberIds.length} active members).`,
      currentFp,
      now
    );

    const insRow = db.prepare(`
      INSERT INTO universe_membership_snapshot_rows (
        snapshot_id, universe_id, raw_symbol, canonical_symbol, instrument_id,
        company_name, industry, series, isin, disposition, reason, raw_row_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACCEPTED', NULL, NULL, ?)
    `);
    for (const id of memberIds) {
      const meta = instMap.get(id.toUpperCase());
      const sym = meta?.symbol ?? (id.includes(':') ? id.split(':')[1] : id);
      insRow.run(
        snapshotId,
        normId,
        sym,
        sym,
        id,
        meta?.company_name ?? sym,
        meta?.sector ?? null,
        meta?.series ?? 'EQ',
        meta?.isin ?? null,
        now
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }

  return {
    snapshotId,
    universeId: normId,
    memberIds,
    source,
    effectiveDate,
  };
}

export interface MembershipAuditSummary {
  universeId: string;
  activeMembershipCount: number;
  expectedBounds: { min: number; max: number } | null;
  isVerifiedOfficialImport: boolean;
  snapshotKind: 'OFFICIAL_PROMOTED' | 'FROZEN_RUNTIME' | 'REJECTED' | 'NONE';
  verificationNotice: string | null;
  lastSnapshot: {
    snapshotId: string;
    source: string;
    effectiveDate: string;
    validationStatus: string;
    validationNotes: string | null;
    rawRowCount: number;
    acceptedCount: number;
    excludedCount: number;
    duplicateCount: number;
    renamedCount: number;
    unmappedCount: number;
    suspendedCount: number;
    createdAt: string;
  } | null;
  nonAcceptedSample: Array<{
    rawSymbol: string;
    canonicalSymbol: string;
    isin: string | null;
    series: string | null;
    disposition: string;
    reason: string | null;
  }>;
  meta: UniverseVerificationMeta;
}

export function getMembershipAuditSummary(
  db: DatabaseSync,
  universeId = 'NIFTY_500'
): MembershipAuditSummary {
  const normId = universeId.trim().toUpperCase();
  const meta = getUniverseVerificationMeta(db, normId);
  const snap = db
    .prepare(
      `SELECT * FROM universe_membership_snapshots
       WHERE universe_id = ?
       ORDER BY is_active DESC, created_at DESC LIMIT 1`
    )
    .get(normId) as Record<string, unknown> | undefined;

  let nonAcceptedSample: MembershipAuditSummary['nonAcceptedSample'] = [];
  if (snap?.snapshot_id) {
    const rows = db
      .prepare(
        `SELECT raw_symbol, canonical_symbol, isin, series, disposition, reason
         FROM universe_membership_snapshot_rows
         WHERE snapshot_id = ? AND disposition <> 'ACCEPTED'
         ORDER BY id ASC LIMIT 50`
      )
      .all(String(snap.snapshot_id)) as Array<Record<string, unknown>>;
    nonAcceptedSample = rows.map((r) => ({
      rawSymbol: String(r.raw_symbol),
      canonicalSymbol: String(r.canonical_symbol),
      isin: r.isin ? String(r.isin) : null,
      series: r.series ? String(r.series) : null,
      disposition: String(r.disposition),
      reason: r.reason ? String(r.reason) : null,
    }));
  }

  const rawStatus = snap?.validation_status ? String(snap.validation_status).toUpperCase() : null;
  const isVerifiedOfficialImport = rawStatus === 'PROMOTED' && Number(snap?.is_active ?? 0) === 1;
  const snapshotKind: MembershipAuditSummary['snapshotKind'] =
    rawStatus === 'PROMOTED'
      ? 'OFFICIAL_PROMOTED'
      : rawStatus === 'FROZEN_RUNTIME'
        ? 'FROZEN_RUNTIME'
        : rawStatus === 'REJECTED'
          ? 'REJECTED'
          : 'NONE';

  const verificationNotice = isVerifiedOfficialImport
    ? null
    : snapshotKind === 'FROZEN_RUNTIME'
      ? 'Unverified runtime frozen copy (FROZEN_RUNTIME) — not a promoted official NSE constituent CSV import.'
      : snapshotKind === 'REJECTED'
        ? 'Latest official CSV import was REJECTED; retaining last known membership.'
        : 'No promoted official constituent snapshot recorded for this universe.';

  return {
    universeId: normId,
    activeMembershipCount: meta.memberCount,
    expectedBounds: UNIVERSE_SIZE_BOUNDS[normId] ?? null,
    isVerifiedOfficialImport,
    snapshotKind,
    verificationNotice,
    lastSnapshot: snap
      ? {
          snapshotId: String(snap.snapshot_id),
          source: String(snap.source),
          effectiveDate: String(snap.effective_date),
          validationStatus: String(snap.validation_status),
          validationNotes: snap.validation_notes ? String(snap.validation_notes) : null,
          rawRowCount: Number(snap.raw_row_count ?? 0),
          acceptedCount: Number(snap.accepted_count ?? 0),
          excludedCount: Number(snap.excluded_count ?? 0),
          duplicateCount: Number(snap.duplicate_count ?? 0),
          renamedCount: Number(snap.renamed_count ?? 0),
          unmappedCount: Number(snap.unmapped_count ?? 0),
          suspendedCount: Number(snap.suspended_count ?? 0),
          createdAt: String(snap.created_at),
        }
      : null,
    nonAcceptedSample,
    meta,
  };
}

let lastNifty500RetryMs = 0;

/**
 * Ensures the official Nifty 500 universe is verified and refreshed at most once per day.
 * On transient upstream failure or validation rejection, retains the last verified membership list + age.
 */
export async function ensureVerifiedNifty500Universe(
  db: DatabaseSync,
  options?: { force?: boolean; maxAgeHours?: number; timeoutMs?: number; retryCooldownMs?: number }
): Promise<{
  status: 'VERIFIED_FRESH' | 'REFRESHED' | 'RETAINED_LAST_VERIFIED' | 'FAILED_EMPTY';
  memberCount: number;
  lastVerifiedAt: string | null;
  error?: string;
}> {
  const maxAgeHours = options?.maxAgeHours ?? 24;
  const retryCooldownMs = options?.retryCooldownMs ?? 15 * 60 * 1000;
  const bounds = UNIVERSE_SIZE_BOUNDS.NIFTY_500;
  const before = getUniverseVerificationMeta(db, 'NIFTY_500', maxAgeHours);

  if (!options?.force && !before.isStale && before.memberCount >= bounds.min && before.memberCount <= bounds.max) {
    return {
      status: 'VERIFIED_FRESH',
      memberCount: before.memberCount,
      lastVerifiedAt: before.lastVerifiedAt,
    };
  }

  if (!options?.force && Date.now() - lastNifty500RetryMs < retryCooldownMs) {
    return {
      status: before.memberCount > 0 ? 'RETAINED_LAST_VERIFIED' : 'FAILED_EMPTY',
      memberCount: before.memberCount,
      lastVerifiedAt: before.lastVerifiedAt,
      error: 'Waiting for Nifty Indices retry cooldown',
    };
  }

  lastNifty500RetryMs = Date.now();
  const report = await syncOfficialNiftyUniverses(db, {
    universeIds: ['NIFTY_500', 'NIFTY_50'],
    timeoutMs: options?.timeoutMs ?? 12_000,
  });

  const n500Res = report.results.find((r) => r.universeId === 'NIFTY_500');
  const after = getUniverseVerificationMeta(db, 'NIFTY_500', maxAgeHours);
  if (n500Res?.status === 'VERIFIED' && after.memberCount >= bounds.min && after.memberCount <= bounds.max) {
    return {
      status: 'REFRESHED',
      memberCount: after.memberCount,
      lastVerifiedAt: after.lastVerifiedAt,
    };
  }

  return {
    status: after.memberCount > 0 ? 'RETAINED_LAST_VERIFIED' : 'FAILED_EMPTY',
    memberCount: after.memberCount,
    lastVerifiedAt: after.lastVerifiedAt,
    error: n500Res?.error ?? 'Official Nifty 500 constituent feed unavailable',
  };
}

/**
 * Ensures NIFTY_50 has at least a baseline offline seed ONLY if completely empty.
 * Never overwrites official verified memberships from niftyindices.com.
 */
export function syncStaticIndexMemberships(db: DatabaseSync): void {
  const n50Count = (
    db
      .prepare(`SELECT COUNT(*) as c FROM universe_memberships WHERE universe_id = 'NIFTY_50'`)
      .get() as { c: number }
  ).c;

  if (n50Count > 0) {
    return;
  }

  const now = new Date().toISOString();
  const upsertInst = db.prepare(`
    INSERT INTO instruments (id, symbol, company_name, exchange, series, is_non_equity, listing_status, updated_at)
    VALUES (?, ?, ?, 'NSE', 'EQ', 0, 'ACTIVE', ?)
    ON CONFLICT(id) DO NOTHING
  `);
  const insertMem = db.prepare(`
    INSERT OR IGNORE INTO universe_memberships (universe_id, instrument_id, added_at)
    VALUES (?, ?, ?)
  `);

  db.exec('BEGIN');
  try {
    for (const sym of OFFLINE_FALLBACK_NIFTY_50) {
      const id = `NSE:${sym}`;
      upsertInst.run(id, sym, sym, now);
      insertMem.run('NIFTY_50', id, now);
      insertMem.run('ALL_NSE_EQ', id, now);
    }
    db.prepare(
      `UPDATE stock_universes SET source = 'UNVERIFIED_OFFLINE_SEED', updated_at = ? WHERE id = 'NIFTY_50' AND source <> 'NIFTY_INDICES_OFFICIAL'`
    ).run(now);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getUniverseInstrumentIds(db: DatabaseSync, universeId: string): string[] {
  if (universeId === 'ALL_NSE_EQ') {
    const rows = db
      .prepare(
        `SELECT id FROM instruments WHERE exchange = 'NSE' AND is_non_equity = 0 AND listing_status = 'ACTIVE' ORDER BY symbol ASC`
      )
      .all() as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  if (universeId === 'CUSTOM_WATCHLIST') {
    const wl = db
      .prepare(`SELECT symbols_json FROM watchlists WHERE id = 'default' LIMIT 1`)
      .get() as { symbols_json: string } | undefined;
    if (!wl) return [];
    const symbols = JSON.parse(wl.symbols_json) as string[];
    return Array.from(
      new Set(
        symbols
          .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          .map((s) => (s.includes(':') ? s.trim().toUpperCase() : `NSE:${s.trim().toUpperCase()}`))
      )
    );
  }

  const rows = db
    .prepare(
      `SELECT m.instrument_id FROM universe_memberships m
       JOIN instruments i ON i.id = m.instrument_id
       WHERE m.universe_id = ? AND i.listing_status = 'ACTIVE' AND i.is_non_equity = 0
       ORDER BY i.symbol ASC`
    )
    .all(universeId) as Array<{ instrument_id: string }>;
  return rows.map((r) => r.instrument_id);
}
