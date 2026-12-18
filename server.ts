import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { getAutomationConfig, MARKET_CONFIG } from './server/config/market.ts';
import { V7_CONFIG } from './server/quant/v7/config.ts';
import { closeDb, getDb } from './server/database/db.ts';
import { recordServerBootForRestartVerification } from './server/database/storage.ts';
import { releaseAllLocksForOwner } from './server/database/locks.ts';
import { requestScanShutdown, waitForActiveScansToCheckpoint } from './server/jobs/scanner.ts';
import {
  isStartupReady,
  markStartupReady,
  start30mScheduler,
  stop30mScheduler,
} from './server/jobs/scheduler.ts';
import {
  recoverInterruptedJobs,
  requestSyncShutdown,
  waitForActiveSyncToCheckpoint,
} from './server/jobs/sync.ts';
import { providerManager } from './server/providers/manager.ts';
import { recoverInterruptedV7Runs } from './server/quant/v7/syncEngine.ts';
import { createApiRouter } from './server/routes/api.ts';
import {
  ensureVerifiedNifty500Universe,
  syncStaticIndexMemberships,
} from './server/universe/universes.ts';

async function startServer(): Promise<void> {
  const db = getDb();
  recordServerBootForRestartVerification(db);
  syncStaticIndexMemberships(db);
  providerManager.hydrateTelemetryFromDb(db);

  // Cleanly recover any interrupted RUNNING/PENDING jobs, V7 durable runs, & expired locks from a prior restart
  const recovery = recoverInterruptedJobs(db);
  const v7Recovery = recoverInterruptedV7Runs(db);
  if (
    recovery.recoveredScanJobs > 0 ||
    recovery.recoveredImportJobs > 0 ||
    recovery.expiredLocksRemoved > 0 ||
    v7Recovery.recoveredRuns > 0 ||
    v7Recovery.resetWorkItems > 0
  ) {
    console.log(
      `MarketLens startup recovery: ${recovery.recoveredScanJobs} legacy scan/sync jobs, ${recovery.recoveredImportJobs} import jobs, ${v7Recovery.recoveredRuns} V7 runs (${v7Recovery.resetWorkItems} work items reset to RETRY_DUE), ${recovery.expiredLocksRemoved} stale locks evicted.`
    );
  }

  const autoCfg = getAutomationConfig();
  const isProd = process.env.NODE_ENV === 'production';
  const app = express();
  app.set('trust proxy', 1);

  // Baseline safe HTTP headers (no X-Frame-Options so iframe preview works smoothly)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    next();
  });

  // Higher body limit strictly scoped to data import routes
  const largeJsonParser = express.json({ limit: '25mb' });
  const defaultJsonParser = express.json({ limit: '1mb' });
  app.use('/api/data/import', largeJsonParser);
  app.use(defaultJsonParser);

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'MarketLens',
      version: 'v7',
      timeframe: MARKET_CONFIG.timeframe,
      timeframes: ['30m', '2h', '1d', '1w'],
      engineVersion: V7_CONFIG.engineVersion,
      schedulerMode: autoCfg.schedulerMode,
      autoScanUniverse: autoCfg.universe,
      startupReady: isStartupReady(),
      timestamp: new Date().toISOString(),
    });
  });

  app.use('/api', createApiRouter());

  // Return clean JSON 404 for unknown /api/* paths BEFORE SPA fallback
  app.use('/api', (_req, res) => {
    res.status(404).json({
      error: 'not_found',
      message: 'API endpoint not found.',
    });
  });

  // Global Express error middleware so async route rejections return JSON 500 instead of crashing Node (502)
  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      console.error('Unhandled Express API error:', err);
      if (res.headersSent) return;
      const errObj = err as { status?: number; type?: string; message?: string } | null;
      if (errObj?.type === 'entity.too.large') {
        res.status(413).json({
          error: 'payload_too_large',
          message: 'Request body exceeds allowed size limit.',
        });
        return;
      }
      if (errObj?.status && errObj.status >= 400 && errObj.status < 500) {
        res.status(errObj.status).json({
          error: 'bad_request',
          message: errObj.message ?? 'Invalid request.',
        });
        return;
      }
      res.status(500).json({
        error: 'internal_server_error',
        message: isProd
          ? 'An unexpected internal error occurred.'
          : err instanceof Error
            ? err.message
            : 'Unexpected server error.',
      });
    }
  );

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve('dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexHtml = path.join(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send('Build output not found');
      }
    });
  }

  const port = Number(process.env.PORT || 3000);
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(
      `MarketLens V7.2 (${MARKET_CONFIG.timeframe}, auto=${autoCfg.universe}, mode=${autoCfg.schedulerMode}) listening on http://0.0.0.0:${port}`
    );

    // Non-blocking startup verification of official Nifty 500 membership (keeps HTTP startup instant)
    void ensureVerifiedNifty500Universe(db, { maxAgeHours: 24, timeoutMs: 10_000 })
      .then((res) => {
        console.log(
          `MarketLens V7.2 Nifty 500 verification: ${res.status} (${res.memberCount} constituents${
            res.lastVerifiedAt ? `, verified ${res.lastVerifiedAt}` : ''
          }).`
        );
      })
      .catch(() => {
        // Non-fatal: retained last verified list
      })
      .finally(() => {
        markStartupReady(true);
      });

    start30mScheduler();
  });

  let shuttingDown = false;
  const gracefulShutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}; shutting down MarketLens V7.2 cleanly...`);
    stop30mScheduler();
    requestSyncShutdown();
    requestScanShutdown();

    const finalize = async () => {
      try {
        await Promise.all([
          waitForActiveSyncToCheckpoint(4000),
          waitForActiveScansToCheckpoint(4000),
        ]);
        releaseAllLocksForOwner(db);
      } catch {
        // ignore finalization errors during shutdown
      } finally {
        closeDb();
        process.exit(0);
      }
    };

    server.close(() => {
      void finalize();
    });

    setTimeout(() => {
      try {
        releaseAllLocksForOwner(db);
      } catch {
        // ignore
      }
      closeDb();
      process.exit(0);
    }, 5500).unref();
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Promise Rejection (caught to prevent 502 crash):', reason);
});

startServer().catch((err) => {
  console.error('Failed to start MarketLens server:', err);
  process.exit(1);
});
