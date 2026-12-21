export type GameMode = '30s' | '1m' | '2m';

export type BallColor = 'red' | 'green' | 'blue' | 'yellow' | 'violet' | 'orange';

export interface ColorMeta {
  id: BallColor;
  label: string;
  hex: string;
  bgClass: string;
  ringClass: string;
  textClass: string;
  short: string;
}

export const COLOR_PALETTE: Record<BallColor, ColorMeta> = {
  red: {
    id: 'red',
    label: 'Red',
    hex: '#EF4444',
    bgClass: 'bg-red-500',
    ringClass: 'ring-red-300',
    textClass: 'text-red-400',
    short: 'R',
  },
  green: {
    id: 'green',
    label: 'Green',
    hex: '#10B981',
    bgClass: 'bg-emerald-500',
    ringClass: 'ring-emerald-300',
    textClass: 'text-emerald-400',
    short: 'G',
  },
  blue: {
    id: 'blue',
    label: 'Blue',
    hex: '#3B82F6',
    bgClass: 'bg-blue-500',
    ringClass: 'ring-blue-300',
    textClass: 'text-blue-400',
    short: 'B',
  },
  yellow: {
    id: 'yellow',
    label: 'Yellow',
    hex: '#F59E0B',
    bgClass: 'bg-amber-400',
    ringClass: 'ring-amber-200',
    textClass: 'text-amber-300',
    short: 'Y',
  },
  violet: {
    id: 'violet',
    label: 'Violet',
    hex: '#8B5CF6',
    bgClass: 'bg-violet-500',
    ringClass: 'ring-violet-300',
    textClass: 'text-violet-400',
    short: 'V',
  },
  orange: {
    id: 'orange',
    label: 'Orange',
    hex: '#F97316',
    bgClass: 'bg-orange-500',
    ringClass: 'ring-orange-300',
    textClass: 'text-orange-400',
    short: 'O',
  },
};

export interface RoomConfig {
  mode: GameMode;
  label: string;
  durationSec: number;
  slotCount: number;
  colors: BallColor[];
  minStakePerSlot: number;
  maxStakePerSlot: number;
  stakePresets: number[];
  /** Multiplier paid on every exact position match (2x = double) */
  slotMatchMultiplier: number;
  fullMatchMultiplier: number;
}

/**
 * Fixed per-ball stake amounts enforced across all rooms.
 * Players must select one of these exact amounts per ball (no custom values).
 */
export const FIXED_STAKE_TIERS = [10, 50, 100, 300, 500, 800, 1000] as const;
export type FixedStakeTier = (typeof FIXED_STAKE_TIERS)[number];

/**
 * Server-side default winning chance (%) per fixed stake tier.
 * Bigger stakes carry steeply lower winning chance (25% at ₹10 down to 5% at ₹1000).
 * NEVER sent to public Mini App clients.
 */
export const DEFAULT_STAKE_WIN_CHANCE_PCT: Record<string, number> = {
  '10': 25,
  '50': 20,
  '100': 15,
  '300': 11,
  '500': 8,
  '800': 6,
  '1000': 5,
};

export const ROOM_CONFIGS: Record<GameMode, RoomConfig> = {
  '30s': {
    mode: '30s',
    label: '30s · 4 Balls',
    durationSec: 30,
    slotCount: 4,
    colors: ['red', 'green', 'blue', 'yellow'],
    minStakePerSlot: 10,
    maxStakePerSlot: 1000,
    stakePresets: [...FIXED_STAKE_TIERS],
    slotMatchMultiplier: 2,
    fullMatchMultiplier: 1,
  },
  '1m': {
    mode: '1m',
    label: '1m · 5 Balls',
    durationSec: 60,
    slotCount: 5,
    colors: ['red', 'green', 'blue', 'yellow', 'violet'],
    minStakePerSlot: 10,
    maxStakePerSlot: 1000,
    stakePresets: [...FIXED_STAKE_TIERS],
    slotMatchMultiplier: 2,
    fullMatchMultiplier: 1,
  },
  '2m': {
    mode: '2m',
    label: '2m · 6 Balls',
    durationSec: 120,
    slotCount: 6,
    colors: ['red', 'green', 'blue', 'yellow', 'violet', 'orange'],
    minStakePerSlot: 10,
    maxStakePerSlot: 1000,
    stakePresets: [...FIXED_STAKE_TIERS],
    slotMatchMultiplier: 2,
    fullMatchMultiplier: 1,
  },
};

export const GAME_MODES: GameMode[] = ['30s', '1m', '2m'];
export const LOCK_SECONDS = 5;

export const MIN_DEPOSIT = 100;
export const MAX_DEPOSIT = 100000;
export const MIN_WITHDRAWAL = 100;
export const MAX_WITHDRAWAL = 100000;

/** Default referral bonus paid to the referrer whenever a referred friend wins */
export const REFERRAL_WIN_BONUS_PCT = 10;
export const REFERRAL_CODE_REGEX = /^[A-Z0-9]{4,16}$/;

/**
 * Evaluates a Bingo-style colour position ticket against the winning ball sequence.
 * Players may pick 1 or more slots (each colour at most once per user per round).
 * Every exact matching position pays 2x of the stake per slot.
 */
export function evaluatePositionTicket(
  picks: Array<BallColor | null>,
  winningBalls: BallColor[],
  stakePerSlot: number,
  mode: GameMode,
): { matchedIndices: number[]; matchCount: number; playedCount: number; payout: number; fullMatch: boolean } {
  const cfg = ROOM_CONFIGS[mode];
  const matchedIndices: number[] = [];
  let playedCount = 0;

  for (let i = 0; i < cfg.slotCount; i += 1) {
    const pick = picks[i];
    if (pick) {
      playedCount += 1;
      if (winningBalls[i] === pick) {
        matchedIndices.push(i);
      }
    }
  }

  const matchCount = matchedIndices.length;
  const fullMatch = playedCount === cfg.slotCount && matchCount === cfg.slotCount;
  const payout = roundMoney(matchCount * stakePerSlot * cfg.slotMatchMultiplier);

  return { matchedIndices, matchCount, playedCount, payout, fullMatch };
}

export interface BlockedIpEntry {
  ip: string;
  reason?: string;
  blockedAt: string;
}

export interface UserPublic {
  id: string;
  username: string;
  displayName: string;
  telegramId?: string;
  telegramUsername?: string;
  balance: number;
  totalDeposited: number;
  totalWithdrawn: number;
  totalWagered: number;
  totalWon: number;
  role: 'user' | 'admin';
  referralCode: string;
  referredByUserId?: string;
  referredByCode?: string;
  referredByUsername?: string;
  referralEarnings: number;
  referralCount: number;
  registrationIp?: string;
  lastIp?: string;
  ipHistory?: string[];
  isBlocked?: boolean;
  blockedReason?: string;
  blockedAt?: string;
  createdAt: string;
  lastActiveAt: string;
}

export interface ReferralEarningRecord {
  id: string;
  referrerId: string;
  referrerUsername: string;
  referredUserId: string;
  referredUsername: string;
  betId: string;
  mode: GameMode;
  periodId: string;
  winAmount: number;
  bonusPct: number;
  bonusAmount: number;
  createdAt: string;
}

export interface ReferralFriendSummary {
  id: string;
  username: string;
  displayName: string;
  totalWon: number;
  bonusEarnedForYou: number;
  joinedAt: string;
}

export interface RoundRecord {
  id: string;
  periodId: string;
  mode: GameMode;
  winningBalls: BallColor[];
  startedAt: string;
  endedAt: string;
  totalTickets: number;
  totalVolume: number;
  totalPayout: number;
  source: 'rng' | 'admin' | 'smart' | 'auto_hard';
}

export interface ActiveRoundState {
  mode: GameMode;
  periodId: string;
  durationSec: number;
  slotCount: number;
  startedAtMs: number;
  endsAtMs: number;
  remainingSec: number;
  status: 'open' | 'locked' | 'settling';
  overrideBalls: BallColor[] | null;
  overrideMode: 'rng' | 'admin' | 'smart';
}

export type BetStatus = 'pending' | 'won' | 'lost';

export interface BetRecord {
  id: string;
  userId: string;
  username: string;
  mode: GameMode;
  periodId: string;
  /** Ordered picks per slot index (0..slotCount-1); null means slot not played */
  picks: Array<BallColor | null>;
  stakePerSlot: number;
  playedSlotsCount: number;
  totalStake: number;
  status: BetStatus;
  winningBalls?: BallColor[];
  matchedIndices?: number[];
  matchCount: number;
  fullMatch: boolean;
  actualPayout: number;
  createdAt: string;
  settledAt?: string;
}

export type DepositMethod = 'upi' | 'crypto';
export type DepositStatus = 'pending' | 'pending_review' | 'paid' | 'rejected' | 'expired' | 'failed';
export type CryptoNetwork = 'TRC20' | 'BEP20' | 'Binance Pay';

export interface DepositOrder {
  id: string;
  orderId: string;
  userId: string;
  username: string;
  method: DepositMethod;
  amount: number;
  /** Exact USDT calculated from amount / usdtInrRate for crypto deposits */
  usdtAmount?: number;
  usdtRateUsed?: number;
  cryptoNetwork?: CryptoNetwork;
  cryptoWalletShown?: string;
  txHash?: string;
  adminNote?: string;
  status: DepositStatus;
  upiUri: string;
  /** Validated raw upi://pay?... intent URI returned by TaknaPay for direct UPI app launch */
  upiIntentUrl?: string;
  paymentUrl?: string;
  qrDataUrl: string;
  /** True when QR was generated from live TaknaPay response rather than preview fallback */
  isLiveQr?: boolean;
  gatewayProvider: string;
  gatewayRef?: string;
  payerUtr?: string;
  source: 'miniapp' | 'telegram';
  createdAt: string;
  expiresAt: string;
  paidAt?: string;
  processedAt?: string;
}

export type WithdrawalMethod = 'upi' | 'crypto';
export type WithdrawalStatus = 'pending' | 'approved' | 'rejected';

export interface WithdrawalRequest {
  id: string;
  requestCode: string;
  userId: string;
  username: string;
  telegramId?: string;
  telegramUsername?: string;
  method: WithdrawalMethod;
  amount: number;
  /** Filled when method === 'upi' */
  upiId?: string;
  accountHolder: string;
  /** Filled when method === 'crypto' */
  cryptoNetwork?: CryptoNetwork;
  cryptoAddress?: string;
  usdtAmount?: number;
  usdtRateUsed?: number;
  status: WithdrawalStatus;
  utrNumber?: string;
  adminNote?: string;
  source: 'miniapp' | 'telegram';
  createdAt: string;
  processedAt?: string;
}

/**
 * Non-secret operational settings configurable from /admin.
 * API keys, bot tokens, and secrets ALWAYS stay strictly in Render Environment Variables.
 */
export interface AppSettings {
  usdtInrRate: number;
  cryptoDepositsEnabled: boolean;
  upiDepositsEnabled: boolean;
  cryptoWithdrawalsEnabled: boolean;
  upiWithdrawalsEnabled: boolean;
  binanceNetwork: CryptoNetwork;
  binanceWalletAddress: string;
  binancePayId: string;
  cryptoDepositNote: string;
  supportTelegramHandle: string;
  minDepositInr: number;
  maxDepositInr: number;
  minWithdrawalInr: number;
  maxWithdrawalInr: number;
  /** Percentage of a referred player's winning payout credited to the referrer */
  referralBonusPct: number;
}

export const DEFAULT_APP_SETTINGS: AppSettings = {
  usdtInrRate: 88,
  cryptoDepositsEnabled: true,
  upiDepositsEnabled: true,
  cryptoWithdrawalsEnabled: true,
  upiWithdrawalsEnabled: true,
  binanceNetwork: 'TRC20',
  binanceWalletAddress: '',
  binancePayId: '',
  cryptoDepositNote: 'Send the exact USDT amount via Binance and paste your TxID or Binance Order ID below for manual admin verification.',
  supportTelegramHandle: '',
  minDepositInr: 100,
  maxDepositInr: 100000,
  minWithdrawalInr: 100,
  maxWithdrawalInr: 100000,
  referralBonusPct: REFERRAL_WIN_BONUS_PCT,
};

/**
 * Server-only Auto Risk & Difficulty Engine configuration.
 * NEVER exposed to public Mini App endpoints or WebSocket broadcasts.
 */
export type AutoDifficulty = 'ultra_hard' | 'very_hard' | 'hard' | 'smart_low' | 'fair_rng';

export interface AutoRiskSettings {
  enabled: boolean;
  difficulty: AutoDifficulty;
  /** Target winning ticket rate percentage (e.g. 5 = 5%, 10 = 10%) */
  targetWinRatePct: number;
  /** Maximum percentage of current round pool allocated for payouts */
  maxPayoutPoolPct: number;
  /** Server-tracked house reserve pool (INR) checked before allowing wins */
  houseReserveBalance: number;
  /** Auto-update reserve balance by adding (roundPool - roundPayout) each settlement */
  autoTrackReserve: boolean;
  /** Hard cap on how many winning players may win in a single round */
  maxWinnersPerRound: number;
  /** Preferred cap on distinct winning colours across player hits (usually 1) */
  maxWinningColorsPerRound: number;
  /** Bets >= this INR amount receive steep anti-payout avoidance weighting */
  highStakeThreshold: number;
  /** Per-fixed-stake-tier winning chance % (₹10 -> 25%, ₹1000 -> 5%) */
  stakeTierWinChancePct: Record<string, number>;
}

export const DEFAULT_AUTO_RISK_SETTINGS: AutoRiskSettings = {
  enabled: true,
  difficulty: 'hard',
  targetWinRatePct: 15,
  maxPayoutPoolPct: 35,
  houseReserveBalance: 0,
  autoTrackReserve: true,
  maxWinnersPerRound: 2,
  maxWinningColorsPerRound: 1,
  highStakeThreshold: 300,
  stakeTierWinChancePct: { ...DEFAULT_STAKE_WIN_CHANCE_PCT },
};

export interface AdminRiskTelemetry {
  recentTotalTickets: number;
  recentWinningTickets: number;
  actualWinRatePct: number;
  recentVolume: number;
  recentPayout: number;
  telegramOnlyLogin: boolean;
}

export type TransactionType =
  | 'deposit'
  | 'withdrawal_request'
  | 'withdrawal_refund'
  | 'bet_place'
  | 'bet_win'
  | 'referral_bonus'
  | 'admin_credit'
  | 'admin_debit';

export interface TransactionRecord {
  id: string;
  userId: string;
  username: string;
  type: TransactionType;
  amount: number;
  balanceAfter: number;
  referenceId: string;
  description: string;
  createdAt: string;
}

export interface SlotColorExposure {
  slotIndex: number;
  totals: Record<BallColor, { count: number; stake: number }>;
  totalStake: number;
  totalPicks: number;
}

export interface AdminRoundExposure {
  mode: GameMode;
  periodId: string;
  slotCount: number;
  colors: BallColor[];
  totalTickets: number;
  totalStake: number;
  slots: SlotColorExposure[];
  /** Aggregate total stake placed on each colour across all slots */
  byColorTotal: Record<BallColor, { count: number; stake: number }>;
}

export interface AdminOverviewStats {
  totalUsers: number;
  totalUserBalance: number;
  pendingWithdrawalsCount: number;
  pendingWithdrawalsAmount: number;
  pendingCryptoDepositsCount: number;
  pendingCryptoDepositsAmount: number;
  completedWithdrawalsAmount: number;
  paidDepositsToday: number;
  paidDepositsTotal: number;
  pendingDepositsCount: number;
  totalBetVolume: number;
  totalBetPayout: number;
  totalReferralBonusPaid: number;
  housePnL: number;
}

export interface IntegrationStatus {
  telegramBotConfigured: boolean;
  telegramBotUsername?: string;
  telegramMode: 'polling' | 'webhook' | 'inactive';
  telegramAdminLinked: boolean;
  telegramMenuButtonReady: boolean;
  taknaPayConfigured: boolean;
  taknaPayBaseUrl: string;
  taknaPayUpiConfigured: boolean;
  webhookEndpoint: string;
  miniAppUrl: string;
  adminPanelUrl: string;
  healthUrl: string;
  adminAuthSource: 'env' | 'claimed' | 'unclaimed';
  telegramOnlyLogin: boolean;
}

export function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

export const UPI_ID_REGEX = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z]{2,64}$/;
export const USERNAME_REGEX = /^[a-zA-Z0-9_.-]{3,32}$/;
