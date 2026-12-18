import type { DatabaseSync } from 'node:sqlite';

/**
 * Official Nifty Indices CSV constituent feeds (https://www.niftyindices.com/).
 * Used to keep official NSE index universes verified, deduplicated, and free of stale members.
 */
export const OFFICIAL_NIFTY_INDEX_FEEDS: ReadonlyArray<{
  universeId: string;
  name: string;
  url: string;
}> = [
  {
    universeId: 'NIFTY_50',
    name: 'Nifty 50',
    url: 'https://www.niftyindices.com/IndexConstituent/ind_nifty50list.csv',
  },
  {
    universeId: 'NIFTY_100',
    name: 'Nifty 100',
    url: 'https://www.niftyindices.com/IndexConstituent/ind_nifty100list.csv',
  },
  {
    universeId: 'NIFTY_200',
    name: 'Nifty 200',
    url: 'https://www.niftyindices.com/IndexConstituent/ind_nifty200list.csv',
  },
  {
    universeId: 'NIFTY_500',
    name: 'Nifty 500',
    url: 'https://www.niftyindices.com/IndexConstituent/ind_nifty500list.csv',
  },
  {
    universeId: 'NIFTY_MIDCAP',
    name: 'Nifty Midcap 150',
    url: 'https://www.niftyindices.com/IndexConstituent/ind_niftymidcap150list.csv',
  },
  {
    universeId: 'NIFTY_SMALLCAP',
    name: 'Nifty Smallcap 250',
    url: 'https://www.niftyindices.com/IndexConstituent/ind_niftysmallcap250list.csv',
  },
];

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

export interface OfficialConstituentRow {
  symbol: string;
  companyName: string;
  industry: string | null;
  series: string;
  isin: string | null;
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
 * Parses an official Nifty Indices constituent CSV (`Company Name,Industry,Symbol,Series,ISIN Code`).
 * Deduplicates by Symbol & ISIN and filters out placeholder/non-equity rows without truncating valid constituents.
 */
export function parseNiftyIndicesConstituentCsv(csvText: string): OfficialConstituentRow[] {
  const lines = csvText
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return [];

  const header = parseCsvLine(lines[0]).map((h) => h.toLowerCase());
  const idxCompany = header.findIndex((h) => h.includes('company'));
  const idxIndustry = header.findIndex((h) => h.includes('industry') || h.includes('sector'));
  const idxSymbol = header.findIndex((h) => h === 'symbol');
  const idxSeries = header.findIndex((h) => h === 'series');
  const idxIsin = header.findIndex((h) => h.includes('isin'));

  if (idxSymbol === -1) return [];

  const seenSymbols = new Set<string>();
  const seenIsins = new Set<string>();
  const rows: OfficialConstituentRow[] = [];

  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    const rawSym = (cols[idxSymbol] ?? '').trim().toUpperCase();
    if (!rawSym || rawSym.startsWith('DUMMY')) continue;
    const series = (idxSeries >= 0 ? cols[idxSeries] : 'EQ')?.trim().toUpperCase() || 'EQ';
    const companyName = (idxCompany >= 0 ? cols[idxCompany] : rawSym)?.trim() || rawSym;
    const industry = idxIndustry >= 0 && cols[idxIndustry]?.trim() ? cols[idxIndustry].trim() : null;
    const isin = idxIsin >= 0 && cols[idxIsin]?.trim() ? cols[idxIsin].trim().toUpperCase() : null;

    if (detectNonEquity(rawSym, series, companyName)) continue;
    if (seenSymbols.has(rawSym)) continue;
    if (isin && seenIsins.has(isin)) continue;

    seenSymbols.add(rawSym);
    if (isin) seenIsins.add(isin);
    rows.push({
      symbol: rawSym,
      companyName,
      industry,
      series,
      isin,
    });
  }

  return rows;
}

export interface OfficialUniverseSyncReport {
  syncedAt: string;
  results: Array<{
    universeId: string;
    name: string;
    status: 'VERIFIED' | 'FAILED';
    constituentCount: number;
    staleRemoved: number;
    error?: string;
  }>;
}

/**
 * Fetches verified official NSE index constituents directly from niftyindices.com,
 * deduplicates instruments by Symbol/ISIN, updates metadata (company name, sector, ISIN),
 * replaces stale index memberships cleanly, and preserves user watchlists.
 */
export async function syncOfficialNiftyUniverses(
  db: DatabaseSync,
  options?: { universeIds?: string[]; timeoutMs?: number }
): Promise<OfficialUniverseSyncReport> {
  const now = new Date().toISOString();
  const timeoutMs = options?.timeoutMs ?? 12000;
  const targets =
    options?.universeIds && options.universeIds.length > 0
      ? OFFICIAL_NIFTY_INDEX_FEEDS.filter((f) => options.universeIds!.includes(f.universeId))
      : OFFICIAL_NIFTY_INDEX_FEEDS;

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
          constituentCount: 0,
          staleRemoved: 0,
          error: `HTTP ${res.status}`,
        });
        continue;
      }

      const csv = await res.text();
      const parsed = parseNiftyIndicesConstituentCsv(csv);
      if (parsed.length < 20) {
        results.push({
          universeId: feed.universeId,
          name: feed.name,
          status: 'FAILED',
          constituentCount: parsed.length,
          staleRemoved: 0,
          error: `Unexpectedly small constituent CSV (${parsed.length} rows)`,
        });
        continue;
      }

      const existingRows = db
        .prepare(`SELECT instrument_id FROM universe_memberships WHERE universe_id = ?`)
        .all(feed.universeId) as Array<{ instrument_id: string }>;
      const newIds = new Set(parsed.map((r) => `NSE:${r.symbol}`));
      let staleRemoved = 0;
      for (const ex of existingRows) {
        if (!newIds.has(ex.instrument_id)) staleRemoved++;
      }

      db.exec('BEGIN');
      try {
        // Reconcile ISIN symbol renames without duplicating instruments or losing history
        const findByIsin = db.prepare(
          `SELECT id, symbol FROM instruments WHERE isin = ? AND exchange = 'NSE' AND id <> ? LIMIT 1`
        );
        const markInactive = db.prepare(
          `UPDATE instruments SET listing_status = 'RENAMED', updated_at = ? WHERE id = ?`
        );

        // Cleanly replace stale memberships after verified fetch
        db.prepare(`DELETE FROM universe_memberships WHERE universe_id = ?`).run(feed.universeId);
        for (const row of parsed) {
          const id = `NSE:${row.symbol}`;
          if (row.isin) {
            const renamed = findByIsin.get(row.isin, id) as { id: string; symbol: string } | undefined;
            if (renamed) {
              markInactive.run(now, renamed.id);
              db.prepare(`DELETE FROM universe_memberships WHERE universe_id = ? AND instrument_id = ?`).run(
                feed.universeId,
                renamed.id
              );
            }
          }
          upsertInst.run(id, row.symbol, row.companyName, row.isin, row.series, row.industry, now);
          insertMem.run(feed.universeId, id, now);
          insertMem.run('ALL_NSE_EQ', id, now);
        }
        db.prepare(
          `UPDATE stock_universes SET source = 'NIFTY_INDICES_OFFICIAL', updated_at = ? WHERE id = ?`
        ).run(now, feed.universeId);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }

      results.push({
        universeId: feed.universeId,
        name: feed.name,
        status: 'VERIFIED',
        constituentCount: parsed.length,
        staleRemoved,
      });
    } catch (err) {
      results.push({
        universeId: feed.universeId,
        name: feed.name,
        status: 'FAILED',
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
  isOfficialVerified: boolean;
  isStale: boolean;
}

export function getUniverseVerificationMeta(
  db: DatabaseSync,
  universeId = 'NIFTY_500',
  maxAgeHours = 24
): UniverseVerificationMeta {
  const row = db
    .prepare(`SELECT id, source, updated_at FROM stock_universes WHERE id = ? LIMIT 1`)
    .get(universeId) as { id: string; source: string; updated_at: string } | undefined;
  const countRow = db
    .prepare(
      `SELECT COUNT(*) as c FROM universe_memberships m
       JOIN instruments i ON i.id = m.instrument_id
       WHERE m.universe_id = ? AND i.listing_status = 'ACTIVE' AND i.is_non_equity = 0`
    )
    .get(universeId) as { c: number };

  const isOfficialVerified = row?.source === 'NIFTY_INDICES_OFFICIAL' && countRow.c >= 400;
  const updatedMs = row?.updated_at ? Date.parse(row.updated_at) : 0;
  const ageHours = updatedMs > 0 ? (Date.now() - updatedMs) / 3_600_000 : Infinity;

  return {
    universeId,
    memberCount: countRow.c,
    source: row?.source ?? 'UNKNOWN',
    lastVerifiedAt: row?.source === 'NIFTY_INDICES_OFFICIAL' ? row.updated_at : null,
    isOfficialVerified,
    isStale: !isOfficialVerified || ageHours > maxAgeHours,
  };
}

let lastNifty500RetryMs = 0;

/**
 * Ensures the official Nifty 500 universe is verified and refreshed at most once per day.
 * On transient upstream failure, retains the last verified membership list + verification date
 * without truncating or overwriting existing valid constituents.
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
  const before = getUniverseVerificationMeta(db, 'NIFTY_500', maxAgeHours);

  if (!options?.force && !before.isStale && before.memberCount >= 400) {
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
  if (n500Res?.status === 'VERIFIED' && after.memberCount >= 400) {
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
    // Already populated (either official verified or previously seeded); do not overwrite or inject stale rows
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
