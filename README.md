# MarketLens V7.2

MarketLens scans NSE equities for swing-trading research. Its six existing studies cover Daily Swing Pro, Mansfield relative strength, OAT, VCP, LuxAlgo structure and Chandelier Exit. It combines weekly, daily, two-hour and 30-minute data. TradingView parity and live delivery remain unverified. Keep `V7_LIVE_ENTRY_DELIVERY_ENABLED=false` during paper testing.

## Run locally

Use Node 24 with native TypeScript and SQLite support. The repository tracks `bun.lock`. Install the locked dependencies with Bun, then run the Node scripts.

```sh
bun install --frozen-lockfile
npm run lint
npm test
npm run build
NODE_ENV=production npm start
```

For development, run `npm run dev`. The default port is 3000. Check `GET /api/health` and wait for `startupReady` before checking membership. Use the settings in `.env.example` as a reference. Put secrets in server-side environment variables and set `MARKETLENS_ADMIN_PASSCODE` before exposing the server to others.

## Scan and retry

- The default universe is the official Nifty 500 equity list. Membership audit explains excluded instruments. A list of 500 rows can contain fewer than 500 eligible equities.
- Each full scan freezes its membership. Individual refreshes leave the full snapshot in place. A retry merges recovered members only when the universe, membership, candle, adjustment mode and parameter version match. Start a full scan if the scope has changed.
- Watch eligibility uses daily and weekly history. Trigger eligibility also requires fresh intraday data. Eligibility alone does not indicate an entry. Check Coverage for missing history, stale bars or other blockers.
- A normal NSE session runs from 09:15 to 15:30 IST. The last candle is 15 minutes long. Scheduled scans wait 120 seconds after close by default. Daily provider finality is 15:45 IST on regular days, with end-of-day data expected by 18:30.
- Yahoo is the primary research feed. The scanner can fall back to configured DataCedar and IndianAPI intraday adapters. The daily fallback order depends on adjustment mode and provider availability. The benchmark is Nifty 500 with Nifty 50 as a backup. Check Settings for usable candles and provider errors.

### Sync time and data sources

The default Yahoo adapter spaces requests at 60 per minute across workers. At that rate, 497 symbols with no cached history take roughly 17 minutes for one daily and one intraday request per stock, before retries or host pauses. One new intraday slot takes about eight minutes at the same rate. A repeat scan of an already cached slot can skip both downloads. Keep the database on persistent storage to preserve this benefit.

In `RAW` mode, a full scan missing just the latest expected daily session can share one [NSE daily equity report](https://www.nseindia.com/all-reports) across stocks. The report requires no API key. Only EQ rows with a matching session, valid OHLCV and a previous close within one paise of the cached close qualify. Missing or mismatched rows use the existing providers. The report never supplies intraday bars or adjusted history. Keep the default adjustment mode for existing adjusted data.

The dashboard requests progress while a run is active. A browser session cannot guarantee background processing after the tab closes. For unusually long runs, check hosting logs for pauses, restarts and provider timeouts. Settings separates pending and retrying stocks from evaluated stocks with insufficient data.

## Scheduling

Set `AUTO_SCAN_UNIVERSE=NIFTY_500` independently of the universe selected in the browser. Use `SCHEDULER_MODE=internal` on a continuously running host. For external scheduling use `SCHEDULER_MODE=external` and send `POST /api/jobs/30m-scan` with an `Authorization: Bearer <CRON_SECRET>` header after each publication delay. Allow enough request time for the scan to finish. Set `AUTO_SCAN_ENABLED=false` to disable routine automation.

## Storage and replay

The server uses SQLite. Set `SQLITE_PATH` to a persistent volume and keep the deployment on one instance. For a consistent online backup use SQLite `VACUUM INTO` with a new destination filename. Stop writers before restoring, preserve the old database and its WAL sidecars together, and check storage health after restarting.

The PostgreSQL migration CLI copies the tables in `MIGRATION_TABLE_ORDER`. Its report lists excluded tables. Supplying `DATABASE_URL` leaves the runtime on SQLite. Explicit `DB_BACKEND=postgres` currently stops startup because the serving layer requires the synchronous SQLite API.

```sh
node scripts/migrate-sqlite-to-pg.ts --dry-run --sqlite ./data/marketlens.db
npm run eval:v7 -- --anandrathi-dated --skip-case-e
```

The dry run inventories rows. With an intended PostgreSQL target configured, `--execute` backs up SQLite first and verifies the copied data. Use `--verify-only` against the backup to compare a stable source with PostgreSQL. Verification needs permission to create temporary tables. Conflicting rows fail verification.

See [repair status and test evidence](V7_REPAIR_STATUS.md) for the latest checks.

## Earlier indicator credits

The repository also includes earlier indicator implementations and adaptations. Swing Trader PRO is attributed to jcking48 (MPL-2.0), Squeeze Momentum to LazyBear, and Chandelier Exit to everget (GPL-3.0). The 30-minute adaptation of Swing Trader PRO remains unvalidated.
