import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express, { Request, Response } from 'express';
import { createServer as createViteServer } from 'vite';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import {
  AdminOverviewStats,
  AppSettings,
  BallColor,
  BetRecord,
  DEFAULT_STAKE_WIN_CHANCE_PCT,
  FIXED_STAKE_TIERS,
  GAME_MODES,
  GameMode,
  IntegrationStatus,
  MAX_WITHDRAWAL,
  MIN_WITHDRAWAL,
  ROOM_CONFIGS,
  roundMoney,
  UPI_ID_REGEX,
  USERNAME_REGEX,
  WithdrawalRequest,
} from './src/shared/types.ts';
import {
  AuthedRequest,
  constantTimeEqual,
  createRateLimiter,
  getAdminAuthSource,
  getClientIp,
  hashSecret,
  isIpBlocked,
  issueToken,
  requireAdmin,
  requireUser,
  verifyAdminPasscode,
  verifySecret,
  verifyTelegramInitData,
} from './src/server/auth.ts';
import { gameEngine } from './src/server/gameEngine.ts';
import {
  checkTaknaPayOrderStatus,
  createBinanceCryptoOrder,
  createTaknaPayQrOrder,
  expireOldDeposits,
  getPublicAppUrl,
  getTaknaPayConfig,
  markDepositOrderFailed,
  settleDepositOrderPaid,
  verifyTaknaPayWebhook,
} from './src/server/paymentGateway.ts';
import {
  bindReferrer,
  generateUniqueReferralCode,
  normalizeReferralCode,
  recordUserIp,
  store,
  UserRecord,
} from './src/server/store.ts';
import { telegramBot } from './src/server/telegramBot.ts';

interface RawBodyRequest extends Request {
  rawBody?: string;
}

const PORT = Number(process.env.PORT || 3000);
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Iframe-safe HTTP security headers (no X-Frame-Options so Telegram WebApp embeds cleanly)
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  next();
});

app.use(
  express.json({
    limit: '256kb',
    verify: (req, _res, buf) => {
      (req as RawBodyRequest).rawBody = buf.toString('utf8');
    },
  }),
);

// Clean 400 response for malformed JSON without exposing stack traces
app.use((err: Error & { status?: number; type?: string }, _req: Request, res: Response, next: express.NextFunction) => {
  if (err && (err.type === 'entity.parse.failed' || err.status === 400)) {
    res.status(400).json({ error: 'Malformed JSON request body' });
    return;
  }
  next(err);
});

// Rate limiters to prevent brute-force, spam bets, and API abuse
const authRateLimit = createRateLimiter({
  keyPrefix: 'auth',
  windowMs: 60_000,
  max: 25,
  message: 'Too many sign-in attempts. Please wait a minute.',
});
const adminAuthRateLimit = createRateLimiter({
  keyPrefix: 'admin_auth',
  windowMs: 5 * 60_000,
  max: 8,
  message: 'Too many admin passcode attempts. Locked for a few minutes.',
});
const betRateLimit = createRateLimiter({
  keyPrefix: 'bet',
  windowMs: 60_000,
  max: 30,
  message: 'Betting too quickly. Please slow down.',
});
const walletRateLimit = createRateLimiter({
  keyPrefix: 'wallet',
  windowMs: 60_000,
  max: 15,
  message: 'Too many wallet requests. Please wait a minute.',
});
const depositCheckRateLimit = createRateLimiter({
  keyPrefix: 'deposit_check',
  windowMs: 60_000,
  max: 25,
  message: 'Checking too frequently. Please wait a few seconds.',
});
const apiRateLimit = createRateLimiter({
  keyPrefix: 'api',
  windowMs: 60_000,
  max: 180,
});

app.use('/api', (req, res, next) => {
  if (
    req.path === '/ping' ||
    req.path === '/health' ||
    req.path === '/payment-webhook' ||
    req.path.startsWith('/webhooks/') ||
    req.path.startsWith('/telegram/webhook/')
  ) {
    next();
    return;
  }
  apiRateLimit(req, res, next);
});

const wsClients = new Set<WebSocket>();

function broadcastWs(event: string, payload: unknown): void {
  const message = JSON.stringify({ event, payload });
  for (const client of wsClients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(message);
    }
  }
}

const BallColorEnum = z.enum(['red', 'green', 'blue', 'yellow', 'violet', 'orange']);
const ModeEnum = z.enum(['30s', '1m', '2m']);

const RegisterSchema = z.object({
  username: z.string().trim().regex(USERNAME_REGEX, 'Username must be 3-32 letters, numbers, or _.-'),
  displayName: z.string().trim().min(2).max(48),
  password: z.string().min(6, 'Password must be at least 6 characters').max(128),
  referralCode: z.string().trim().max(32).optional(),
});

const LoginSchema = z.object({
  username: z.string().trim().min(3).max(32),
  password: z.string().min(1).max(128),
  referralCode: z.string().trim().max(32).optional(),
});

const TelegramAuthSchema = z.object({
  initData: z.string().min(10).max(4096),
  referralCode: z.string().trim().max(32).optional(),
});

const ApplyReferralSchema = z
  .object({
    referralCode: z.string().trim().min(4, 'Enter a valid referral code').max(32),
  })
  .strict();

const PlaceBetSchema = z
  .object({
    mode: ModeEnum,
    picks: z.array(BallColorEnum.nullable()).min(4).max(6),
    stakePerSlot: z.number().finite().positive(),
  })
  .strict();

const CryptoNetworkEnum = z.enum(['TRC20', 'BEP20', 'Binance Pay']);

const CreateDepositSchema = z
  .object({
    amount: z.number().finite().min(1).max(1_000_000),
  })
  .strict();

const CreateCryptoDepositSchema = z
  .object({
    amount: z.number().finite().min(1).max(1_000_000),
  })
  .strict();

const SubmitCryptoTxSchema = z
  .object({
    txHash: z.string().trim().min(6, 'Enter a valid TxID or Binance Order ID (min 6 chars)').max(120),
  })
  .strict();

const CreateWithdrawalSchema = z.discriminatedUnion('method', [
  z
    .object({
      method: z.literal('upi'),
      amount: z.number().finite().min(1),
      upiId: z.string().trim().regex(UPI_ID_REGEX, 'Enter a valid UPI ID (e.g. name@okaxis)'),
      accountHolder: z.string().trim().min(2).max(64),
    })
    .strict(),
  z
    .object({
      method: z.literal('crypto'),
      amount: z.number().finite().min(1),
      cryptoNetwork: CryptoNetworkEnum,
      cryptoAddress: z
        .string()
        .trim()
        .min(5, 'Enter a valid wallet address or Binance Pay ID')
        .max(128),
      accountHolder: z.string().trim().min(2).max(64),
    })
    .strict(),
]);

const AdminSetupSchema = z
  .object({
    passcode: z.string().min(8, 'Admin passcode must be at least 8 characters').max(128),
  })
  .strict();

const AdminLoginSchema = z
  .object({
    passcode: z.string().min(1).max(128),
  })
  .strict();

const AdminApproveWithdrawalSchema = z
  .object({
    utrNumber: z.string().trim().min(6, 'UTR / Transaction ID must be at least 6 characters').max(96),
    adminNote: z.string().trim().max(160).optional(),
  })
  .strict();

const AdminRejectWithdrawalSchema = z
  .object({
    reason: z.string().trim().min(2).max(160).optional(),
  })
  .strict();

const AdminOverrideSchema = z
  .object({
    mode: ModeEnum,
    overrideMode: z.enum(['rng', 'admin', 'smart']),
    balls: z.array(BallColorEnum).nullable().optional(),
  })
  .strict();

const AdminEstimateSchema = z
  .object({
    mode: ModeEnum,
    balls: z.array(BallColorEnum).min(4).max(6),
  })
  .strict();

const AdminBalanceAdjustSchema = z
  .object({
    action: z.enum(['credit', 'debit']),
    amount: z.number().finite().min(1).max(500000),
    note: z.string().trim().min(2).max(120),
  })
  .strict();

const AdminConfirmDepositSchema = z
  .object({
    payerUtr: z.string().trim().min(6).max(96).optional(),
  })
  .strict();

const AdminRejectDepositSchema = z
  .object({
    reason: z.string().trim().min(2).max(160).optional(),
  })
  .strict();

const AdminSettingsSchema = z
  .object({
    usdtInrRate: z.number().finite().min(10).max(500),
    cryptoDepositsEnabled: z.boolean(),
    upiDepositsEnabled: z.boolean(),
    cryptoWithdrawalsEnabled: z.boolean(),
    upiWithdrawalsEnabled: z.boolean(),
    binanceNetwork: CryptoNetworkEnum,
    binanceWalletAddress: z.string().trim().max(140),
    binancePayId: z.string().trim().max(80),
    cryptoDepositNote: z.string().trim().max(280),
    supportTelegramHandle: z.string().trim().max(64),
    minDepositInr: z.number().finite().min(10).max(100000),
    maxDepositInr: z.number().finite().min(100).max(1000000),
    minWithdrawalInr: z.number().finite().min(10).max(100000),
    maxWithdrawalInr: z.number().finite().min(100).max(1000000),
    referralBonusPct: z.number().finite().min(0).max(50).optional(),
  })
  .strict();

const AdminAutoRiskSchema = z
  .object({
    enabled: z.boolean(),
    difficulty: z.enum(['ultra_hard', 'very_hard', 'hard', 'smart_low', 'fair_rng']),
    targetWinRatePct: z.number().finite().min(0).max(100),
    maxPayoutPoolPct: z.number().finite().min(0).max(100),
    houseReserveBalance: z.number().finite().min(0).max(100_000_000),
    autoTrackReserve: z.boolean(),
    maxWinnersPerRound: z.number().int().min(0).max(100),
    maxWinningColorsPerRound: z.number().int().min(1).max(6),
    highStakeThreshold: z.number().finite().min(10).max(100_000),
    stakeTierWinChancePct: z.record(z.string(), z.number().finite().min(0).max(100)).optional(),
  })
  .strict();

// ==================== PUBLIC MINI APP STATE ====================

app.get('/api/health', (_req: Request, res: Response) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

app.get('/healthz', (_req: Request, res: Response) => {
  res.status(200).send('ok');
});

app.get('/api/ping', (_req: Request, res: Response) => {
  res.json({ ok: true, uptimeSec: Math.floor(process.uptime()), ts: Date.now() });
});

// Lightweight standalone keep-alive status page for Render / UptimeRobot monitors
app.get('/ping', (_req: Request, res: Response) => {
  const uptimeSec = Math.floor(process.uptime());
  const mins = Math.floor(uptimeSec / 60);
  const secs = uptimeSec % 60;
  const nowIso = new Date().toISOString();
  res
    .status(200)
    .type('html')
    .send(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>ChromaTrade Keep-Alive</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0f17;color:#e2e8f0;font-family:system-ui,-apple-system,sans-serif}.card{background:#121824;border:1px solid rgba(255,255,255,.08);border-radius:16px;padding:28px 32px;max-width:360px;width:90%;text-align:center}h1{margin:0 0 8px;font-size:20px;color:#fff}p{margin:6px 0;font-size:13px;color:#94a3b8}.ok{color:#34d399;font-weight:600}.mono{font-family:ui-monospace,monospace;color:#e2e8f0}</style></head><body><div class="card"><h1>ChromaTrade is Awake</h1><p class="ok">Status: OK</p><p>Uptime: <span class="mono">${mins}m ${secs}s</span></p><p>Checked: <span class="mono">${nowIso}</span></p></div></body></html>`,
    );
});

app.get('/api/state', (_req: Request, res: Response) => {
  // Scrub internal round source & totals before returning public history
  const scrub = (list: typeof store extends never ? never : Array<Record<string, unknown>>) =>
    list.map((r) => ({ ...r, source: 'rng' }));
  const allRecentRounds = store.read((db) => ({
    '30s': scrub(db.rounds.filter((r) => r.mode === '30s').slice(-20).reverse() as unknown as Array<Record<string, unknown>>),
    '1m': scrub(db.rounds.filter((r) => r.mode === '1m').slice(-20).reverse() as unknown as Array<Record<string, unknown>>),
    '2m': scrub(db.rounds.filter((r) => r.mode === '2m').slice(-20).reverse() as unknown as Array<Record<string, unknown>>),
  }));

  res.json({
    rounds: gameEngine.getPublicRoundStates(),
    allRecentRounds,
  });
});

app.get('/api/integrations/public', (_req: Request, res: Response) => {
  const bot = telegramBot.getStatus();
  const tp = getTaknaPayConfig();
  const settings = store.read((db) => db.settings);
  res.json({
    telegramBotConfigured: bot.configured,
    telegramBotUsername: bot.username,
    taknaPayConfigured: tp.gatewayConfigured,
    taknaPayUpiConfigured: tp.upiConfigured,
    adminAuthSource: getAdminAuthSource(),
    settings,
  });
});

// ==================== AUTH ROUTES (Telegram Mini App Auto-Login + Fallback) ====================

app.post('/api/auth/telegram', authRateLimit, async (req: Request, res: Response) => {
  const clientIp = getClientIp(req);
  const blockedIp = isIpBlocked(clientIp);
  if (blockedIp) {
    res.status(403).json({
      error: `Access blocked for IP ${clientIp}${blockedIp.reason ? `: ${blockedIp.reason}` : '.'}`,
    });
    return;
  }

  const parsed = TelegramAuthSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Missing Telegram initData' });
    return;
  }

  const tgUser = verifyTelegramInitData(parsed.data.initData);
  if (!tgUser) {
    res.status(401).json({ error: 'Telegram signature verification failed' });
    return;
  }

  const outcome = await store.transact((db) => {
    const nowIso = new Date().toISOString();
    let user = db.users.find((u) => u.telegramId === tgUser.id);
    if (!user) {
      const base = (tgUser.username || `tg_${tgUser.id}`)
        .replace(/[^a-zA-Z0-9_.-]/g, '')
        .slice(0, 24);
      const uniqueUsername = db.users.some((u) => u.username.toLowerCase() === base.toLowerCase())
        ? `${base}_${crypto.randomBytes(2).toString('hex')}`
        : base;
      user = {
        id: crypto.randomUUID(),
        username: uniqueUsername,
        displayName: [tgUser.firstName, tgUser.lastName].filter(Boolean).join(' '),
        telegramId: tgUser.id,
        telegramUsername: tgUser.username,
        balance: 0,
        totalDeposited: 0,
        totalWithdrawn: 0,
        totalWagered: 0,
        totalWon: 0,
        role: 'user',
        referralCode: generateUniqueReferralCode(db.users),
        referralEarnings: 0,
        referralCount: 0,
        createdAt: nowIso,
        lastActiveAt: nowIso,
      };
      recordUserIp(user, clientIp);
      db.users.push(user);
    } else {
      if (user.isBlocked) {
        return { error: `Your account has been blocked${user.blockedReason ? `: ${user.blockedReason}` : '.'}` as const };
      }
      user.telegramUsername = tgUser.username || user.telegramUsername;
      user.lastActiveAt = nowIso;
      recordUserIp(user, clientIp);
    }
    const candidateRef = parsed.data.referralCode || tgUser.startParam;
    if (candidateRef && !user.referredByUserId) {
      bindReferrer(db, user, candidateRef);
    }
    return { user: store.toPublicUser(user) };
  });

  if ('error' in outcome && outcome.error) {
    res.status(403).json({ error: outcome.error });
    return;
  }

  const token = issueToken(outcome.user.id, 'user', outcome.user.username);
  res.json({ token, user: outcome.user });
});

app.post('/api/auth/register', authRateLimit, async (req: Request, res: Response) => {
  if (process.env.TELEGRAM_ONLY_LOGIN === 'true') {
    res.status(403).json({ error: 'Please open this Mini App directly inside Telegram.' });
    return;
  }
  const clientIp = getClientIp(req);
  const blockedIp = isIpBlocked(clientIp);
  if (blockedIp) {
    res.status(403).json({
      error: `Registration blocked for IP ${clientIp}${blockedIp.reason ? `: ${blockedIp.reason}` : '.'}`,
    });
    return;
  }

  const parsed = RegisterSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid registration details' });
    return;
  }

  const { username, displayName, password, referralCode } = parsed.data;
  const passwordHash = hashSecret(password);

  const outcome = await store.transact((db) => {
    if (db.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
      return { error: 'Username is already taken' as const, status: 409 as const };
    }
    const nowIso = new Date().toISOString();
    const user: UserRecord = {
      id: crypto.randomUUID(),
      username,
      displayName,
      passwordHash,
      balance: 0,
      totalDeposited: 0,
      totalWithdrawn: 0,
      totalWagered: 0,
      totalWon: 0,
      role: 'user',
      referralCode: generateUniqueReferralCode(db.users),
      referralEarnings: 0,
      referralCount: 0,
      createdAt: nowIso,
      lastActiveAt: nowIso,
    };
    const cleanedRef = normalizeReferralCode(referralCode);
    if (cleanedRef) {
      const bindRes = bindReferrer(db, user, cleanedRef);
      if (!bindRes.ok) {
        return { error: bindRes.error || 'Invalid referral code', status: 400 as const };
      }
    }
    recordUserIp(user, clientIp);
    db.users.push(user);
    return { user: store.toPublicUser(user) };
  });

  if (('error' in outcome && outcome.error) || !outcome.user) {
    res.status(('status' in outcome && outcome.status) || 409).json({
      error: ('error' in outcome && outcome.error) || 'Registration failed',
    });
    return;
  }

  const token = issueToken(outcome.user.id, 'user', outcome.user.username);
  res.status(201).json({ token, user: outcome.user });
});

app.post('/api/auth/login', authRateLimit, async (req: Request, res: Response) => {
  if (process.env.TELEGRAM_ONLY_LOGIN === 'true') {
    res.status(403).json({ error: 'Please open this Mini App directly inside Telegram.' });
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

  const parsed = LoginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Enter your username and password' });
    return;
  }

  const { username, password, referralCode } = parsed.data;
  const user = store.read((db) =>
    db.users.find((u) => u.username.toLowerCase() === username.toLowerCase()),
  );

  if (!user || !user.passwordHash || !verifySecret(password, user.passwordHash)) {
    res.status(401).json({ error: 'Invalid username or password' });
    return;
  }

  if (user.isBlocked) {
    res.status(403).json({
      error: `Your account has been blocked${user.blockedReason ? `: ${user.blockedReason}` : '.'}`,
    });
    return;
  }

  const pubUser = await store.transact((db) => {
    const dbUser = db.users.find((u) => u.id === user.id);
    if (dbUser) {
      dbUser.lastActiveAt = new Date().toISOString();
      recordUserIp(dbUser, clientIp);
      if (referralCode && !dbUser.referredByUserId) {
        bindReferrer(db, dbUser, referralCode);
      }
      return store.toPublicUser(dbUser);
    }
    return store.toPublicUser(user);
  });

  const token = issueToken(pubUser.id, 'user', pubUser.username);
  res.json({ token, user: pubUser });
});

app.post('/api/referrals/apply', authRateLimit, requireUser, async (req: AuthedRequest, res: Response) => {
  const parsed = ApplyReferralSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid referral code' });
    return;
  }
  const userId = req.session!.sub;
  const outcome = await store.transact((db) => {
    const user = db.users.find((u) => u.id === userId);
    if (!user) return { error: 'Account not found' as const, status: 404 as const };
    const bindRes = bindReferrer(db, user, parsed.data.referralCode);
    if (!bindRes.ok) {
      return { error: bindRes.error || 'Could not apply referral code', status: 400 as const };
    }
    return {
      user: store.toPublicUser(user),
      message: `Referral code ${user.referredByCode} applied successfully!`,
    };
  });

  if ('error' in outcome && outcome.error) {
    res.status(outcome.status ?? 400).json({ error: outcome.error });
    return;
  }
  res.json(outcome);
});

app.get('/api/me', requireUser, (req: AuthedRequest, res: Response) => {
  const userId = req.session!.sub;
  const data = store.read((db) => {
    const user = db.users.find((u) => u.id === userId);
    if (!user) return null;
    const myEarnings = db.referralEarnings
      .filter((e) => e.referrerId === userId)
      .slice(-60)
      .reverse();
    const referralFriends = db.users
      .filter((u) => u.referredByUserId === userId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 100)
      .map((friend) => ({
        id: friend.id,
        username: friend.username,
        displayName: friend.displayName,
        totalWon: friend.totalWon,
        bonusEarnedForYou: roundMoney(
          db.referralEarnings
            .filter((e) => e.referrerId === userId && e.referredUserId === friend.id)
            .reduce((acc, e) => acc + e.bonusAmount, 0),
        ),
        joinedAt: friend.createdAt,
      }));
    return {
      user: store.toPublicUser(user),
      bets: db.bets.filter((b) => b.userId === userId).slice(-60).reverse(),
      deposits: db.deposits.filter((d) => d.userId === userId).slice(-40).reverse(),
      withdrawals: db.withdrawals.filter((w) => w.userId === userId).slice(-40).reverse(),
      transactions: db.transactions.filter((t) => t.userId === userId).slice(-80).reverse(),
      referralFriends,
      referralEarnings: myEarnings,
    };
  });

  if (!data) {
    res.status(404).json({ error: 'Account not found' });
    return;
  }
  res.json(data);
});

// ==================== BINGO-STYLE COLOUR POSITION BETTING ====================

app.post('/api/bets', betRateLimit, requireUser, async (req: AuthedRequest, res: Response) => {
  const parsed = PlaceBetSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid bet ticket' });
    return;
  }

  const { mode, picks } = parsed.data;
  const cfg = ROOM_CONFIGS[mode];
  const stakePerSlot = roundMoney(parsed.data.stakePerSlot);

  if (picks.length !== cfg.slotCount) {
    res.status(400).json({ error: `Room ${mode} requires exactly ${cfg.slotCount} slot positions.` });
    return;
  }

  if (!(FIXED_STAKE_TIERS as readonly number[]).includes(stakePerSlot)) {
    res.status(400).json({
      error: `Choose one of the fixed stake amounts per ball: ${FIXED_STAKE_TIERS.map((v) => `₹${v}`).join(', ')}.`,
    });
    return;
  }

  let playedSlotsCount = 0;
  const seenColors = new Set<BallColor>();
  for (const pick of picks) {
    if (pick !== null) {
      if (!cfg.colors.includes(pick as BallColor)) {
        res.status(400).json({ error: `Color "${pick}" is not available in the ${mode} room.` });
        return;
      }
      if (seenColors.has(pick as BallColor)) {
        res.status(400).json({
          error: `Each color can only be picked once per user per round (${pick.toUpperCase()} repeated).`,
        });
        return;
      }
      seenColors.add(pick as BallColor);
      playedSlotsCount += 1;
    }
  }

  if (playedSlotsCount === 0) {
    res.status(400).json({ error: 'Select a color on at least one ball slot.' });
    return;
  }

  const totalStake = roundMoney(playedSlotsCount * stakePerSlot);
  const roundState = gameEngine.getRoundState(mode);
  if (roundState.status !== 'open') {
    res.status(409).json({ error: 'This round is locked. Wait for the next round.' });
    return;
  }

  const clientIp = getClientIp(req);
  const userId = req.session!.sub;
  const outcome = await store.transact((db) => {
    const user = db.users.find((u) => u.id === userId);
    if (!user) return { error: 'Account not found' as const, status: 404 as const };

    // Enforce "one color per user per round" across all pending tickets in the same round
    const existingBets = db.bets.filter(
      (b) =>
        b.userId === userId &&
        b.mode === mode &&
        b.periodId === roundState.periodId &&
        b.status === 'pending',
    );
    const alreadyPlayedColors = new Set<BallColor>();
    for (const eb of existingBets) {
      for (const p of eb.picks) {
        if (p) alreadyPlayedColors.add(p);
      }
    }
    for (const color of seenColors) {
      if (alreadyPlayedColors.has(color)) {
        return {
          error: `You already bought ${color.toUpperCase()} in this round. Pick a different color.` as const,
          status: 409 as const,
        };
      }
    }

    if (user.balance < totalStake) {
      return {
        error: 'Insufficient balance. Deposit using TaknaPay QR or Binance USDT to continue.' as const,
        status: 400 as const,
      };
    }

    const nowIso = new Date().toISOString();
    user.balance = roundMoney(user.balance - totalStake);
    user.totalWagered = roundMoney(user.totalWagered + totalStake);
    user.lastActiveAt = nowIso;
    recordUserIp(user, clientIp);

    const bet: BetRecord = {
      id: crypto.randomUUID(),
      userId: user.id,
      username: user.username,
      mode,
      periodId: roundState.periodId,
      picks: picks as Array<BallColor | null>,
      stakePerSlot,
      playedSlotsCount,
      totalStake,
      status: 'pending',
      matchCount: 0,
      fullMatch: false,
      actualPayout: 0,
      createdAt: nowIso,
    };
    db.bets.push(bet);

    const summary = picks
      .map((c, idx) => (c ? `#${idx + 1}:${c.toUpperCase()}` : null))
      .filter(Boolean)
      .join(' ');

    db.transactions.push({
      id: crypto.randomUUID(),
      userId: user.id,
      username: user.username,
      type: 'bet_place',
      amount: -totalStake,
      balanceAfter: user.balance,
      referenceId: bet.id,
      description: `${mode} Ticket (${summary}) · ₹${stakePerSlot}/slot`,
      createdAt: nowIso,
    });

    return { bet, balance: user.balance, totalWagered: user.totalWagered };
  });

  if ('error' in outcome && outcome.error) {
    res.status(outcome.status ?? 400).json({ error: outcome.error });
    return;
  }

  // Never broadcast per-color stake exposure over public WebSocket (prevents player inspection/cheating)
  broadcastWs('bet:placed', {
    mode,
    periodId: roundState.periodId,
  });
  broadcastWs('wallet:updated', { userId, balance: outcome.balance });

  res.status(201).json(outcome);
});

// ==================== TAKNAPAY QR DEPOSIT ROUTES ====================

app.post('/api/deposits/create', walletRateLimit, requireUser, async (req: AuthedRequest, res: Response) => {
  const settings = store.read((db) => db.settings);
  if (!settings.upiDepositsEnabled) {
    res.status(403).json({ error: 'UPI QR deposits are currently paused by admin.' });
    return;
  }
  const parsed = CreateDepositSchema.safeParse(req.body);
  if (
    !parsed.success ||
    parsed.data.amount < settings.minDepositInr ||
    parsed.data.amount > settings.maxDepositInr
  ) {
    res.status(400).json({
      error: `Deposit amount must be between ₹${settings.minDepositInr} and ₹${settings.maxDepositInr}`,
    });
    return;
  }

  const user = store.read((db) => db.users.find((u) => u.id === req.session!.sub));
  if (!user) {
    res.status(404).json({ error: 'Account not found' });
    return;
  }

  // Anti-spam guard: max 5 pending UPI QR orders created within 10 minutes per user
  const tenMinAgoMs = Date.now() - 10 * 60 * 1000;
  const recentPendingCount = store.read(
    (db) =>
      db.deposits.filter(
        (d) =>
          d.userId === user.id &&
          d.method === 'upi' &&
          d.status === 'pending' &&
          new Date(d.createdAt).getTime() > tenMinAgoMs,
      ).length,
  );
  if (recentPendingCount >= 5) {
    res.status(429).json({
      error: 'You already have active pending QR orders. Complete or wait for them to expire before creating another.',
    });
    return;
  }

  const clientIp = getClientIp(req);
  await store.transact((db) => {
    const u = db.users.find((x) => x.id === user.id);
    if (u) recordUserIp(u, clientIp);
  });

  const { order, error } = await createTaknaPayQrOrder({
    userId: user.id,
    username: user.username,
    amount: parsed.data.amount,
    source: 'miniapp',
  });

  if (error) {
    res.status(502).json({ error });
    return;
  }

  broadcastWs('deposit:created', { orderId: order.orderId, userId: user.id, amount: order.amount });
  res.status(201).json({ order });
});

app.post('/api/deposits/crypto/create', walletRateLimit, requireUser, async (req: AuthedRequest, res: Response) => {
  const settings = store.read((db) => db.settings);
  if (!settings.cryptoDepositsEnabled) {
    res.status(403).json({ error: 'Binance USDT deposits are currently paused by admin.' });
    return;
  }
  const parsedCrypto = CreateCryptoDepositSchema.safeParse(req.body);
  if (
    !parsedCrypto.success ||
    parsedCrypto.data.amount < settings.minDepositInr ||
    parsedCrypto.data.amount > settings.maxDepositInr
  ) {
    res.status(400).json({
      error: `Deposit amount must be between ₹${settings.minDepositInr} and ₹${settings.maxDepositInr}`,
    });
    return;
  }
  const amount = parsedCrypto.data.amount;

  const user = store.read((db) => db.users.find((u) => u.id === req.session!.sub));
  if (!user) {
    res.status(404).json({ error: 'Account not found' });
    return;
  }

  const clientIp = getClientIp(req);
  await store.transact((db) => {
    const u = db.users.find((x) => x.id === user.id);
    if (u) recordUserIp(u, clientIp);
  });

  const { order, error } = await createBinanceCryptoOrder({
    userId: user.id,
    username: user.username,
    amountInr: amount,
    source: 'miniapp',
  });

  if (error || !order) {
    res.status(400).json({ error: error || 'Could not create Binance deposit order' });
    return;
  }

  broadcastWs('deposit:created', { orderId: order.orderId, userId: user.id, amount: order.amount });
  res.status(201).json({ order });
});

app.post('/api/deposits/crypto/:orderId/submit-tx', walletRateLimit, requireUser, async (req: AuthedRequest, res: Response) => {
  const parsed = SubmitCryptoTxSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid TxID / Order ID' });
    return;
  }

  const orderId = String(req.params.orderId || '');
  const userId = req.session!.sub;
  const txHash = parsed.data.txHash;

  const outcome = await store.transact((db) => {
    const order = db.deposits.find((d) => d.orderId === orderId);
    if (!order || order.userId !== userId) {
      return { error: 'Deposit order not found' as const, status: 404 as const };
    }
    if (order.method !== 'crypto') {
      return { error: 'Only crypto deposits accept a TxID / Order ID.' as const, status: 400 as const };
    }
    if (order.status === 'paid') {
      return { error: 'This deposit is already credited.' as const, status: 409 as const };
    }
    if (order.status === 'rejected') {
      return { error: 'This deposit order was rejected. Create a new order.' as const, status: 409 as const };
    }
    const dup = db.deposits.some(
      (d) =>
        d.orderId !== orderId &&
        d.method === 'crypto' &&
        d.txHash &&
        d.txHash.toLowerCase() === txHash.toLowerCase() &&
        d.status !== 'rejected',
    );
    if (dup) {
      return { error: 'This TxID / Order ID has already been submitted.' as const, status: 409 as const };
    }

    order.txHash = txHash;
    order.payerUtr = txHash.slice(0, 64);
    order.status = 'pending_review';
    return { order: { ...order } };
  });

  if ('error' in outcome && outcome.error) {
    res.status(outcome.status ?? 400).json({ error: outcome.error });
    return;
  }

  broadcastWs('deposit:crypto_submitted', {
    orderId: outcome.order.orderId,
    userId: outcome.order.userId,
    status: outcome.order.status,
  });
  void telegramBot.notifyAdminCryptoDeposit(outcome.order);
  res.json({ order: outcome.order });
});

async function verifyAndSyncDepositOrder(params: {
  orderId: string;
  userId: string;
  manual: boolean;
}) {
  let order = store.read((db) => db.deposits.find((d) => d.orderId === params.orderId));
  if (!order || order.userId !== params.userId) {
    return null;
  }

  let checked = false;
  let gatewayConfigured = true;
  let cooldownSec: number | undefined;
  let message: string | undefined;

  // Allow checking pending OR recently-expired UPI orders in case user paid just before timeout
  const canCheckRemote =
    order.method === 'upi' && (order.status === 'pending' || order.status === 'expired');

  if (canCheckRemote) {
    const remote = await checkTaknaPayOrderStatus(order.orderId, params.manual);
    checked = remote.checked;
    gatewayConfigured = remote.gatewayConfigured;
    cooldownSec = remote.cooldownSec;

    if (!remote.gatewayConfigured) {
      message = 'TaknaPay live check is inactive until TAKNAPAY_API_KEY is set on the server.';
    } else if (remote.cooldownSec) {
      message = `Please wait ${remote.cooldownSec}s before checking again.`;
    } else if (remote.checked && remote.status === 'SUCCESS') {
      const settled = await settleDepositOrderPaid({
        orderId: order.orderId,
        verifiedAmount: remote.amount,
        payerUtr: remote.utr,
        actor: 'taknapay_status_check',
      });
      if (settled.order) {
        order = settled.order;
        if (!settled.alreadyProcessed && !settled.amountMismatch && !settled.duplicateUtr && !settled.rejectedOrder) {
          broadcastWs('deposit:paid', {
            order: {
              orderId: settled.order.orderId,
              userId: settled.order.userId,
              method: settled.order.method,
              amount: settled.order.amount,
              status: settled.order.status,
            },
          });
          broadcastWs('wallet:updated', { userId: settled.order.userId, balance: settled.newBalance });
          if (settled.telegramId) {
            void telegramBot.sendMessage(
              settled.telegramId,
              `Deposit Confirmed!\nOrder ID: ${settled.order.orderId}\nAmount: ₹${settled.order.amount.toFixed(
                2,
              )}\nUpdated Balance: ₹${(settled.newBalance ?? 0).toFixed(2)}`,
            );
          }
          message = 'Payment verified and credited to your wallet!';
        } else if (settled.amountMismatch) {
          message = 'Amount mismatch detected. Contact support with your UTR.';
        } else if (settled.duplicateUtr) {
          message = 'Duplicate transaction reference blocked for security.';
        }
      }
    } else if (remote.checked && remote.status === 'FAILED') {
      await markDepositOrderFailed(order.orderId);
      order = store.read((db) => db.deposits.find((d) => d.orderId === params.orderId)) || order;
      message = 'Gateway reported this payment as failed.';
    } else if (remote.checked && remote.status === 'PENDING') {
      message = 'Payment not received yet. Wait a few seconds after paying and tap Check again.';
    }
  }

  return { order, checked, gatewayConfigured, cooldownSec, message };
}

app.get('/api/deposits/:orderId/status', depositCheckRateLimit, requireUser, async (req: AuthedRequest, res: Response) => {
  const orderId = String(req.params.orderId || '');
  const manual = req.query.force === '1';
  const result = await verifyAndSyncDepositOrder({
    orderId,
    userId: req.session!.sub,
    manual,
  });
  if (!result) {
    res.status(404).json({ error: 'Deposit order not found' });
    return;
  }
  res.json(result);
});

app.post('/api/deposits/:orderId/check', depositCheckRateLimit, requireUser, async (req: AuthedRequest, res: Response) => {
  const orderId = String(req.params.orderId || '');
  const result = await verifyAndSyncDepositOrder({
    orderId,
    userId: req.session!.sub,
    manual: true,
  });
  if (!result) {
    res.status(404).json({ error: 'Deposit order not found' });
    return;
  }
  res.json(result);
});

async function handleTaknaPayWebhook(req: RawBodyRequest, res: Response): Promise<void> {
  const timestampHeader = req.headers['x-timestamp'] as string | undefined;
  const signatureHeader = req.headers['x-signature'] as string | undefined;
  const apiKeyHeader = req.headers['x-api-key'] as string | undefined;

  if (
    !verifyTaknaPayWebhook({
      rawBody: req.rawBody || '',
      timestampHeader,
      signatureHeader,
      apiKeyHeader,
    })
  ) {
    const srcIp = getClientIp(req);
    void store.transact((db) => {
      db.auditLogs.push({
        id: crypto.randomUUID(),
        actor: 'security',
        action: 'webhook_signature_rejected',
        target: srcIp,
        detail: 'Rejected unauthorized or expired TaknaPay webhook call',
        createdAt: new Date().toISOString(),
      });
    });
    res.status(401).json({ error: 'Invalid webhook signature or expired timestamp' });
    return;
  }

  const body = (req.body || {}) as {
    event?: string;
    orderId?: string;
    order_id?: string;
    status?: string;
    amount?: number | string;
    paidAt?: string;
    utr?: string;
    event_id?: string;
  };

  // Acknowledge TaknaPay dashboard test events cleanly without modifying orders
  if (body.event === 'webhook.test' || String(body.status || '').toUpperCase() === 'TEST') {
    res.status(200).json({ ok: true, test: true });
    return;
  }

  const orderId = String(body.orderId || body.order_id || '').trim();
  const status = String(body.status || '').toUpperCase();

  if (!orderId) {
    res.status(400).json({ error: 'Missing orderId in webhook payload' });
    return;
  }

  if (status === 'FAILED') {
    await markDepositOrderFailed(orderId);
    res.status(200).json({ ok: true, orderId, status: 'FAILED' });
    return;
  }

  if (status !== 'SUCCESS') {
    res.status(200).json({ ok: true, ignored: true });
    return;
  }

  let verifiedAmount: number | undefined =
    typeof body.amount === 'number' && Number.isFinite(body.amount)
      ? body.amount
      : typeof body.amount === 'string' && body.amount.trim() !== '' && Number.isFinite(Number(body.amount))
        ? Number(body.amount)
        : undefined;
  let verifiedUtr: string | undefined =
    typeof body.utr === 'string' && body.utr.trim() ? body.utr.trim() : undefined;

  // Extra anti-tamper guard: if webhook omitted amount, cross-check directly with TaknaPay
  if (verifiedAmount === undefined) {
    const check = await checkTaknaPayOrderStatus(orderId, true);
    if (!check.checked || check.status !== 'SUCCESS') {
      res.status(409).json({ error: 'Could not verify payment amount with gateway' });
      return;
    }
    verifiedAmount = check.amount;
    verifiedUtr = verifiedUtr || check.utr;
  }

  const result = await settleDepositOrderPaid({
    orderId,
    verifiedAmount,
    payerUtr: verifiedUtr,
    eventId: body.event_id || (timestampHeader ? `${orderId}:${timestampHeader}` : undefined),
    actor: 'taknapay_webhook',
  });

  if (result.amountMismatch) {
    res.status(400).json({ error: 'Paid amount does not match order amount' });
    return;
  }
  if (result.duplicateUtr) {
    res.status(409).json({ error: 'Duplicate UTR blocked' });
    return;
  }
  if (result.rejectedOrder) {
    res.status(409).json({ error: 'Order was already rejected' });
    return;
  }
  if (result.alreadyProcessed) {
    res.status(200).json({ ok: true, alreadyProcessed: true });
    return;
  }
  if (!result.order) {
    res.status(404).json({ error: 'Order not found' });
    return;
  }

  broadcastWs('deposit:paid', {
    order: {
      orderId: result.order.orderId,
      userId: result.order.userId,
      method: result.order.method,
      amount: result.order.amount,
      status: result.order.status,
    },
  });
  broadcastWs('wallet:updated', { userId: result.order.userId, balance: result.newBalance });

  if (result.telegramId) {
    void telegramBot.sendMessage(
      result.telegramId,
      `Deposit Confirmed!\nOrder ID: ${result.order.orderId}\nAmount: ₹${result.order.amount.toFixed(
        2,
      )}\nUpdated Balance: ₹${(result.newBalance ?? 0).toFixed(2)}`,
    );
  }

  res.status(200).json({ ok: true, orderId: result.order.orderId });
}

app.post('/api/payment-webhook', (req: RawBodyRequest, res: Response) => {
  void handleTaknaPayWebhook(req, res);
});
app.post('/api/webhooks/taknapay', (req: RawBodyRequest, res: Response) => {
  void handleTaknaPayWebhook(req, res);
});
app.post('/api/webhooks/payment', (req: RawBodyRequest, res: Response) => {
  void handleTaknaPayWebhook(req, res);
});

// ==================== TELEGRAM WEBHOOK ROUTE ====================

app.post('/api/telegram/webhook/:secret', (req: Request, res: Response) => {
  const expected = process.env.TELEGRAM_WEBHOOK_SECRET?.trim() || '';
  const received = String(req.params.secret || '');
  if (!expected || !constantTimeEqual(received, expected)) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  res.status(200).json({ ok: true });
  void telegramBot.handleUpdate(req.body);
});

// ==================== MANUAL UPI WITHDRAWAL ROUTES ====================

app.post('/api/withdrawals', walletRateLimit, requireUser, async (req: AuthedRequest, res: Response) => {
  const rawBody = { method: 'upi', ...(req.body || {}) };
  const parsed = CreateWithdrawalSchema.safeParse(rawBody);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid withdrawal details' });
    return;
  }

  const settings = store.read((db) => db.settings);
  if (parsed.data.method === 'upi' && !settings.upiWithdrawalsEnabled) {
    res.status(403).json({ error: 'UPI withdrawals are currently paused by admin.' });
    return;
  }
  if (parsed.data.method === 'crypto' && !settings.cryptoWithdrawalsEnabled) {
    res.status(403).json({ error: 'Crypto withdrawals are currently paused by admin.' });
    return;
  }

  const amount = roundMoney(parsed.data.amount);
  if (amount < settings.minWithdrawalInr || amount > settings.maxWithdrawalInr) {
    res.status(400).json({
      error: `Withdrawal amount must be between ₹${settings.minWithdrawalInr} and ₹${settings.maxWithdrawalInr}.`,
    });
    return;
  }

  const userId = req.session!.sub;
  const payload = parsed.data;
  const rate = Math.max(1, Number(settings.usdtInrRate) || 88);

  const clientIp = getClientIp(req);
  const outcome = await store.transact((db) => {
    const user = db.users.find((u) => u.id === userId);
    if (!user) return { error: 'Account not found' as const, status: 404 as const };
    if (user.balance < amount) {
      return { error: 'Insufficient wallet balance for withdrawal.' as const, status: 400 as const };
    }

    const nowIso = new Date().toISOString();
    const requestCode = `WD${Date.now().toString().slice(-6)}${crypto
      .randomBytes(2)
      .toString('hex')
      .toUpperCase()}`;

    user.balance = roundMoney(user.balance - amount);
    user.lastActiveAt = nowIso;
    recordUserIp(user, clientIp);

    const wd: WithdrawalRequest =
      payload.method === 'crypto'
        ? {
            id: crypto.randomUUID(),
            requestCode,
            userId: user.id,
            username: user.username,
            telegramId: user.telegramId,
            telegramUsername: user.telegramUsername,
            method: 'crypto',
            amount,
            accountHolder: payload.accountHolder,
            cryptoNetwork: payload.cryptoNetwork,
            cryptoAddress: payload.cryptoAddress,
            usdtAmount: roundMoney(amount / rate),
            usdtRateUsed: rate,
            status: 'pending',
            source: 'miniapp',
            createdAt: nowIso,
          }
        : {
            id: crypto.randomUUID(),
            requestCode,
            userId: user.id,
            username: user.username,
            telegramId: user.telegramId,
            telegramUsername: user.telegramUsername,
            method: 'upi',
            amount,
            upiId: payload.upiId,
            accountHolder: payload.accountHolder,
            status: 'pending',
            source: 'miniapp',
            createdAt: nowIso,
          };
    db.withdrawals.push(wd);

    db.transactions.push({
      id: crypto.randomUUID(),
      userId: user.id,
      username: user.username,
      type: 'withdrawal_request',
      amount: -amount,
      balanceAfter: user.balance,
      referenceId: requestCode,
      description:
        payload.method === 'crypto'
          ? `Crypto Withdrawal (${payload.cryptoNetwork} · ${wd.usdtAmount?.toFixed(2)} USDT)`
          : `UPI Withdrawal Request (${payload.upiId})`,
      createdAt: nowIso,
    });

    return { withdrawal: wd, balance: user.balance };
  });

  if ('error' in outcome && outcome.error) {
    res.status(outcome.status ?? 400).json({ error: outcome.error });
    return;
  }

  // Do not broadcast player's UPI ID / crypto wallet over public WebSocket
  broadcastWs('withdrawal:created', {
    id: outcome.withdrawal.id,
    requestCode: outcome.withdrawal.requestCode,
    userId,
    method: outcome.withdrawal.method,
    amount: outcome.withdrawal.amount,
  });
  broadcastWs('wallet:updated', { userId, balance: outcome.balance });
  void telegramBot.notifyAdminNewWithdrawal(outcome.withdrawal);

  res.status(201).json(outcome);
});

// ==================== ADMIN PANEL API (/admin) ====================

app.get('/api/admin/auth-status', (_req: Request, res: Response) => {
  res.json({ source: getAdminAuthSource() });
});

app.post('/api/admin/setup', adminAuthRateLimit, async (req: Request, res: Response) => {
  const source = getAdminAuthSource();
  if (source !== 'unclaimed') {
    res.status(409).json({ error: 'Admin passcode is already configured' });
    return;
  }

  const parsed = AdminSetupSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Passcode must be at least 8 characters' });
    return;
  }

  const hash = hashSecret(parsed.data.passcode);
  const locked = await store.transact((db) => {
    if (db.adminPasscodeHash) return false;
    db.adminPasscodeHash = hash;
    db.auditLogs.push({
      id: crypto.randomUUID(),
      actor: 'admin',
      action: 'admin_claimed',
      target: 'system',
      detail: 'Admin passcode initialized via first-run setup',
      createdAt: new Date().toISOString(),
    });
    return true;
  });

  if (!locked) {
    res.status(409).json({ error: 'Admin passcode is already configured' });
    return;
  }

  const token = issueToken('admin', 'admin', 'admin');
  res.status(201).json({ token, source: 'claimed' });
});

app.post('/api/admin/login', adminAuthRateLimit, (req: Request, res: Response) => {
  const parsed = AdminLoginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Enter the admin passcode' });
    return;
  }
  const source = getAdminAuthSource();
  if (source === 'unclaimed') {
    res.status(409).json({ error: 'Admin passcode has not been set up yet' });
    return;
  }
  if (!verifyAdminPasscode(parsed.data.passcode)) {
    res.status(401).json({ error: 'Invalid admin passcode' });
    return;
  }
  const token = issueToken('admin', 'admin', 'admin');
  res.json({ token, source });
});

app.get('/api/admin/dashboard', requireAdmin, (_req: AuthedRequest, res: Response) => {
  const bot = telegramBot.getStatus();
  const tp = getTaknaPayConfig();
  const publicUrl = getPublicAppUrl();
  const todayStr = new Date().toISOString().slice(0, 10);

  const payload = store.read((db) => {
    const pendingWithdrawals = db.withdrawals.filter((w) => w.status === 'pending');
    const approvedWithdrawals = db.withdrawals.filter((w) => w.status === 'approved');
    const paidDeposits = db.deposits.filter((d) => d.status === 'paid');
    const pendingCryptoDeposits = db.deposits.filter(
      (d) => d.method === 'crypto' && d.status === 'pending_review',
    );
    const paidDepositsToday = paidDeposits
      .filter((d) => (d.paidAt || d.createdAt).startsWith(todayStr))
      .reduce((acc, d) => acc + d.amount, 0);
    const totalBetVolume = db.bets.reduce((acc, b) => acc + b.totalStake, 0);
    const totalBetPayout = db.bets.reduce((acc, b) => acc + b.actualPayout, 0);
    const totalReferralBonusPaid = db.referralEarnings.reduce((acc, r) => acc + r.bonusAmount, 0);

    const stats: AdminOverviewStats = {
      totalUsers: db.users.length,
      totalUserBalance: roundMoney(db.users.reduce((acc, u) => acc + u.balance, 0)),
      pendingWithdrawalsCount: pendingWithdrawals.length,
      pendingWithdrawalsAmount: roundMoney(pendingWithdrawals.reduce((acc, w) => acc + w.amount, 0)),
      pendingCryptoDepositsCount: pendingCryptoDeposits.length,
      pendingCryptoDepositsAmount: roundMoney(pendingCryptoDeposits.reduce((acc, d) => acc + d.amount, 0)),
      completedWithdrawalsAmount: roundMoney(approvedWithdrawals.reduce((acc, w) => acc + w.amount, 0)),
      paidDepositsToday: roundMoney(paidDepositsToday),
      paidDepositsTotal: roundMoney(paidDeposits.reduce((acc, d) => acc + d.amount, 0)),
      pendingDepositsCount: db.deposits.filter((d) => d.status === 'pending' || d.status === 'pending_review').length,
      totalBetVolume: roundMoney(totalBetVolume),
      totalBetPayout: roundMoney(totalBetPayout),
      totalReferralBonusPaid: roundMoney(totalReferralBonusPaid),
      housePnL: roundMoney(totalBetVolume - totalBetPayout - totalReferralBonusPaid),
    };

    const integrations: IntegrationStatus = {
      telegramBotConfigured: bot.configured,
      telegramBotUsername: bot.username,
      telegramMode: bot.mode,
      telegramAdminLinked: bot.adminLinked,
      telegramMenuButtonReady: bot.menuButtonReady,
      taknaPayConfigured: tp.gatewayConfigured,
      taknaPayBaseUrl: tp.baseUrl,
      taknaPayUpiConfigured: tp.upiConfigured,
      webhookEndpoint: publicUrl
        ? `${publicUrl}/api/payment-webhook`
        : '/api/payment-webhook',
      miniAppUrl: publicUrl || '/',
      adminPanelUrl: publicUrl ? `${publicUrl}/admin` : '/admin',
      healthUrl: publicUrl ? `${publicUrl}/healthz` : '/healthz',
      adminAuthSource: getAdminAuthSource(),
      telegramOnlyLogin: process.env.TELEGRAM_ONLY_LOGIN === 'true',
    };

    return {
      stats,
      settings: db.settings,
      autoRisk: db.autoRisk,
      riskTelemetry: gameEngine.getRiskTelemetry(),
      integrations,
      rounds: gameEngine.getAdminRoundStates(),
      exposures: {
        '30s': gameEngine.getExposure('30s'),
        '1m': gameEngine.getExposure('1m'),
        '2m': gameEngine.getExposure('2m'),
      },
      smartPreview: {
        '30s': gameEngine.computeSmartBalls('30s'),
        '1m': gameEngine.computeSmartBalls('1m'),
        '2m': gameEngine.computeSmartBalls('2m'),
      },
      withdrawals: [...db.withdrawals].reverse().slice(0, 120),
      deposits: [...db.deposits].reverse().slice(0, 120),
      users: db.users.map((u) => store.toPublicUser(u)).reverse().slice(0, 120),
      referralEarnings: [...db.referralEarnings].reverse().slice(0, 80),
      blockedIps: [...db.blockedIps].reverse(),
      auditLogs: [...db.auditLogs].reverse().slice(0, 60),
      recentRounds: GAME_MODES.reduce(
        (acc, m) => {
          acc[m] = db.rounds.filter((r) => r.mode === m).slice(-10).reverse();
          return acc;
        },
        {} as Record<GameMode, typeof db.rounds>,
      ),
    };
  });

  res.json(payload);
});

app.put('/api/admin/auto-risk', requireAdmin, async (req: AuthedRequest, res: Response) => {
  const parsed = AdminAutoRiskSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid auto-risk settings' });
    return;
  }

  const nextAutoRisk = await store.transact((db) => {
    const cleanTiers: Record<string, number> = { ...DEFAULT_STAKE_WIN_CHANCE_PCT };
    const sourceTiers = parsed.data.stakeTierWinChancePct || db.autoRisk.stakeTierWinChancePct;
    for (const tier of FIXED_STAKE_TIERS) {
      const k = String(tier);
      const val = sourceTiers?.[k];
      if (typeof val === 'number' && Number.isFinite(val)) {
        cleanTiers[k] = roundMoney(Math.max(0, Math.min(100, val)));
      }
    }

    db.autoRisk = {
      ...parsed.data,
      targetWinRatePct: roundMoney(parsed.data.targetWinRatePct),
      maxPayoutPoolPct: roundMoney(parsed.data.maxPayoutPoolPct),
      houseReserveBalance: roundMoney(parsed.data.houseReserveBalance),
      highStakeThreshold: roundMoney(parsed.data.highStakeThreshold),
      stakeTierWinChancePct: cleanTiers,
    };
    db.auditLogs.push({
      id: crypto.randomUUID(),
      actor: 'admin',
      action: 'auto_risk_updated',
      target: 'engine',
      detail: `${db.autoRisk.enabled ? 'ON' : 'OFF'} · ${db.autoRisk.difficulty} · ₹10=${cleanTiers['10']}% … ₹1000=${cleanTiers['1000']}% · Reserve ₹${db.autoRisk.houseReserveBalance}`,
      createdAt: new Date().toISOString(),
    });
    return { ...db.autoRisk };
  });

  res.json({ autoRisk: nextAutoRisk });
});

app.get('/api/admin/settings', requireAdmin, (_req: AuthedRequest, res: Response) => {
  res.json({ settings: store.read((db) => db.settings) });
});

app.put('/api/admin/settings', requireAdmin, async (req: AuthedRequest, res: Response) => {
  const parsed = AdminSettingsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid settings payload' });
    return;
  }
  if (parsed.data.minDepositInr > parsed.data.maxDepositInr) {
    res.status(400).json({ error: 'Minimum deposit cannot exceed maximum deposit.' });
    return;
  }
  if (parsed.data.minWithdrawalInr > parsed.data.maxWithdrawalInr) {
    res.status(400).json({ error: 'Minimum withdrawal cannot exceed maximum withdrawal.' });
    return;
  }

  const nextSettings: AppSettings = await store.transact((db) => {
    db.settings = {
      ...db.settings,
      ...parsed.data,
      usdtInrRate: roundMoney(parsed.data.usdtInrRate),
      minDepositInr: Math.round(parsed.data.minDepositInr),
      maxDepositInr: Math.round(parsed.data.maxDepositInr),
      minWithdrawalInr: Math.round(parsed.data.minWithdrawalInr),
      maxWithdrawalInr: Math.round(parsed.data.maxWithdrawalInr),
      referralBonusPct:
        typeof parsed.data.referralBonusPct === 'number'
          ? roundMoney(Math.max(0, Math.min(50, parsed.data.referralBonusPct)))
          : db.settings.referralBonusPct ?? 10,
    };
    db.auditLogs.push({
      id: crypto.randomUUID(),
      actor: 'admin',
      action: 'settings_updated',
      target: 'app_settings',
      detail: `Rate ₹${db.settings.usdtInrRate}/USDT · Binance ${db.settings.binanceNetwork}`,
      createdAt: new Date().toISOString(),
    });
    return { ...db.settings };
  });

  broadcastWs('settings:updated', nextSettings);
  res.json({ settings: nextSettings });
});

app.post('/api/admin/rounds/estimate', requireAdmin, (req: AuthedRequest, res: Response) => {
  const parsed = AdminEstimateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid ball sequence' });
    return;
  }
  const { mode, balls } = parsed.data;
  const cfg = ROOM_CONFIGS[mode];
  if (balls.length !== cfg.slotCount) {
    res.status(400).json({ error: `Expected ${cfg.slotCount} balls for ${mode}` });
    return;
  }
  res.json(gameEngine.estimatePayout(mode, balls as BallColor[]));
});

app.post('/api/admin/rounds/override', requireAdmin, async (req: AuthedRequest, res: Response) => {
  const parsed = AdminOverrideSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid winner configuration' });
    return;
  }
  const { mode, overrideMode, balls } = parsed.data;
  const cfg = ROOM_CONFIGS[mode];

  if (overrideMode === 'admin') {
    if (!balls || balls.length !== cfg.slotCount || !balls.every((b) => cfg.colors.includes(b as BallColor))) {
      res.status(400).json({
        error: `Select a valid color for all ${cfg.slotCount} slots in the ${mode} room.`,
      });
      return;
    }
  }

  await gameEngine.setOverride(mode, overrideMode, (balls as BallColor[]) || null);
  res.json({
    ok: true,
    mode,
    overrideMode,
    overrideBalls: overrideMode === 'admin' ? balls : null,
  });
});

app.post('/api/admin/withdrawals/:id/approve', requireAdmin, async (req: AuthedRequest, res: Response) => {
  const parsed = AdminApproveWithdrawalSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Valid UTR / Transaction ID required' });
    return;
  }

  const targetId = String(req.params.id || '');
  const updated = await store.transact((db) => {
    const wd = db.withdrawals.find((w) => w.id === targetId || w.requestCode === targetId);
    if (!wd) return { error: 'Withdrawal request not found' as const, status: 404 as const };
    if (wd.status !== 'pending') {
      return { error: `Withdrawal is already ${wd.status}` as const, status: 409 as const };
    }

    const nowIso = new Date().toISOString();
    wd.status = 'approved';
    wd.utrNumber = parsed.data.utrNumber;
    wd.adminNote =
      parsed.data.adminNote ||
      (wd.method === 'crypto' ? `Sent manually via ${wd.cryptoNetwork || 'USDT'}` : 'Transferred manually via UPI');
    wd.processedAt = nowIso;

    const user = db.users.find((u) => u.id === wd.userId);
    if (user) {
      user.totalWithdrawn = roundMoney(user.totalWithdrawn + wd.amount);
    }

    const destLabel =
      wd.method === 'crypto'
        ? `${wd.cryptoNetwork || 'USDT'} ${wd.cryptoAddress || ''} (${wd.usdtAmount?.toFixed(2) ?? '—'} USDT)`
        : wd.upiId || 'UPI';

    db.auditLogs.push({
      id: crypto.randomUUID(),
      actor: 'admin',
      action: 'withdrawal_approved',
      target: wd.requestCode,
      detail: `Approved ₹${wd.amount.toFixed(2)} to ${destLabel} · Ref ${wd.utrNumber}`,
      createdAt: nowIso,
    });

    return { withdrawal: { ...wd } };
  });

  if ('error' in updated && updated.error) {
    res.status(updated.status ?? 400).json({ error: updated.error });
    return;
  }

  // Broadcast only non-sensitive status metadata (no UPI ID / wallet address leaked to other clients)
  broadcastWs('withdrawal:resolved', {
    id: updated.withdrawal.id,
    requestCode: updated.withdrawal.requestCode,
    userId: updated.withdrawal.userId,
    status: updated.withdrawal.status,
    utrNumber: updated.withdrawal.utrNumber,
  });
  if (updated.withdrawal.telegramId) {
    const destLine =
      updated.withdrawal.method === 'crypto'
        ? `Network: ${updated.withdrawal.cryptoNetwork || 'USDT'}\nWallet: ${updated.withdrawal.cryptoAddress || '—'}\nUSDT Sent: ${updated.withdrawal.usdtAmount?.toFixed(2) ?? '—'} USDT`
        : `UPI ID: ${updated.withdrawal.upiId || '—'}`;
    void telegramBot.sendMessage(
      updated.withdrawal.telegramId,
      `Withdrawal Approved!\nRequest ID: ${updated.withdrawal.requestCode}\nAmount: ₹${updated.withdrawal.amount.toFixed(
        2,
      )}\n${destLine}\n${updated.withdrawal.method === 'crypto' ? 'TxID' : 'UTR / Transaction ID'}: ${
        updated.withdrawal.utrNumber
      }`,
    );
  }

  res.json(updated);
});

app.post('/api/admin/withdrawals/:id/reject', requireAdmin, async (req: AuthedRequest, res: Response) => {
  const parsed = AdminRejectWithdrawalSchema.safeParse(req.body);
  const reason = parsed.success && parsed.data.reason ? parsed.data.reason : 'Rejected by admin';

  const targetId = String(req.params.id || '');
  const outcome = await store.transact((db) => {
    const wd = db.withdrawals.find((w) => w.id === targetId || w.requestCode === targetId);
    if (!wd) return { error: 'Withdrawal request not found' as const, status: 404 as const };
    if (wd.status !== 'pending') {
      return { error: `Withdrawal is already ${wd.status}` as const, status: 409 as const };
    }

    const nowIso = new Date().toISOString();
    wd.status = 'rejected';
    wd.adminNote = reason;
    wd.processedAt = nowIso;

    const user = db.users.find((u) => u.id === wd.userId);
    let newBalance = 0;
    if (user) {
      user.balance = roundMoney(user.balance + wd.amount);
      newBalance = user.balance;
      db.transactions.push({
        id: crypto.randomUUID(),
        userId: user.id,
        username: user.username,
        type: 'withdrawal_refund',
        amount: wd.amount,
        balanceAfter: user.balance,
        referenceId: wd.requestCode,
        description: `Refund · ${reason}`,
        createdAt: nowIso,
      });
    }

    db.auditLogs.push({
      id: crypto.randomUUID(),
      actor: 'admin',
      action: 'withdrawal_rejected',
      target: wd.requestCode,
      detail: `Refunded ₹${wd.amount.toFixed(2)} · ${reason}`,
      createdAt: nowIso,
    });

    return { withdrawal: { ...wd }, newBalance };
  });

  if ('error' in outcome && outcome.error) {
    res.status(outcome.status ?? 400).json({ error: outcome.error });
    return;
  }

  broadcastWs('withdrawal:resolved', {
    id: outcome.withdrawal.id,
    requestCode: outcome.withdrawal.requestCode,
    userId: outcome.withdrawal.userId,
    status: outcome.withdrawal.status,
  });
  broadcastWs('wallet:updated', { userId: outcome.withdrawal.userId, balance: outcome.newBalance });

  if (outcome.withdrawal.telegramId) {
    void telegramBot.sendMessage(
      outcome.withdrawal.telegramId,
      `Withdrawal Rejected & Refunded\nRequest ID: ${outcome.withdrawal.requestCode}\nAmount: ₹${outcome.withdrawal.amount.toFixed(
        2,
      )}\nReason: ${reason}\nUpdated Balance: ₹${outcome.newBalance.toFixed(2)}`,
    );
  }

  res.json(outcome);
});

app.post('/api/admin/deposits/:orderId/mark-paid', requireAdmin, async (req: AuthedRequest, res: Response) => {
  const parsed = AdminConfirmDepositSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid confirmation payload' });
    return;
  }
  const orderId = String(req.params.orderId || '');
  const result = await settleDepositOrderPaid({
    orderId,
    payerUtr: parsed.data.payerUtr || `TPMANUAL${Date.now().toString().slice(-6)}`,
    actor: 'admin_manual_confirm',
  });

  if (!result.order) {
    res.status(404).json({ error: 'Deposit order not found' });
    return;
  }
  if (result.alreadyProcessed) {
    res.status(409).json({ error: 'Deposit order is already paid' });
    return;
  }
  if (result.rejectedOrder) {
    res.status(409).json({ error: 'Deposit order was already rejected' });
    return;
  }
  if (result.duplicateUtr) {
    res.status(409).json({ error: 'That UTR / Transaction ID was already used on another order' });
    return;
  }

  broadcastWs('deposit:paid', {
    order: {
      orderId: result.order.orderId,
      userId: result.order.userId,
      method: result.order.method,
      amount: result.order.amount,
      status: result.order.status,
    },
  });
  broadcastWs('wallet:updated', { userId: result.order.userId, balance: result.newBalance });

  if (result.telegramId) {
    const label = result.order.method === 'crypto' ? 'Binance USDT Deposit Approved!' : 'Deposit Confirmed!';
    const extra =
      result.order.method === 'crypto' && result.order.usdtAmount
        ? `\nUSDT Verified: ${result.order.usdtAmount.toFixed(2)} USDT (${result.order.cryptoNetwork || 'TRC20'})`
        : '';
    void telegramBot.sendMessage(
      result.telegramId,
      `${label}\nOrder ID: ${result.order.orderId}\nAmount: ₹${result.order.amount.toFixed(
        2,
      )}${extra}\nUpdated Balance: ₹${(result.newBalance ?? 0).toFixed(2)}`,
    );
  }

  res.json({ order: result.order, newBalance: result.newBalance });
});

app.post('/api/admin/deposits/:orderId/reject', requireAdmin, async (req: AuthedRequest, res: Response) => {
  const parsed = AdminRejectDepositSchema.safeParse(req.body);
  const reason = parsed.success && parsed.data.reason ? parsed.data.reason : 'Verification failed';
  const orderId = String(req.params.orderId || '');

  const outcome = await store.transact((db) => {
    const order = db.deposits.find((d) => d.orderId === orderId || d.id === orderId);
    if (!order) return { error: 'Deposit order not found' as const, status: 404 as const };
    if (order.status === 'paid') {
      return { error: 'Deposit order is already paid and cannot be rejected.' as const, status: 409 as const };
    }
    if (order.status === 'rejected') {
      return { error: 'Deposit order is already rejected.' as const, status: 409 as const };
    }

    const nowIso = new Date().toISOString();
    order.status = 'rejected';
    order.adminNote = reason;
    order.processedAt = nowIso;

    db.auditLogs.push({
      id: crypto.randomUUID(),
      actor: 'admin',
      action: 'deposit_rejected',
      target: order.orderId,
      detail: `Rejected ${order.method === 'crypto' ? 'crypto' : 'UPI'} deposit · ${reason}`,
      createdAt: nowIso,
    });

    const user = db.users.find((u) => u.id === order.userId);
    return { order: { ...order }, telegramId: user?.telegramId };
  });

  if ('error' in outcome && outcome.error) {
    res.status(outcome.status ?? 400).json({ error: outcome.error });
    return;
  }

  broadcastWs('deposit:rejected', {
    orderId: outcome.order.orderId,
    userId: outcome.order.userId,
    status: outcome.order.status,
    adminNote: outcome.order.adminNote,
  });
  if (outcome.telegramId) {
    void telegramBot.sendMessage(
      outcome.telegramId,
      `Deposit Rejected\nOrder ID: ${outcome.order.orderId}\nAmount: ₹${outcome.order.amount.toFixed(
        2,
      )}\nReason: ${reason}\nPlease verify your TxID / payment details or contact support.`,
    );
  }

  res.json({ order: outcome.order });
});

app.post('/api/admin/users/:id/block', requireAdmin, async (req: AuthedRequest, res: Response) => {
  const parsed = z
    .object({
      blocked: z.boolean(),
      reason: z.string().trim().max(160).optional(),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid block payload' });
    return;
  }

  const userId = String(req.params.id || '');
  const { blocked, reason } = parsed.data;
  const outcome = await store.transact((db) => {
    const user = db.users.find((u) => u.id === userId);
    if (!user) return { error: 'User not found' as const, status: 404 as const };
    const nowIso = new Date().toISOString();
    user.isBlocked = blocked;
    if (blocked) {
      user.blockedReason = reason || 'Blocked by admin';
      user.blockedAt = nowIso;
    } else {
      user.blockedReason = undefined;
      user.blockedAt = undefined;
    }
    db.auditLogs.push({
      id: crypto.randomUUID(),
      actor: 'admin',
      action: blocked ? 'user_blocked' : 'user_unblocked',
      target: user.username,
      detail: blocked ? user.blockedReason || 'Blocked by admin' : 'Account unblocked',
      createdAt: nowIso,
    });
    return { user: store.toPublicUser(user) };
  });

  if ('error' in outcome && outcome.error) {
    res.status(outcome.status ?? 400).json({ error: outcome.error });
    return;
  }

  broadcastWs('user:blocked', {
    userId: outcome.user.id,
    blocked,
    reason: outcome.user.blockedReason,
  });
  res.json(outcome);
});

app.post('/api/admin/ips/block', requireAdmin, async (req: AuthedRequest, res: Response) => {
  const parsed = z
    .object({
      ip: z.string().trim().min(3, 'Enter a valid IP address').max(64),
      reason: z.string().trim().max(160).optional(),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid IP address' });
    return;
  }

  const ip = parsed.data.ip.replace(/^::ffff:/, '').trim();
  const reason = parsed.data.reason || 'Blocked by admin';
  const entry = await store.transact((db) => {
    const existing = db.blockedIps.find((x) => x.ip === ip);
    const nowIso = new Date().toISOString();
    if (existing) {
      existing.reason = reason;
      existing.blockedAt = nowIso;
      return { ...existing };
    }
    const created = { ip, reason, blockedAt: nowIso };
    db.blockedIps.push(created);
    db.auditLogs.push({
      id: crypto.randomUUID(),
      actor: 'admin',
      action: 'ip_blocked',
      target: ip,
      detail: reason,
      createdAt: nowIso,
    });
    return created;
  });

  broadcastWs('ip:blocked', { updated: true });
  res.status(201).json({ entry });
});

app.post('/api/admin/ips/unblock', requireAdmin, async (req: AuthedRequest, res: Response) => {
  const parsed = z
    .object({
      ip: z.string().trim().min(3).max(64),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid IP address' });
    return;
  }

  const ip = parsed.data.ip.replace(/^::ffff:/, '').trim();
  await store.transact((db) => {
    db.blockedIps = db.blockedIps.filter((x) => x.ip !== ip);
    db.auditLogs.push({
      id: crypto.randomUUID(),
      actor: 'admin',
      action: 'ip_unblocked',
      target: ip,
      detail: 'IP unblocked',
      createdAt: new Date().toISOString(),
    });
  });

  broadcastWs('ip:unblocked', { updated: true });
  res.json({ ok: true, ip });
});

app.post('/api/admin/users/:id/balance', requireAdmin, async (req: AuthedRequest, res: Response) => {
  const parsed = AdminBalanceAdjustSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid adjustment' });
    return;
  }
  const userId = String(req.params.id || '');
  const amount = roundMoney(parsed.data.amount);

  const outcome = await store.transact((db) => {
    const user = db.users.find((u) => u.id === userId);
    if (!user) return { error: 'User not found' as const, status: 404 as const };
    if (parsed.data.action === 'debit' && user.balance < amount) {
      return { error: 'User has insufficient balance for this debit' as const, status: 400 as const };
    }
    const nowIso = new Date().toISOString();
    const delta = parsed.data.action === 'credit' ? amount : -amount;
    user.balance = roundMoney(user.balance + delta);
    if (delta > 0) user.totalDeposited = roundMoney(user.totalDeposited + amount);

    db.transactions.push({
      id: crypto.randomUUID(),
      userId: user.id,
      username: user.username,
      type: parsed.data.action === 'credit' ? 'admin_credit' : 'admin_debit',
      amount: delta,
      balanceAfter: user.balance,
      referenceId: `ADM${Date.now().toString().slice(-6)}`,
      description: `Admin ${parsed.data.action} · ${parsed.data.note}`,
      createdAt: nowIso,
    });

    db.auditLogs.push({
      id: crypto.randomUUID(),
      actor: 'admin',
      action: `user_balance_${parsed.data.action}`,
      target: user.username,
      detail: `${delta >= 0 ? '+' : ''}₹${delta.toFixed(2)} · ${parsed.data.note}`,
      createdAt: nowIso,
    });

    return { user: store.toPublicUser(user) };
  });

  if ('error' in outcome && outcome.error) {
    res.status(outcome.status ?? 400).json({ error: outcome.error });
    return;
  }

  broadcastWs('wallet:updated', { userId: outcome.user.id, balance: outcome.user.balance });
  res.json(outcome);
});

// ==================== SERVER & VITE BOOTSTRAP ====================

async function bootstrap(): Promise<void> {
  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });
  const wsCountByIp = new Map<string, number>();
  const MAX_WS_PER_IP = 15;

  wss.on('connection', (socket, req) => {
    const ip = getClientIp(req as unknown as Request);
    const currentCount = wsCountByIp.get(ip) || 0;
    if (currentCount >= MAX_WS_PER_IP) {
      socket.close(1008, 'Too many connections');
      return;
    }
    wsCountByIp.set(ip, currentCount + 1);
    wsClients.add(socket);

    socket.send(
      JSON.stringify({
        event: 'init',
        payload: {
          rounds: gameEngine.getPublicRoundStates(),
        },
      }),
    );

    const cleanup = () => {
      wsClients.delete(socket);
      const next = (wsCountByIp.get(ip) || 1) - 1;
      if (next <= 0) wsCountByIp.delete(ip);
      else wsCountByIp.set(ip, next);
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  });

  // Global error handler — never leak internal stack traces
  app.use((_err: Error, _req: Request, res: Response, _next: express.NextFunction) => {
    if (!res.headersSent) {
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  telegramBot.configureHooks({
    onWalletUpdated: (userId, balance) => broadcastWs('wallet:updated', { userId, balance }),
    onWithdrawalCreated: (wd) =>
      broadcastWs('withdrawal:created', {
        id: wd.id,
        requestCode: wd.requestCode,
        userId: wd.userId,
        method: wd.method,
        amount: wd.amount,
      }),
    onWithdrawalResolved: (wd) =>
      broadcastWs('withdrawal:resolved', {
        id: wd.id,
        requestCode: wd.requestCode,
        userId: wd.userId,
        status: wd.status,
      }),
  });

  gameEngine.start((event, payload) => {
    if (event === 'referral:earned') {
      const ref = payload as {
        referrerId: string;
        referrerTelegramId?: string;
        referrerBalance: number;
        referredUsername: string;
        winAmount: number;
        bonusAmount: number;
        bonusPct: number;
        mode: GameMode;
        periodId: string;
      };
      if (ref.referrerTelegramId) {
        void telegramBot.notifyReferralBonus({
          telegramId: ref.referrerTelegramId,
          referredUsername: ref.referredUsername,
          winAmount: ref.winAmount,
          bonusAmount: ref.bonusAmount,
          bonusPct: ref.bonusPct,
          balance: ref.referrerBalance,
        });
      }
      // Scrub telegramId before broadcasting over WebSocket
      const { referrerTelegramId: _tg, ...publicRefPayload } = ref;
      broadcastWs(event, publicRefPayload);
      return;
    }
    broadcastWs(event, payload);
  });

  setInterval(() => {
    expireOldDeposits();
  }, 30_000);

  void telegramBot.start();

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
      app.get('*', (req, res) => {
        if (req.path.startsWith('/api/')) {
          res.status(404).json({ error: 'Not found' });
          return;
        }
        // Both / (Telegram Mini App) and /admin (Admin Website) resolve cleanly via SPA router
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`ChromaTrade server running on http://localhost:${PORT}`);
    const publicUrl = getPublicAppUrl();
    const keepAliveEnabled =
      process.env.NODE_ENV === 'production' &&
      process.env.KEEP_ALIVE !== 'false' &&
      publicUrl.startsWith('https://');
    if (keepAliveEnabled) {
      const intervalMin = Math.max(1, Number(process.env.PING_INTERVAL_MIN || 5));
      setInterval(() => {
        void fetch(`${publicUrl}/healthz`, { signal: AbortSignal.timeout(10000) }).catch(() => {});
      }, intervalMin * 60 * 1000);
    }
  });
}

void bootstrap();
