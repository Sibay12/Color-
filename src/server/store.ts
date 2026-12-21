import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  AppSettings,
  AutoRiskSettings,
  BallColor,
  BetRecord,
  BlockedIpEntry,
  DEFAULT_APP_SETTINGS,
  DEFAULT_AUTO_RISK_SETTINGS,
  DEFAULT_STAKE_WIN_CHANCE_PCT,
  DepositOrder,
  GAME_MODES,
  GameMode,
  REFERRAL_CODE_REGEX,
  ReferralEarningRecord,
  ROOM_CONFIGS,
  RoundRecord,
  TransactionRecord,
  UserPublic,
  WithdrawalRequest,
} from '../shared/types.ts';

export interface UserRecord extends UserPublic {
  passwordHash?: string;
}

export interface AuditLogEntry {
  id: string;
  actor: string;
  action: string;
  target: string;
  detail: string;
  createdAt: string;
}

export interface RoundOverrideEntry {
  mode: 'rng' | 'admin' | 'smart';
  balls: BallColor[] | null;
}

export interface DatabaseSchema {
  users: UserRecord[];
  rounds: RoundRecord[];
  bets: BetRecord[];
  deposits: DepositOrder[];
  withdrawals: WithdrawalRequest[];
  transactions: TransactionRecord[];
  referralEarnings: ReferralEarningRecord[];
  auditLogs: AuditLogEntry[];
  adminPasscodeHash?: string;
  nextRoundOverrides: Partial<Record<GameMode, RoundOverrideEntry>>;
  periodCounters: Record<GameMode, number>;
  webhookEvents: string[];
  settings: AppSettings;
  autoRisk: AutoRiskSettings;
  blockedIps: BlockedIpEntry[];
}

const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function normalizeReferralCode(raw: string | undefined | null): string {
  if (!raw || typeof raw !== 'string') return '';
  let cleaned = raw.trim().toUpperCase();
  if (cleaned.startsWith('REF_')) {
    cleaned = cleaned.slice(4);
  }
  return cleaned.replace(/[^A-Z0-9]/g, '');
}

export function generateUniqueReferralCode(users: UserRecord[]): string {
  const existing = new Set(users.map((u) => (u.referralCode || '').toUpperCase()));
  for (let attempt = 0; attempt < 40; attempt += 1) {
    let body = '';
    for (let i = 0; i < 6; i += 1) {
      body += REF_ALPHABET[crypto.randomInt(0, REF_ALPHABET.length)];
    }
    const code = `CT${body}`;
    if (!existing.has(code)) return code;
  }
  return `CT${crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 8)}`;
}

/**
 * Safely binds a referrer to a user once.
 * Blocks self-referrals, circular referrals, blocked referrers, and re-binding.
 */
export function bindReferrer(
  db: DatabaseSchema,
  user: UserRecord,
  rawCode?: string | null,
): { ok: boolean; error?: string; referrer?: UserRecord } {
  const code = normalizeReferralCode(rawCode);
  if (!code) return { ok: false, error: 'Enter a valid referral code.' };
  if (!REFERRAL_CODE_REGEX.test(code)) {
    return { ok: false, error: 'Referral code format is invalid.' };
  }
  if (user.referredByUserId) {
    return { ok: false, error: 'A referral code has already been applied to this account.' };
  }
  const referrer = db.users.find(
    (u) => (u.referralCode || '').toUpperCase() === code,
  );
  if (!referrer) {
    return { ok: false, error: 'Referral code not found.' };
  }
  if (referrer.id === user.id || (user.referralCode && user.referralCode.toUpperCase() === code)) {
    return { ok: false, error: 'You cannot use your own referral code.' };
  }
  if (referrer.isBlocked) {
    return { ok: false, error: 'That referral code is currently unavailable.' };
  }
  // Guard against direct 2-user referral loop
  if (referrer.referredByUserId === user.id) {
    return { ok: false, error: 'Circular referral is not allowed.' };
  }

  user.referredByUserId = referrer.id;
  user.referredByCode = referrer.referralCode;
  user.referredByUsername = referrer.username;
  referrer.referralCount = (referrer.referralCount || 0) + 1;
  return { ok: true, referrer };
}

export function recordUserIp(user: UserRecord, rawIp: string): void {
  const ip = (rawIp || '').trim();
  if (!ip || ip === 'unknown') return;
  if (!user.registrationIp) {
    user.registrationIp = ip;
  }
  user.lastIp = ip;
  const list = Array.isArray(user.ipHistory) ? user.ipHistory.filter((x) => x !== ip) : [];
  list.unshift(ip);
  user.ipHistory = list.slice(0, 10);
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');

function formatPeriodPrefix(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

export function drawRandomBalls(mode: GameMode): BallColor[] {
  const cfg = ROOM_CONFIGS[mode];
  const balls: BallColor[] = [];
  for (let i = 0; i < cfg.slotCount; i += 1) {
    balls.push(cfg.colors[crypto.randomInt(0, cfg.colors.length)]);
  }
  return balls;
}

function makeInitialSeedRounds(): RoundRecord[] {
  const now = Date.now();
  const prefix = formatPeriodPrefix(new Date(now));
  const rounds: RoundRecord[] = [];

  for (const mode of GAME_MODES) {
    const cfg = ROOM_CONFIGS[mode];
    const code = mode === '30s' ? '01' : mode === '1m' ? '02' : '03';
    const durMs = cfg.durationSec * 1000;
    for (let i = 12; i >= 1; i -= 1) {
      const seq = 1000 + (13 - i);
      const endedMs = now - i * durMs;
      const startedMs = endedMs - durMs;
      rounds.push({
        id: crypto.randomUUID(),
        periodId: `${prefix}${code}${String(seq).padStart(4, '0')}`,
        mode,
        winningBalls: drawRandomBalls(mode),
        startedAt: new Date(startedMs).toISOString(),
        endedAt: new Date(endedMs).toISOString(),
        totalTickets: 0,
        totalVolume: 0,
        totalPayout: 0,
        source: 'rng',
      });
    }
  }
  return rounds;
}

function createEmptyDb(): DatabaseSchema {
  return {
    users: [],
    rounds: makeInitialSeedRounds(),
    bets: [],
    deposits: [],
    withdrawals: [],
    transactions: [],
    referralEarnings: [],
    auditLogs: [],
    nextRoundOverrides: {},
    periodCounters: {
      '30s': 1013,
      '1m': 1013,
      '2m': 1013,
    },
    webhookEvents: [],
    settings: { ...DEFAULT_APP_SETTINGS },
    autoRisk: {
      ...DEFAULT_AUTO_RISK_SETTINGS,
      stakeTierWinChancePct: { ...DEFAULT_STAKE_WIN_CHANCE_PCT },
    },
    blockedIps: [],
  };
}

class Store {
  private db: DatabaseSchema;
  private writeChain: Promise<void> = Promise.resolve();
  private mutationQueue: Promise<unknown> = Promise.resolve();

  constructor() {
    this.db = this.load();
  }

  private load(): DatabaseSchema {
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }
      if (!fs.existsSync(STORE_PATH)) {
        const fresh = createEmptyDb();
        this.writeSync(fresh);
        return fresh;
      }
      const raw = fs.readFileSync(STORE_PATH, 'utf8');
      const parsed = JSON.parse(raw) as Partial<DatabaseSchema>;
      const fallback = createEmptyDb();

      // Filter only rounds matching the new Bingo-style winningBalls schema
      const validRounds = Array.isArray(parsed.rounds)
        ? parsed.rounds.filter(
            (r) =>
              r &&
              (r.mode === '30s' || r.mode === '1m' || r.mode === '2m') &&
              Array.isArray(r.winningBalls) &&
              r.winningBalls.length === ROOM_CONFIGS[r.mode].slotCount,
          )
        : [];

      const validBets = Array.isArray(parsed.bets)
        ? parsed.bets.filter(
            (b) =>
              b &&
              (b.mode === '30s' || b.mode === '1m' || b.mode === '2m') &&
              Array.isArray(b.picks),
          )
        : [];

      const loadedUsers: UserRecord[] = Array.isArray(parsed.users) ? parsed.users : [];
      for (const u of loadedUsers) {
        if (!u.referralCode || !REFERRAL_CODE_REGEX.test(u.referralCode)) {
          u.referralCode = generateUniqueReferralCode(loadedUsers);
        }
        if (typeof u.referralEarnings !== 'number' || !Number.isFinite(u.referralEarnings)) {
          u.referralEarnings = 0;
        }
        if (typeof u.referralCount !== 'number' || !Number.isFinite(u.referralCount)) {
          u.referralCount = 0;
        }
      }
      // Recalculate referral counts accurately from links
      for (const u of loadedUsers) {
        u.referralCount = loadedUsers.filter((x) => x.referredByUserId === u.id).length;
      }

      const migrated: DatabaseSchema = {
        users: loadedUsers,
        rounds: validRounds.length > 0 ? validRounds : fallback.rounds,
        bets: validBets,
        deposits: Array.isArray(parsed.deposits)
          ? parsed.deposits.map((d) => ({ ...d, method: d.method || 'upi' }))
          : [],
        withdrawals: Array.isArray(parsed.withdrawals)
          ? parsed.withdrawals.map((w) => ({ ...w, method: w.method || 'upi' }))
          : [],
        transactions: Array.isArray(parsed.transactions) ? parsed.transactions : [],
        referralEarnings: Array.isArray(parsed.referralEarnings) ? parsed.referralEarnings : [],
        auditLogs: Array.isArray(parsed.auditLogs) ? parsed.auditLogs : [],
        adminPasscodeHash: typeof parsed.adminPasscodeHash === 'string' ? parsed.adminPasscodeHash : undefined,
        nextRoundOverrides: {},
        periodCounters: {
          '30s': Number(parsed.periodCounters?.['30s']) || 1013,
          '1m': Number(parsed.periodCounters?.['1m']) || 1013,
          '2m': Number(parsed.periodCounters?.['2m']) || 1013,
        },
        webhookEvents: Array.isArray(parsed.webhookEvents) ? parsed.webhookEvents : [],
        settings: {
          ...DEFAULT_APP_SETTINGS,
          ...(parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {}),
        },
        autoRisk: {
          ...DEFAULT_AUTO_RISK_SETTINGS,
          ...(parsed.autoRisk && typeof parsed.autoRisk === 'object' ? parsed.autoRisk : {}),
          stakeTierWinChancePct: {
            ...DEFAULT_STAKE_WIN_CHANCE_PCT,
            ...(parsed.autoRisk &&
            typeof parsed.autoRisk === 'object' &&
            parsed.autoRisk.stakeTierWinChancePct &&
            typeof parsed.autoRisk.stakeTierWinChancePct === 'object'
              ? parsed.autoRisk.stakeTierWinChancePct
              : {}),
          },
        },
        blockedIps: Array.isArray(parsed.blockedIps) ? parsed.blockedIps : [],
      };
      return migrated;
    } catch {
      return createEmptyDb();
    }
  }

  private writeSync(data: DatabaseSchema): void {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const tmpPath = `${STORE_PATH}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, STORE_PATH);
  }

  private schedulePersist(): void {
    if (this.db.rounds.length > 600) {
      const keep: RoundRecord[] = [];
      for (const mode of GAME_MODES) {
        keep.push(...this.db.rounds.filter((r) => r.mode === mode).slice(-150));
      }
      this.db.rounds = keep;
    }
    if (this.db.bets.length > 3000) {
      this.db.bets = this.db.bets.slice(-3000);
    }
    if (this.db.transactions.length > 5000) {
      this.db.transactions = this.db.transactions.slice(-5000);
    }
    if (this.db.referralEarnings.length > 3000) {
      this.db.referralEarnings = this.db.referralEarnings.slice(-3000);
    }
    if (this.db.auditLogs.length > 1000) {
      this.db.auditLogs = this.db.auditLogs.slice(-1000);
    }
    if (this.db.webhookEvents.length > 2000) {
      this.db.webhookEvents = this.db.webhookEvents.slice(-2000);
    }

    const snapshot = JSON.stringify(this.db);
    this.writeChain = this.writeChain
      .then(async () => {
        if (!fs.existsSync(DATA_DIR)) {
          await fs.promises.mkdir(DATA_DIR, { recursive: true });
        }
        const tmpPath = `${STORE_PATH}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        await fs.promises.writeFile(tmpPath, snapshot, 'utf8');
        await fs.promises.rename(tmpPath, STORE_PATH);
      })
      .catch(() => {
        // Keep in-memory state intact
      });
  }

  public transact<T>(fn: (db: DatabaseSchema) => T): Promise<T> {
    const run = this.mutationQueue.then(() => {
      const result = fn(this.db);
      this.schedulePersist();
      return result;
    });
    this.mutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  public read<T>(fn: (db: DatabaseSchema) => T): T {
    return fn(this.db);
  }

  public toPublicUser(user: UserRecord): UserPublic {
    const { passwordHash: _passwordHash, ...pub } = user;
    return pub;
  }

  public generatePeriodId(mode: GameMode): string {
    const code = mode === '30s' ? '01' : mode === '1m' ? '02' : '03';
    const prefix = formatPeriodPrefix(new Date());
    const next = (this.db.periodCounters[mode] || 1013) + 1;
    this.db.periodCounters[mode] = next;
    return `${prefix}${code}${String(next).padStart(4, '0')}`;
  }
}

export const store = new Store();
