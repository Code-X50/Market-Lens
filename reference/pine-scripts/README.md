# MarketLens V6 — Reference Pine Scripts & Parity Documentation

## Active V6 Indicator Roster (6 Modules)

| # | Indicator | Author & License | Primary TF | Tactical / Secondary TFs | Calculation Modes |
|---|---|---|---|---|---|
| 1 | Daily Swing Trader PRO v3.2 | jcking48 (MPL-2.0) | `1d` | `30m`, `2h` | `EXACT_SOURCE` & `ENHANCED_MULTI_TIMEFRAME` |
| 2 | OAT Minervini PRO v5 (Dynamic VCP Pivot) | OAT Minervini PRO v5 spec | `1d` | — | `EXACT_SOURCE` & `ENHANCED_MULTI_TIMEFRAME` |
| 3 | Support and Resistance Signals MTF | LuxAlgo (review license before commercial redistribution) | `2h` | `1d`, `1w` | `EXACT_SOURCE` & `ENHANCED_MULTI_TIMEFRAME` |
| 4 | Mansfield Relative Strength Original | stageanalysis / Stan Weinstein | `1w` (52w SMA vs `NIFTY500`, fallback `NIFTY50`) | `1d` (252d adaptation) | `EXACT_SOURCE` & `ENHANCED_MULTI_TIMEFRAME` |
| 5 | Chandelier Exit | everget (GPL-3.0) | `2h` | `30m`, `1d` | `EXACT_SOURCE` & `ENHANCED_MULTI_TIMEFRAME` |
| 6 | Minervini VCP with Breakout, Exit & EMA Filter | VCP Minervini v2 | `1d` | `30m` | `EXACT_SOURCE` & `ENHANCED_MULTI_TIMEFRAME` |

> **Removed from Active V6 Engine**: Squeeze Momentum by LazyBear has been completely removed from all active V6 calculations, classifications, scores, badges, and decisions. Legacy V5 scan history remains archived in SQLite for audit traceability only.

## Verbatim Source Disclosure
- `Daily Swing Trader PRO v3.2`, `Chandelier Exit`, and `VCP-Minervini v2` were ported directly from the supplied Pine Script algorithms in V1–V5.
- `OAT Minervini PRO v5` and `LuxAlgo Support and Resistance Signals MTF` were implemented faithfully from the detailed V6 mathematical specification; verbatim `.pine` source files were not attached in the workspace and can be audited line-by-line once supplied.

## TradingView Parity Protocol
1. Open the target stock on TradingView (e.g., `NSE:SUNDARMFIN`) on the exact matching timeframe (`1d`, `2h`, `1w`, or `30m`).
2. Append the diagnostic plot snippet from `/api/v6/parity/templates` (or the Validation Lab UI) to the indicator.
3. Click **Export chart data...** on TradingView (ISO timestamps).
4. Paste or upload the CSV into **Validation Lab → TradingView Parity Engine** (or `POST /api/v6/parity/run`).
5. Parity never emits `PASS` without an actual verified CSV export; statuses are strictly one of:
   `PASS`, `FAIL`, `PARTIAL`, `DATA_MISMATCH`, `CONFIGURATION_MISMATCH`, `INSUFFICIENT_HISTORY`, `NOT_YET_VERIFIED`.
