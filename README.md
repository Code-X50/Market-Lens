# MarketLens V5 — Autonomous Nifty 500 30M Quantitative Swing Scanner (NSE)

MarketLens is a deterministic quantitative stock scanner and multi-indicator research terminal for Indian equities (**NSE · INR · Asia/Kolkata**), operating on **completed 30-minute (`30m`) NSE session candles** targeting a **1–3 trading-day swing horizon**, with **24×7 autonomous Nifty 500 synchronization and scanning**.

## Core Architecture
- **Canonical NSE 30M Session Engine (`09:15–15:30 IST`)**: 13 canonical slots (`09:15, 09:45, 10:15, …, 15:15`). The final `15:15–15:30 IST` closing slot is explicitly recorded with `durationMinutes = 15` and `isSessionPartial = true` (never fabricated into 30 minutes). Includes 2025–2027 NSE holiday calendars and configurable special sessions (e.g., Diwali Muhurat trading).
- **Autonomous Nifty 500 Automation (No Open Browser Required)**:
  - Runs automatically on every completed 30-minute NSE candle after a configurable publication buffer (`CANDLE_PUBLICATION_DELAY_SECONDS=120`).
  - Dedicated `AUTO_SCAN_UNIVERSE=NIFTY_500`, strictly decoupled from whatever universe a browser user inspects.
  - Verifies official Nifty 500 constituents from `niftyindices.com` on startup and daily (ISIN-aware deduplication; retains last verified membership on transient upstream outage).
  - Durable SQLite `job_locks` + deterministic idempotency keys (`NIFTY_500:30m:SESSION_DATE:CANDLE_START:CONFIG_VERSION`) prevent overlapping or duplicate cycles across internal timers, external cron jobs, and container restarts.
  - Adaptive frontend polling detects `latestPublishedSnapshotId` changes and refreshes Dashboard rankings automatically without manual page reload.
- **Five Preserved Pine Script Indicators (Zero AI/LLM Calls)**:
  1. **Swing Trader PRO — 30M Adaptation** (original author `jcking48`, MPL-2.0 — unvalidated 30M adaptation disclosure).
  2. **Mansfield Relative Strength** (`30m` stock close / `30m` Nifty 50 `^NSEI` close, `SMA(ratio, 200)` matched strictly on normalized `candleStart`).
  3. **Squeeze Momentum** by LazyBear (`EXACT_SOURCE` and `CORRECTED` modes).
  4. **Chandelier Exit** by everget (GPL-3.0, persistent trailing state across sessions).
  5. **VCP-Minervini v2** (strictly bullish-only; absence never counts as bearish evidence).
- **Strict Process Separation**:
  - **Process A (`POST /api/sync/run` / Automated Sync)**: Fetches shared `NIFTY50` benchmark once + incremental missing `30m` stock candles using watermark checks and in-flight request deduplication.
  - **Process B (`POST /api/scans/run`)**: Evaluates cached SQLite candles (`engine_version = v4.0-30m`) with **0 external API calls**.

## Verified Free-Tier Market Data Providers & Honest Limitations
| Provider | Role | Timeframes | Free-Tier Constraints & Notes |
|---|---|---|---|
| **Yahoo Finance** (`ENABLE_YAHOO_FINANCE=true`) | Primary 30M OHLCV & `^NSEI` Benchmark | Native `30m`, `1h`, `1d` | Unofficial personal research feed; ~58-day `30m` lookback (~500 bars), strict rate pacing + persistent 429 cooldown. |
| **DataCedar** (`DATACEDAR_API_KEY`) | Secondary 30M Rollup Fallback | `15m`/`1m` → canonical `30m` | Explorer free tier: 1 req/sec, max 3 symbols/batch, 7-day intraday history. |
| **IndianAPI** (`INDIANAPI_API_KEY`) | Tertiary 30M Rollup Fallback | `5m`/`1m` → canonical `30m` | Free tier (`indianapi.in`): 20 calls/min, max 2 concurrent; strictly validates complete OHLCV before 30M rollup and auto-disables on 401/403. |
| **TejHQ / EODHD / Alpha Vantage** | Daily Reference & Corporate Actions | `1d` only | Strictly isolated from `30m` scans; never mixed into `30m` candles. |
| **HuggingFace Minute Parquet** | Bulk Historical 750+ Bar Warmup | `1m` → canonical `30m` | Partition-aware HTTP Range streaming for deep warmup beyond Yahoo's 58-day window. |

> **Evaluated & Rejected Free APIs**: **DalalOS** was rejected because its official documentation explicitly confirms daily EOD bhavcopy only (no intraday/minute data). **Twelve Data** was rejected because its free tier restricts arbitrary NSE India symbols (`403`/`404`).

## 24×7 Production Deployment Guide (VPS / Container)

### 1. Environment Configuration
Copy `.env.example` to `.env` and set required secrets server-side:
- `NODE_ENV=production`
- `PORT=3000`
- `SQLITE_PATH=/var/data/marketlens.db` (must reside on a **persistent volume**; ephemeral container filesystems lose history on cold replacement)
- `MARKETLENS_ADMIN_PASSCODE=<strong-passcode>`
- `CRON_SECRET=<long-random-secret>` (required when using external cron)
- `SCHEDULER_MODE=internal` (for always-on VPS/VM) or `SCHEDULER_MODE=external` (for scale-to-zero / external cron hosts)
- Optional keys: `INDIANAPI_API_KEY`, `DATACEDAR_API_KEY`, `TEJHQ_API_KEY`

### 2. Build & Run (Native Node 22)
```bash
npm ci
npm run build
NODE_ENV=production npm run start
```
Health check: `GET /api/health` returns `{ ok: true, version: "v5", startupReady: true, schedulerMode, autoScanUniverse: "NIFTY_500" }`.

### 3. Internal vs External Scheduler
- **Always-on VPS / Docker (`SCHEDULER_MODE=internal`)**: The built-in scheduler checks every 60s during NSE sessions and triggers Nifty 500 sync+scan 120 seconds after each completed 30m candle (`09:47, 10:17, ..., 15:32 IST`). Use `systemd` or `pm2` with `Restart=always` and `KillSignal=SIGTERM` (graceful shutdown waits for active sync/scan jobs to checkpoint and release locks).
- **External Cron / Scale-to-Zero (`SCHEDULER_MODE=external`)**: Trigger `POST /api/jobs/30m-scan` with `Authorization: Bearer <CRON_SECRET>` (or `X-Cron-Secret: <CRON_SECRET>`) at `47,17 9-15 * * 1-5` + `32 15 * * 1-5` (`TZ=Asia/Kolkata`). The endpoint awaits full sync+scan completion and uses durable SQLite locks to reject duplicate triggers.

### 4. Database Persistence, Backup & Restore
- **SQLite WAL (Default)**: Ideal for single-instance VPS/container deployments with a mounted persistent disk (`SQLITE_PATH`). For multi-replica horizontal scaling across separate containers, migrate the persistence layer to a managed PostgreSQL database so job locks and candle caches are shared across nodes.
- **Safe Online Backup**: Run `sqlite3 /var/data/marketlens.db "VACUUM INTO '/var/backups/marketlens-$(date +%F).db'"` (or call `createSafeSqliteBackup` from `server/database/db.ts`). Never copy a live WAL file directly without checkpointing.
- **Restore**: Stop the server (`SIGTERM`), replace `$SQLITE_PATH` (and remove any stale `-wal`/`-shm` sidecars), and restart.

### 5. Troubleshooting
- **Interrupted jobs after crash/restart**: On startup, `recoverInterruptedJobs()` automatically transitions any orphaned `RUNNING` jobs to `INCOMPLETE` and clears expired locks; the next scheduled interval resumes cleanly from `sync_watermarks` without re-downloading full history.
- **Provider HTTP 429 / 401**: Rate-limited providers enter a persisted cooldown automatically and route to fallback adapters. Invalid keys (HTTP 401/403) auto-disable the provider until the key is fixed and re-probed in **Data & APIs**.

## Commands
- `npm run dev` — Start development server on port 3000 (`tsx server.ts`)
- `npm run build` — Build production frontend bundle (`vite build`)
- `npm run start` — Production startup on native Node 22 (`node server.ts`)
- `npm run test` — Run deterministic unit, provider, and V5 automation tests (`node:test`)
- `npm run lint` — TypeScript type check (`tsc --noEmit`)
- `npx tsx scripts/validate-30m-signals.ts` — Offline chronological 1d/2d/3d forward-return validator (CLI only)
