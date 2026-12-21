import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import type { BlockedIpEntry } from '../shared/types.ts';
import { store } from './store.ts';

const EPHEMERAL_SESSION_KEY = crypto.randomBytes(32).toString('hex');

function getSessionSecret(): string {
  return process.env.SESSION_SECRET || EPHEMERAL_SESSION_KEY;
}

export function hashSecret(plain: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(plain, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifySecret(plain: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(plain, salt, 64);
  const storedBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(derived, storedBuf);
}

export function constantTimeEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

interface SessionPayload {
  sub: string;
  role: 'user' | 'admin';
  username: string;
  iat: number;
  exp: number;
}

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function issueToken(sub: string, role: 'user' | 'admin', username: string): string {
  const payload: SessionPayload = {
    sub,
    role,
    username,
    iat: Date.now(),
    exp: Date.now() + SESSION_TTL_MS,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyToken(token: string | undefined): SessionPayload | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(encoded)
    .digest('base64url');

  if (!constantTimeEqual(sig, expectedSig)) return null;

  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionPayload;
    if (!payload.sub || !payload.role || typeof payload.exp !== 'number') return null;
    if (Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

export function extractBearer(req: Request): string | undefined {
  const auth = req.headers.authorization;
  if (!auth || typeof auth !== 'string') return undefined;
  const [scheme, token] = auth.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) return undefined;
  return token.trim();
}

export interface AuthedRequest extends Request {
  session?: SessionPayload;
}

export function getClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  let ip = '';
  if (typeof fwd === 'string' && fwd.length > 0) {
    ip = fwd.split(',')[0]?.trim() || '';
  } else if (Array.isArray(fwd) && fwd[0]) {
    ip = fwd[0].split(',')[0]?.trim() || '';
  }
  if (!ip) {
    ip = req.ip || req.socket.remoteAddress || '';
  }
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  return ip.trim() || 'unknown';
}

export function isIpBlocked(ip: string): BlockedIpEntry | undefined {
  const cleaned = (ip || '').trim();
  if (!cleaned || cleaned === 'unknown') return undefined;
  return store.read((db) => db.blockedIps.find((entry) => entry.ip === cleaned));
}

export function requireUser(req: AuthedRequest, res: Response, next: NextFunction): void {
  const payload = verifyToken(extractBearer(req));
  if (!payload || payload.role !== 'user') {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  const clientIp = getClientIp(req);
  const blockedIp = isIpBlocked(clientIp);
  if (blockedIp) {
    res.status(403).json({
      error: `Access blocked for IP ${clientIp}${blockedIp.reason ? `: ${blockedIp.reason}` : '.'}`,
    });
    return;
  }
  const userCheck = store.read((db) => {
    const u = db.users.find((x) => x.id === payload.sub);
    if (!u) return { exists: false as const, blocked: false as const };
    return { exists: true as const, blocked: Boolean(u.isBlocked), reason: u.blockedReason };
  });
  if (!userCheck.exists) {
    res.status(401).json({ error: 'User session invalid' });
    return;
  }
  if (userCheck.blocked) {
    res.status(403).json({
      error: `Your account has been blocked${userCheck.reason ? `: ${userCheck.reason}` : '.'}`,
    });
    return;
  }
  req.session = payload;
  next();
}

export function requireAdmin(req: AuthedRequest, res: Response, next: NextFunction): void {
  const payload = verifyToken(extractBearer(req));
  if (!payload || payload.role !== 'admin') {
    res.status(403).json({ error: 'Admin authorization required' });
    return;
  }
  req.session = payload;
  next();
}

interface RateBucket {
  count: number;
  resetAt: number;
}

const rateBuckets = new Map<string, RateBucket>();

// Periodically prune expired rate-limit entries so memory stays bounded
const pruneTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of rateBuckets) {
    if (now >= bucket.resetAt) {
      rateBuckets.delete(key);
    }
  }
}, 60_000);
pruneTimer.unref?.();

export function createRateLimiter(options: {
  keyPrefix: string;
  windowMs: number;
  max: number;
  message?: string;
}) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const ip = getClientIp(req);
    const key = `${options.keyPrefix}:${ip}`;
    const now = Date.now();
    const existing = rateBuckets.get(key);

    if (!existing || now >= existing.resetAt) {
      rateBuckets.set(key, { count: 1, resetAt: now + options.windowMs });
      next();
      return;
    }

    if (existing.count >= options.max) {
      const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        error: options.message || `Too many requests. Please wait ${retryAfterSec}s and try again.`,
      });
      return;
    }

    existing.count += 1;
    next();
  };
}

export function getAdminAuthSource(): 'env' | 'claimed' | 'unclaimed' {
  if (process.env.ADMIN_PASSCODE && process.env.ADMIN_PASSCODE.trim().length > 0) {
    return 'env';
  }
  const claimed = store.read((db) => Boolean(db.adminPasscodeHash));
  return claimed ? 'claimed' : 'unclaimed';
}

export function verifyAdminPasscode(passcode: string): boolean {
  const envPass = process.env.ADMIN_PASSCODE?.trim();
  if (envPass && envPass.length > 0) {
    return constantTimeEqual(passcode, envPass);
  }
  const storedHash = store.read((db) => db.adminPasscodeHash);
  if (!storedHash) return false;
  return verifySecret(passcode, storedHash);
}

export interface VerifiedTelegramUser {
  id: string;
  username?: string;
  firstName: string;
  lastName?: string;
  startParam?: string;
}

/**
 * Verifies Telegram WebApp initData per Telegram Mini Apps specification:
 * secret_key = HMAC_SHA256("WebAppData", bot_token)
 * hash = HMAC_SHA256(secret_key, data_check_string)
 */
export function verifyTelegramInitData(initData: string): VerifiedTelegramUser | null {
  const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!botToken || !initData) return null;

  try {
    const params = new URLSearchParams(initData);
    const receivedHash = params.get('hash');
    if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash)) return null;

    // Reject duplicate keys to prevent parameter-pollution tampering
    const seenKeys = new Set<string>();
    const entries: string[] = [];
    for (const [key, value] of params.entries()) {
      if (seenKeys.has(key)) return null;
      seenKeys.add(key);
      if (key !== 'hash') entries.push(`${key}=${value}`);
    }

    const authDate = Number(params.get('auth_date'));
    const maxAgeSec = process.env.TELEGRAM_STRICT_AUTH_AGE === 'false' ? 86400 : 3600;
    const nowSec = Date.now() / 1000;
    if (!Number.isFinite(authDate) || authDate <= 0 || authDate > nowSec + 300 || nowSec - authDate > maxAgeSec) {
      return null;
    }

    entries.sort();
    const dataCheckString = entries.join('\n');

    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
    const computedHash = crypto
      .createHmac('sha256', secretKey)
      .update(dataCheckString)
      .digest('hex');

    if (!constantTimeEqual(computedHash, receivedHash.toLowerCase())) return null;

    const userJson = params.get('user');
    if (!userJson) return null;
    const parsed = JSON.parse(userJson) as {
      id?: number;
      username?: string;
      first_name?: string;
      last_name?: string;
    };
    if (typeof parsed.id !== 'number' || !Number.isSafeInteger(parsed.id) || parsed.id <= 0) {
      return null;
    }

    const startParamRaw = params.get('start_param');
    return {
      id: String(parsed.id),
      username: typeof parsed.username === 'string' ? parsed.username.slice(0, 64) : undefined,
      firstName:
        typeof parsed.first_name === 'string' && parsed.first_name.trim()
          ? parsed.first_name.trim().slice(0, 64)
          : `TG User ${parsed.id}`,
      lastName: typeof parsed.last_name === 'string' ? parsed.last_name.trim().slice(0, 64) : undefined,
      startParam: startParamRaw ? startParamRaw.slice(0, 64) : undefined,
    };
  } catch {
    return null;
  }
}
