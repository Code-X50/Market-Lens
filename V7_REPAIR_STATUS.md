# MarketLens V7.2 follow-up audit

## Sync follow-up on `773b76d`

- The TypeScript check, production build and 91 tests passed on Node 24.22.3. New checks cover worker scheduling, timeout and cooldown handling, incomplete coverage, daily report validation and unverified breakout timing.
- In a controlled 40-stock run with four workers, one in four intraday requests took 400 ms and the others took 15 ms. Elapsed time dropped from 4.35 s to 1.61 s. On the same 497-stock cached data, elapsed time changed from 16.99 s to 14.72 s with zero downloads. The longest observed interval between timer callbacks fell from 16.99 s to 0.39 s. These are single local comparisons. Hosted performance remains unverified.
- The 18 December 2026 scan still analyzed 488 stocks and blocked nine. EMCURE and ALKEM showed post-breakouts using the triggering study's level and the original crossing candle. Missing earlier slots and wick-only crosses cannot establish a fresh breakout.
- The [NSE report](https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_18122026.csv) supplied EQ rows for 496 of 497 symbols. Their open, high, low and close matched the stored Yahoo sample within ₹0.01. Only 51 volumes matched exactly. This source is restricted to single-session RAW daily updates with a matching prior close.
- Desktop and mobile Chromium checks passed on an isolated copy. During a desktop sync, the UI received progress updates, disabled duplicate retries and enabled them again after completion. Live entry delivery stayed off.

## Previous checks

Reviewed GitHub main at `03166e5`. All market-data and storage checks used isolated database copies. The live entry delivery switch remained off.

| Area | Evidence |
| --- | --- |
| Installation and build | The frozen Bun install, TypeScript check, production build and 86 tests passed on Node 24.22.3. Initial JavaScript decreased from 530.13 KB to 310.79 KB with on-demand page loading. |
| Real market scan | The official file had 500 rows. The existing equity filter excluded BAGMANE, BIRET and EMBASSY (series RR). Yahoo supplied 355,505 daily and 258,365 intraday candles across the 497 accepted symbols. A complete scan analyzed 488, blocked nine and left zero pending. |
| Coverage | BHARATCOAL, CLEANMAX, CMPDI, FRACTAL, ICICIAMC, VAML, VEDPOWER, VISL and VOGL had 129–246 daily bars. All fell short of 252. Their listing dates were unverified. |
| Retry integrity | Retrying the nine preserved the snapshot ID and checksum of all 488 analyzed payloads. Another scan of the same completed slot skipped all 497 daily downloads. The synthetic 500-stock test recovered 470 → 480 → 500 analyzed without losing prior rows. |
| Scheduling and storage | Tests cover the publication delay, closing-candle setting, resume scope checks, empty retries, lease ownership and rollback after an injected evaluation write failure. A manual retry can recover a scheduled slot. |
| Replay | The dated ANANDRATHI run verified 756 daily bars and full 30-minute session coverage for December 17, 2026. The first crossing failed. Replay emitted zero live alerts. Trade simulation checks executable fill times, missing bars, gaps, fees and pre-entry price moves. |
| Browser | Headless Chromium at 1440×900 and 390×844 passed login, dashboard, scanner, search, stock details, watchlist add/remove and settings. A filtered CSV downloaded exactly one matching stock on each viewport. |
| Migration | Temporary PostgreSQL 17.12 passed execute and verify-only checks on a 623,129-row inventory including the published scan. The two databases maintain separate schema histories. Changing one target company name failed verification with identical row counts. |

## Limits of verification

The configured PostgreSQL endpoint refused a connection. The application still serves requests from SQLite. A live provider check verified Yahoo and TejHQ. DataCedar returned incomplete raw observations for an adjusted intraday sample, and IndianAPI returned HTTP 404 for the RELIANCE intraday request. EODHD and Alpha Vantage returned no usable sample rows. BharatStock remains unconnected. Fallback routing also has deterministic tests with simulated responses.

TradingView equivalence, continuous operation on the deployed host, and external entry delivery have not been verified. The replay and scanner checks do not establish profitability.

---

## Archived V7.1 repair record

**Audited Baseline Reference**: `Code-X50/Market-Lens` (`d937fe4d234fae2169aac414489426d53c6b863c`)
**Runtime Verified**: Node `v22.24.0`, Bun `1.4.5`, Vite `8.4.4`, TypeScript `7.0.2`

## Phase Progress
- [x] **Phase 0**: Inspected full codebase (`src/`, `server/`, `scripts/`, `tests/`), reproduced audited defects with regression tests for Bug A (50-symbol truncation on `Q001..Q500`) and Bug B (`TIMINGTEST` R:R ~0.73 rejection + valid positive control).
- [x] **Phase 1**: Single deterministic entry decision (`server/quant/v7/evaluator.ts`), pre-state risk enforcement (`computePreDecisionRisk`, raw unrounded R:R, `maxAllowedEntryPrice`, `revalidateEntryAtDelivery`), common injected `now` clock across 1D/1W/2H/30M aggregation, chronological 30M bar-by-bar replay with missing-slot & ambiguity guards, Watch vs Live-Trigger separation (`coverage.ts`), atomic single-transaction persistence (`v7_alert_outbox`, separate dedupe keys, monotonic trailing stops, independent exit monitoring).
- [x] **Phase 2**: Storage backend abstraction (`server/database/storage.ts`, `server/database/pg.ts`, `server/database/db.ts`, `scripts/migrate-sqlite-to-pg.ts` dry-run verified), official membership ingestion with per-index bounds, CSV disposition auditing, `<= 20%` churn guard, and snapshot freezing (`server/universe/universes.ts`), complete removal of silent 50-symbol truncation, durable `v7_scan_runs` + `v7_scan_work_items` with active-run reuse, cancel/resume, and `UNIVERSE` vs `PRIORITY_EXTERNAL` isolation (`server/quant/v7/syncEngine.ts`).
- [x] **Phase 3**: Unified NSE calendar (`getSession2hBucketsForDate` derived from canonical 30M session slots in `server/jobs/calendar.ts`), unified scheduler heartbeat & active-run coordination (`server/jobs/scheduler.ts`), startup crash recovery (`recoverInterruptedV7Runs` in `server.ts`), honest shared `ProviderManager` (never optimistic `READY` without live probe; `BHARATSTOCK` explicitly listed as `UNCONNECTED` and excluded from sync routing).
- [x] **Phase 4**: V7.1 research defaults (`server/quant/v7/config.ts`), Trend Strength (sum=100) & Early Opportunity Score (sum=100) decomposition with explicit `unknown` flagging for missing market/sector inputs, scoped Universe Breadth & Sector Ranking with explicit `validCoverageCount / membershipCount` denominator and `<80%` `coverageNotice`, honest TradingView parity harness.
- [x] **Phase 5**: Strictly read-only scoped LEFT JOIN Dashboard/Scanner/Coverage/Export routes (`server/routes/v7Routes.ts`), Scanner default `All Symbols` with server pagination, alphabetical A–Z range buttons, sort order, and formula-safe full filtered CSV export (`src/pages/MarketScanner.tsx`), Dashboard snapshot/partition/breadth/suppression strip (`src/pages/Dashboard.tsx`), Stock Details gated risk & score breakdown (`src/pages/StockDetails.tsx`), Settings Storage Health, Official Membership Audit, Durable Runs & Scheduler Heartbeat, Provider Health + Live Probe, CSV Import, and V7.1 Parameters diff (`src/pages/Settings.tsx`).
- [x] **Phase 6**: Causal `scripts/eval-v7.ts` with CLI flags (`--symbol`, `--from`, `--to`, `--as-of`, `--anandrathi-dated`, `--skip-case-e`, `--json`), common injected clock across V6 & V7 replay, ESM `__dirname` fix in `vite.config.ts`, all 12 Acceptance Tests (`AT-01` through `AT-12`), and headless Chromium visual/interactive verification via `playwright-cli`.

## Acceptance Test Coverage Map (12 / 12 Automated & Passing)
- **AT-01** (`tests/v7/v7-acceptance-storage-runs.test.ts`): Fail-closed storage config validation, secret redaction, SQLite-to-Postgres dry-run migrator audit.
- **AT-02** (`tests/v7/v7-acceptance-storage-runs.test.ts`): Official membership per-index bounds, CSV disposition audit, `>20%` churn rejection & retention of last good membership.
- **AT-03** (`tests/v7/v7-acceptance-storage-runs.test.ts` + `tests/v7/v7-audit-repro.test.ts`): Durable 500-symbol run, crash/resume only remaining items, isolation of external priority symbols, ignoring legacy `maxSymbols: 50`.
- **AT-04** (`tests/v7/v7-acceptance-pipeline-and-replay.test.ts`): Scheduler heartbeat & backlog persistence, active-run coordination, startup recovery (`recoverInterruptedV7Runs`), NSE 2H/30M calendar alignment, honest provider health (`CONFIGURED_UNVERIFIED` / `BHARATSTOCK: UNCONNECTED`).
- **AT-05** (`tests/v7/v7-acceptance-storage-runs.test.ts`): Strictly read-only scoped GET `/api/v7/dashboard`, `/scanner`, `/coverage`, server pagination, formula-safe CSV export.
- **AT-06** (`tests/v7/v7-acceptance-entry-and-coverage.test.ts`): Watch vs Trigger separation and intraday coverage blockers (missing slots, internal gap, stale 2H, non-final, future availability, cached snapshot).
- **AT-07** (`tests/v7/v7-acceptance-entry-and-coverage.test.ts`): Exact positive control (`pivot 110`, `trigger 100`, `inv 98`, `R:R 3.0`), restart idempotency, and `"Triggered earlier"`.
- **AT-08** (`tests/v7/v7-acceptance-entry-and-coverage.test.ts`): Single-variable rejection matrix, `0.73` R:R regression, exact R:R boundary, zero outbox records on rejection, delivery revalidation.
- **AT-09** (`tests/v7/v7-acceptance-entry-and-coverage.test.ts`): Separate dedupe keys (setup vs entry vs exit), replay zero live alerts, monotonic trailing stop across scans/restart, independent exit monitoring.
- **AT-10** (`tests/v7/v7-acceptance-pipeline-and-replay.test.ts`): Trend/Opportunity weight sum = 100, explicit `unknown` flagging on missing market/sector inputs, scoped breadth `coverageNotice`.
- **AT-11** (`tests/v7/v7-acceptance-pipeline-and-replay.test.ts`): Read-only operational routes (`/storage-health`, `/membership-audit`, `/runs`), zero secret leakage, honest TradingView parity (`NOT_YET_VERIFIED`).
- **AT-12** (`tests/v7/v7-acceptance-pipeline-and-replay.test.ts` + `scripts/eval-v7.ts`): Strict causal invariance (zero future leakage, zero live alerts) & honest dated `NSE:ANANDRATHI` verification.

## Verification Evidence
- `node --import tsx --test tests/*/*.test.ts`: **65 pass, 0 fail** (4 suites, 65 tests).
- `npm run lint` (`tsc --noEmit`): **exit 0** (0 errors).
- `npm run build` (`vite build`): **exit 0** (0 errors, 0 warnings after ESM `__dirname` fix in `vite.config.ts`).
- `npx tsx scripts/migrate-sqlite-to-pg.ts --dry-run`: **exit 0** against `./data/marketlens.db` (69,356 rows audited).
- `npx tsx scripts/eval-v7.ts --anandrathi-dated --skip-case-e`: **VERIFIED** on real NSE `ANANDRATHI` bars (`756` daily bars `2023-11-24..2026-12-17`, `13` real 30M bars on `2026-12-17`, `0` live alerts emitted): `2026-12-14` EOD `PREPARING` (`pivot ₹2474.90`, `maxEntry ₹2444.40`), `2026-12-15` `NEUTRAL`, `2026-12-16` `FAILED_BREAKOUT`, `2026-12-17` 09:45–10:15 IST `PREPARING` (`maxEntry ₹2415.75`), 10:45 IST jump to `₹2433.50` cleanly rejected by pre-decision risk guard (`riskValid=false`), 15:30 IST `FRESH_BREAKOUT` (`₹2509.00`).
- Browser verification (`playwright-cli`, headless Chromium `1440x900`): Verified Dashboard, Market Scanner, Stock Details (`ANANDRATHI`), and Settings screens with 0 console errors and 0 warnings; caught and fixed real runtime breadth contract mismatch on Dashboard and membership audit field mismatch on Settings.

## Honest External / Unverified Checks
- **Live PostgreSQL Server (`DB_BACKEND=postgres`)**: **UNVERIFIED** — no live PostgreSQL instance (`DATABASE_URL`) is provisioned in this container. Structural schema/migration SQL, fail-closed config validation, secret redaction, and dry-run SQLite audit were verified; live PostgreSQL cutover requires configuring `DATABASE_URL` and running `npx tsx scripts/migrate-sqlite-to-pg.ts`.
- **Live Paid Provider API Keys (`DATACEDAR`, `INDIANAPI`, `ALPHAVANTAGE`, `EODHD`, `BHARATSTOCK`)**: **UNVERIFIED / UNCONNECTED** — reported honestly in `/api/providers/status` (`CONFIGURED_UNVERIFIED`, `KEY_NOT_CONFIGURED`, or `BHARATSTOCK: UNCONNECTED`).

---

# MarketLens V7.2 Maintenance Release Progress

**GitHub Revision Comparison (`Code-X50/Market-Lens@d3f5c055620acb2d74a4f44e582fb4c16bb8f214`)**: **UNVERIFIED** (no `.git` checkout or GitHub access in container; working directly in current Build workspace).
**Environment**: Node `v22.24.0`, npm `10.9.9`, Bun `1.4.5`, Vite `8.4.4`, TypeScript `7.0.2`.

## Stage 1 — Clean Installation, Startup & Database Safety [DONE]
- **Changed Files**: `package.json`, `bun.lock`, `server/database/db.ts`, `server/database/storage.ts`, `server.ts`, `src/v7Types.ts`, `src/pages/Settings.tsx`, `tests/v7/v7-v72-stage1-storage-packaging.test.ts`.
- **Key Fixes**:
  - Declared `pg` in `dependencies`, `@types/pg` in `devDependencies`, removed redundant `esbuild ^0.25.0` pin, and regenerated `bun.lock`.
  - Removed destructive SQLite corruption deletion; added 16-byte header + read-only `PRAGMA quick_check` preflight so corrupted `.db`, `-wal`, and `-shm` files remain byte-for-byte untouched and initialization halts with backup/restore guidance.
  - Kept SQLite default when `DATABASE_URL` alone is set; failed closed on explicit `DB_BACKEND=postgres` (`UNSUPPORTED_FAIL_CLOSED`) without creating a blank fallback DB.
  - Distinguished `connected`, `restartTested` (tracked via distinct process boot IDs in `server.ts`), and `durableStorageVerified` (requires explicit durable-volume attestation + restart evidence) in `/api/v7/storage-health` and Settings UI.
- **Commands & Results**:
  - `node --import tsx --test tests/v7/v7-v72-stage1-storage-packaging.test.ts`: **4 pass, 0 fail**.
  - Clean temp-dir `bun install --frozen-lockfile`: **PASS**.
  - Clean temp-dir `npm install --package-lock-only --no-audit --no-fund` (no `--force` / `--legacy-peer-deps`): **PASS**.
  - `npm run lint` & `npm run build` + browser bundle scan: **PASS** (zero credentials in `dist/assets/`).
  - `NODE_ENV=production node server.ts` Boot 1 -> Boot 2 smoke test: **PASS** (`/api/health` 200, `/api/auth/login` 200, `/api/v7/storage-health` Boot 1 `restartTested=false` -> Boot 2 `restartTested=true`, `durableStorageVerified=false`).
  - Live PostgreSQL server test: **UNVERIFIED** (no local PostgreSQL binary/service provisioned).
- **Remaining**: Stages 2, 3, 4, 5, 6.

## Stage 2 — Early-Entry Eligibility, Risk & Event Age [DONE]
- **Changed Files**: `server/quant/v7/types.ts`, `server/quant/v7/evaluator.ts`, `server/quant/v7/persistence.ts`, `server/quant/v7/syncEngine.ts`, `tests/v7/v7-v72-stage2-signal-risk-age.test.ts`, `tests/v7/v7-acceptance-entry-and-coverage.test.ts` (strengthened valid fixture with real `armingTime`), `tests/v7/v7-evaluator.test.ts` (strengthened valid fixture with real `armingTime`), `tests/v7/v7-system.test.ts` (attached valid armed plan to stub evaluation).
- **Key Fixes**:
  - Enforced strict arming invariant (`watchOnlyIncomplete === false`, finite `armingTime >= createdAt`, bar `candleStart >= armingTime`) across `ACTIVE` plan walks, `TRIGGERED` same-bar reruns, delivery revalidation, and persistence outbox writes; allowed one-time freeze of 3-bar 30M trigger & `armingTime` when adequate intraday bars return without moving already-armed triggers/pivots/stops/expiries.
  - Hardened `computePreDecisionRisk` to fail closed under `enforceTriggerCeilings: true` when `trigger`, `referenceAtr`, or `priorCompletedDailyEma21` is missing; stored `priorCompletedDailyEma21` on `V7RiskCalculation` for `revalidateEntryAtDelivery`.
  - Rechecked saved `ACTIVE` plans (and new candidates) at the lowest valid tick strictly above trigger (`trigger + tick`), removing structural risk failures (`360ONE`, `ABB`) from actionable `PREPARING` with clear risk blockers while preserving plan history and keeping valid below-trigger plans (`ACE`) in `PREPARING`.
  - Fixed `FRESH_BREAKOUT` identity & immutable `originalBreakoutTime` (from persisted `FRESH_BREAKOUT` events or first breakout 30M bar); only classifies `FRESH_BREAKOUT` on that original breakout bar, transitioning later bars (`ANANDTEST` Dec 18 11:47 / 14:17 IST) to `POST_BREAKOUT`/`BREAKOUT_RETEST`/`FAILED_BREAKOUT`/`EXTENDED` while preserving original timestamp and true age (`20h ago`, `22h ago`, never resetting to `2m ago`).
  - Added `processOutboxEntryDelivery` boundary helper enforcing `V7_LIVE_ENTRY_DELIVERY_ENABLED=false` (`SUPPRESSED_DEV`), `QUEUE_ONLY_NO_SENDER`, and live revalidation before any sender invocation.
- **Commands & Results**:
  - `node --import tsx --test tests/v7/v7-v72-stage2-signal-risk-age.test.ts`: **4 pass, 0 fail**.
  - `node --import tsx --test tests/*/*.test.ts`: **73 pass, 0 fail** (all 65 prior tests retained + 8 new V7.2 regression tests).
- **Remaining**: Stages 3, 4, 5, 6.

## Stage 3 — Preserve Full Scan When Retrying Missing Data [DONE]
- **Changed Files**: `server/database/db.ts`, `server/quant/v7/persistence.ts`, `server/quant/v7/syncEngine.ts`, `server/routes/v7Routes.ts`, `server/universe/universes.ts`, `src/App.tsx`, `src/pages/Settings.tsx`, `tests/v7/v7-v72-stage3-snapshot-publication.test.ts`.
- **Key Fixes**:
  - Added additive `v7_published_snapshots` table and `adjustment_mode` column on `v7_scan_runs` (migration `4: v7_2_atomic_published_snapshots`).
  - Added atomic `publishFullV7Snapshot` (rejects older targetCandles / older workers) and `publishMergedRetryV7Snapshot` (merges ONLY recovered rows for identical universe, membershipSnapshotId, targetCandle, adjustmentMode, and configVersion; keeps unchanged rows verbatim with exact original timestamps/prices/provenance; retains prior snapshot untouched when 0 symbols recover).
  - Prevented `SINGLE_SYMBOL` and `RETRY_MISSING` from marking `is_complete_snapshot = 1` or displacing full-universe published snapshots; tightened `onlyMissing` resolution against published snapshots and threaded injectable `now` / `targetCandle` through `runV7SyncAndScan`.
  - Updated `freezeUniverseMembershipSnapshot` to fingerprint sorted constituent identities (`instrumentId|symbol|series|isin`) before reusing snapshots, fixing both Stage 3 retry snapshot identity stability and Stage 5 substitution detection.
  - Added HTTP 400 validation for mismatched `runId` across `/api/v7/dashboard`, `/scanner`, `/scanner/export.csv`, and `/coverage`; kept empty `CUSTOM_WATCHLIST` strictly at 0 rows; added React Query invalidation in `App.tsx` and `Settings.tsx` when background sync finishes or active `runId` updates.
- **Commands & Results**:
  - `node --import tsx --test tests/v7/v7-v72-stage3-snapshot-publication.test.ts`: **1 pass, 0 fail** (reproduced failure first, then verified full 500-symbol `470/30 -> 480/20 -> 500/0` merge, row immutability, CSV 500 rows, `SINGLE_SYMBOL` non-displacement, HTTP 400 mismatched `runId`, empty watchlist 0 rows, and changed-slot partial retention).
  - `node --import tsx --test tests/*/*.test.ts`: **74 pass, 0 fail**.
- **Remaining**: Stages 4, 5, 6.

## Stage 4 — Repair Scheduling, Interrupted Work & Provider Use [DONE]
- **Changed Files**: `server/jobs/calendar.ts`, `server/providers/yahoo.ts`, `server/providers/manager.ts`, `server/quant/v7/syncEngine.ts`, `server/jobs/scheduler.ts`, `tests/v7/v7-v72-stage4-scheduler-leases-providers.test.ts`, `tests/v7/v7-acceptance-pipeline-and-replay.test.ts` (updated `AT-04` to canonical `ANALYZED`/`IN_PROGRESS`/`RETRY_SCHEDULED` work states replacing defective `RUNNING`/`RETRY_DUE`), `tests/automation/v5-automation.test.ts` (updated `Test C` to assert unified V7 `v7RunId` with zero legacy `scan_jobs` double-scan).
- **Key Fixes**:
  - Unified NSE daily/weekly finalization boundaries (`DAILY_SESSION_BOUNDARIES_IST`, `isDailyCandleFinalAt`, `isWeeklyBarFinalAt`) in `server/jobs/calendar.ts` and shared them with `server/providers/yahoo.ts`.
  - Removed legacy `startMarketSyncJob`/`startMarketScanJob` double-download from `runAutomated30mCycle`, switched idempotency and status reporting to authoritative `v7_published_snapshots` / `v7_scan_runs`, aligned scheduler backlog SQL to canonical work-item states, and required actual V7 slot completion (never `NIFTY50` candle alone) before certifying `candleSynced`.
  - Tightened work-item lease to `DEFAULT_WORK_LEASE_MS = 60_000`, added owner-fenced `commitFencedV7WorkItem` before persisting evaluations, aligned crash recovery (`recoverInterruptedV7Runs`) to canonical `IN_PROGRESS -> RETRY_SCHEDULED` without disturbing live unexpired leases.
  - Routed V7 daily, 30m, and benchmark fetches through managed `providerManager.fetchV7*` with telemetry/429-cooldown recording and strict OHLCV & timeframe validation (rejecting malformed OHLCV and EOD-substituted-for-30m bars without synthesizing prices).
- **Commands & Results**:
  - `node --import tsx --test tests/v7/v7-v72-stage4-scheduler-leases-providers.test.ts`: **3 pass, 0 fail**.
  - `node --import tsx --test tests/*/*.test.ts`: **77 pass, 0 fail**.
- **Remaining**: Stages 5, 6.

## Stage 5 — UI Parameters, Inactive Controls, Sorting, Membership & Breadth Accuracy [DONE]
- **Changed Files**: `server/quant/v7/config.ts`, `server/quant/v7/persistence.ts`, `server/quant/v7/coverage.ts`, `server/quant/v7/types.ts`, `server/quant/v7/evaluator.ts`, `server/universe/universes.ts`, `server/routes/v7Routes.ts`, `src/v7Types.ts`, `src/pages/Settings.tsx`, `src/pages/Dashboard.tsx`, `src/components/V7EvaluationList.tsx`, `src/pages/StockDetails.tsx`, `src/pages/MarketScanner.tsx`, `tests/v7/v7-v72-stage5-ui-membership-breadth.test.ts`, `tests/v7/v7-evaluator.test.ts` (replaced defective expectation that unknown `listingDate` implies `NEWLY_LISTED` with a stronger test verifying unknown `listingDate` -> `MISSING_HISTORY` and verified ISO `listingDate` -> `NEWLY_LISTED`).
- **Key Fixes**:
  - Added additive migration `migrateUntouchedLegacyV7Parameters` so untouched legacy V7.0 defaults migrate to V7.2 research defaults while preserving v1 for rollback and leaving any custom user overrides untouched; added strict finite/range/order validation (`validateV7SetupParams`, HTTP 400 on `PUT /api/v7/parameters`).
  - Removed inactive Settings controls (`tightBaseMaxDistanceToPivotPct`, `pullbackMaxAtrFromEma21`, `triggerMinVolMultiple`), exposed active `tightBaseMaxDistanceAtr`, `pullbackTouchAtr`, `triggerMaxAtrAboveTrigger`, and changed `Defaults` to a draft-only action requiring `Save Parameters` to persist.
  - Aligned Dashboard and Scanner sorting (`STATUS_PRECEDENCE` -> `earlyOpportunityScore DESC` -> `trendStrength DESC` -> `symbol ASC`) and labeled Opportunity/Trend scores clearly as deterministic rankings (0–100), not win probabilities.
  - Distinguished `OFFICIAL VERIFIED (PROMOTED)` from `UNVERIFIED RUNTIME COPY (FROZEN_RUNTIME)` in membership audit & Settings; required verified ISO `listingDate` for `NEWLY_LISTED`.
  - Updated Universe Breadth to use per-metric valid denominators (`ema21 >= 21`, `sma50 >= 50`, `sma200 >= 200`), separate `unchanged` vs `missingPriceCount`, disclose `WATCH_ELIGIBLE_ONLY` trend basis, and require a valid mapped sector index with `>= 20` aligned sessions before awarding Sector-RS credit.
- **Commands & Results**:
  - `node --import tsx --test tests/v7/v7-v72-stage5-ui-membership-breadth.test.ts`: **4 pass, 0 fail** (reproduced all 4 failures prior to fix, then verified passing).
  - `node --import tsx --test tests/*/*.test.ts`: **81 pass, 0 fail**.
- **Remaining**: Stage 6.

## Stage 6 — Correct Replay & Full Verification [DONE]
- **Changed Files**: `scripts/eval-v7.ts`, `tests/v7/v7-v72-stage6-replay.test.ts`, `server/providers/manager.ts` (strict TS narrowing for `durationMinutes`), `server/quant/v7/persistence.ts` (strict `SQLInputValue` coercion in `publishMergedRetryV7Snapshot`).
- **Key Fixes**:
  - Removed silent 4% structural stop widening (`Math.min(args.stopPrice, entryPrice * 0.96)`) in `simulateReplayTrade`; original structural stop is preserved verbatim and gap-below-stop entries are rejected (`INVALIDATED_BY_GAP`).
  - Added `resolveExecutableReplayFill` requiring a finalized 30M bar opening strictly at/after `signalTime + publicationDelayMs + deliveryLatencyMs` (never filling on already-elapsed bar opens), marking missing fills `EXECUTION_UNAVAILABLE`, and reporting `nextDayOpen` separately.
  - Modeled `GAP_STOP_LOSS`, `GAP_TARGET`, `AMBIGUOUS_STOP_FIRST` (`ambiguousBar: true`), `UNRESOLVED_OPEN` (`resolved: false`), per-side slippage, and round-trip fees consistently across `netReturnPct`, `rMultiple`, and `netRMultiple`.
  - Filtered replay inputs strictly to finalized bars (`isFinal !== false`), preserved triggered/terminal plan & event history across consecutive bars (`existingPlansHistory`, `existingEvents`), ensured future-row invariance, and exposed structured `diagnostics` on `DatedReplayReport`.
- **Final Verification Commands & Results**:
  - `node --import tsx --test tests/*/*.test.ts`: **84 pass, 0 fail** (all 65 prior tests retained + 19 new V7.2 regression tests across Stages 1–6).
  - `npm run lint` (`tsc --noEmit`) & `npm run build` (`vite build`): **PASS (0 errors)**, co-executed after final edits.
  - `SQLITE_PATH=<tmp-copy> node --import tsx scripts/eval-v7.ts --anandrathi-dated --skip-case-e`: **VERIFIED** (`756` daily bars, `13` real 30M bars on `2026-12-17`, `0` live alerts emitted): earliest watch & arming `2026-12-14T10:05:00.000Z` (`PREPARING`, `pivot ₹2474.90`, `trigger ₹2435.00`, `stop ₹2424.10`, `RR 3.64`), first crossing `2026-12-15T04:45:00.000Z` (`FAILED`, 2H CE bearish), `2026-12-16` `FAILED_BREAKOUT` (`₹2400.10`), `2026-12-17` terminal `FAILED_CROSSING` preserved across 30M bars (no next-day rearm) ending `POST_BREAKOUT` (`₹2509.00`), `simulatedAlertsCount: 2`, `planHistoryCount: 1`, `missingRealBarsNote: null`.
  - `SQLITE_PATH=<tmp-copy> node --import tsx scripts/migrate-sqlite-to-pg.ts --dry-run`: **PASS** (`69,361` SQLite rows inventoried, `schema_migrations=4`, Postgres target `NOT_CONFIGURED` / `UNVERIFIED`).
  - Before/After isolated copy re-evaluation (`497` symbols at Dec 18 14:17 IST with migrated V7.2 defaults v2): `PREPARING` `6 -> 5` (`ABB` removed to `NEUTRAL`), `FRESH_BREAKOUT` `1 -> 0` (`ANANDRATHI` -> `POST_BREAKOUT`), `EARLY_ENTRIES` `0 -> 0`, `BREAKOUTS_AND_RETESTS` `1 -> 4`, `OTHER` `490 -> 488`.
  - Headless Chromium (`playwright-cli`) smoke check at `1440x900` & `390x844` across Dashboard, Market Scanner, Watchlist, and Settings: **PASS (0 console errors, 0 warnings)**; `/api/health` on port `3000` **200 OK**.
- **Unverified External Checks**:
  - GitHub revision comparison (`Code-X50/Market-Lens@d3f5c055620acb2d74a4f44e582fb4c16bb8f214`): **UNVERIFIED** (no `.git`/GitHub access in container).
  - Live PostgreSQL server (`DB_BACKEND=postgres`): **UNVERIFIED** (no local PostgreSQL service; fails closed cleanly without blank fallback).
  - Live paid provider API keys: **UNVERIFIED / UNCONNECTED**.
- The follow-up audit above supersedes this earlier completion assessment.
