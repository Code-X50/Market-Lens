import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { DatabaseSync } from 'node:sqlite';

// Session signing secret read from env with strong ephemeral random fallback
const SIGNING_SECRET =
  process.env.SESSION_SIGNING_SECRET?.trim() || crypto.randomBytes(32).toString('hex');

const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

export function hashPasscode(passcode: string, salt?: string): { hash: string; salt: string } {
  const s = salt ?? crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(passcode, s, 64).toString('hex');
  return { hash: derived, salt: s };
}

export function verifyPasscodeHash(passcode: string, storedHash: string, salt: string): boolean {
  const { hash } = hashPasscode(passcode, salt);
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(storedHash, 'hex'));
}

export function signSessionToken(): string {
  const exp = Date.now() + TOKEN_TTL_MS;
  const payload = Buffer.from(JSON.stringify({ role: 'researcher', exp })).toString('base64url');
  const sig = crypto.createHmac('sha256', SIGNING_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifySessionToken(token: string): boolean {
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', SIGNING_SECRET)
    .update(payload)
    .digest('base64url');
  if (sig.length !== expectedSig.length) return false;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) return false;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      exp?: number;
    };
    return typeof parsed.exp === 'number' && parsed.exp > Date.now();
  } catch {
    return false;
  }
}

export function getAuthStatus(db: DatabaseSync): {
  configuredViaEnv: boolean;
  claimedInDb: boolean;
  requiresSetup: boolean;
} {
  const envPass = process.env.MARKETLENS_ADMIN_PASSCODE?.trim();
  if (envPass && envPass.length > 0) {
    return { configuredViaEnv: true, claimedInDb: true, requiresSetup: false };
  }
  const row = db.prepare('SELECT id FROM app_auth WHERE id = 1').get() as { id: number } | undefined;
  return {
    configuredViaEnv: false,
    claimedInDb: Boolean(row),
    requiresSetup: !row,
  };
}

export function checkPasscode(db: DatabaseSync, passcode: string): boolean {
  const envPass = process.env.MARKETLENS_ADMIN_PASSCODE?.trim();
  if (envPass && envPass.length > 0) {
    const a = Buffer.from(passcode.trim());
    const b = Buffer.from(envPass);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }
  const row = db
    .prepare('SELECT passcode_hash, salt FROM app_auth WHERE id = 1')
    .get() as { passcode_hash: string; salt: string } | undefined;
  if (!row) return false;
  return verifyPasscodeHash(passcode, row.passcode_hash, row.salt);
}

export function claimFirstAdminPasscode(db: DatabaseSync, passcode: string): boolean {
  const envPass = process.env.MARKETLENS_ADMIN_PASSCODE?.trim();
  if (envPass && envPass.length > 0) return false; // Env passcode overrides claim
  const existing = db.prepare('SELECT id FROM app_auth WHERE id = 1').get();
  if (existing) return false; // Already claimed atomically

  const { hash, salt } = hashPasscode(passcode);
  try {
    db.prepare('INSERT INTO app_auth (id, passcode_hash, salt, created_at) VALUES (1, ?, ?, ?)').run(
      hash,
      salt,
      new Date().toISOString()
    );
    return true;
  } catch {
    return false;
  }
}

export function requireAuthMiddleware(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    res.status(401).json({ error: 'unauthorized', message: 'Authentication required' });
    return;
  }
  const token = header.slice('Bearer '.length).trim();
  if (!verifySessionToken(token)) {
    res.status(401).json({ error: 'unauthorized', message: 'Invalid or expired session token' });
    return;
  }
  next();
}
