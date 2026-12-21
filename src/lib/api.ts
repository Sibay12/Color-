import type {
  ActiveRoundState,
  AdminOverviewStats,
  AdminRiskTelemetry,
  AdminRoundExposure,
  AppSettings,
  AutoRiskSettings,
  BallColor,
  BetRecord,
  BlockedIpEntry,
  CryptoNetwork,
  DepositOrder,
  GameMode,
  IntegrationStatus,
  ReferralEarningRecord,
  ReferralFriendSummary,
  RoundRecord,
  TransactionRecord,
  UserPublic,
  WithdrawalRequest,
} from '../shared/types.ts';

// Keep auth tokens strictly in JS memory (never written to localStorage/sessionStorage)
let userToken: string | null = null;
let adminToken: string | null = null;

export function setUserToken(token: string | null): void {
  userToken = token;
}

export function getUserToken(): string | null {
  return userToken;
}

export function setAdminToken(token: string | null): void {
  adminToken = token;
}

export function getAdminToken(): string | null {
  return adminToken;
}

async function request<T>(
  url: string,
  options: RequestInit = {},
  token?: string | null,
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((options.headers as Record<string, string>) || {}),
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(url, { ...options, headers });
  const data = (await res.json().catch(() => ({}))) as { error?: string } & T;
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

export type PublicRoundMap = Record<
  GameMode,
  Omit<ActiveRoundState, 'overrideBalls' | 'overrideMode'>
>;

export interface StateResponse {
  rounds: PublicRoundMap;
  allRecentRounds: Record<GameMode, RoundRecord[]>;
}

export interface MeResponse {
  user: UserPublic;
  bets: BetRecord[];
  deposits: DepositOrder[];
  withdrawals: WithdrawalRequest[];
  transactions: TransactionRecord[];
  referralFriends: ReferralFriendSummary[];
  referralEarnings: ReferralEarningRecord[];
}

export interface PublicIntegrations {
  telegramBotConfigured: boolean;
  telegramBotUsername?: string;
  taknaPayConfigured: boolean;
  taknaPayUpiConfigured: boolean;
  adminAuthSource: 'env' | 'claimed' | 'unclaimed';
  settings: AppSettings;
}

export interface AdminDashboardResponse {
  stats: AdminOverviewStats;
  settings: AppSettings;
  autoRisk: AutoRiskSettings;
  riskTelemetry: AdminRiskTelemetry;
  integrations: IntegrationStatus;
  rounds: Record<GameMode, ActiveRoundState>;
  exposures: Record<GameMode, AdminRoundExposure>;
  smartPreview: Record<GameMode, BallColor[]>;
  withdrawals: WithdrawalRequest[];
  deposits: DepositOrder[];
  users: UserPublic[];
  referralEarnings: ReferralEarningRecord[];
  blockedIps: BlockedIpEntry[];
  recentRounds: Record<GameMode, RoundRecord[]>;
  auditLogs: Array<{
    id: string;
    actor: string;
    action: string;
    target: string;
    detail: string;
    createdAt: string;
  }>;
}

export type CreateWithdrawalPayload =
  | { method: 'upi'; amount: number; upiId: string; accountHolder: string }
  | {
      method: 'crypto';
      amount: number;
      cryptoNetwork: CryptoNetwork;
      cryptoAddress: string;
      accountHolder: string;
    };

export const api = {
  getState: () => request<StateResponse>('/api/state'),
  getPublicIntegrations: () => request<PublicIntegrations>('/api/integrations/public'),

  loginTelegram: (initData: string, referralCode?: string) =>
    request<{ token: string; user: UserPublic }>('/api/auth/telegram', {
      method: 'POST',
      body: JSON.stringify({ initData, ...(referralCode ? { referralCode } : {}) }),
    }),
  register: (payload: {
    username: string;
    displayName: string;
    password: string;
    referralCode?: string;
  }) =>
    request<{ token: string; user: UserPublic }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  login: (payload: { username: string; password: string; referralCode?: string }) =>
    request<{ token: string; user: UserPublic }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  applyReferralCode: (referralCode: string) =>
    request<{ user: UserPublic; message: string }>(
      '/api/referrals/apply',
      {
        method: 'POST',
        body: JSON.stringify({ referralCode }),
      },
      userToken,
    ),
  getMe: () => request<MeResponse>('/api/me', {}, userToken),

  placeBet: (payload: { mode: GameMode; picks: Array<BallColor | null>; stakePerSlot: number }) =>
    request<{ bet: BetRecord; balance: number; totalWagered: number }>(
      '/api/bets',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      userToken,
    ),

  createDeposit: (amount: number) =>
    request<{ order: DepositOrder }>(
      '/api/deposits/create',
      {
        method: 'POST',
        body: JSON.stringify({ amount }),
      },
      userToken,
    ),
  createCryptoDeposit: (amount: number) =>
    request<{ order: DepositOrder }>(
      '/api/deposits/crypto/create',
      {
        method: 'POST',
        body: JSON.stringify({ amount }),
      },
      userToken,
    ),
  submitCryptoTx: (orderId: string, txHash: string) =>
    request<{ order: DepositOrder }>(
      `/api/deposits/crypto/${encodeURIComponent(orderId)}/submit-tx`,
      {
        method: 'POST',
        body: JSON.stringify({ txHash }),
      },
      userToken,
    ),
  getDepositStatus: (orderId: string, force = false) =>
    request<{
      order: DepositOrder;
      checked?: boolean;
      gatewayConfigured?: boolean;
      cooldownSec?: number;
      message?: string;
    }>(
      `/api/deposits/${encodeURIComponent(orderId)}/status${force ? '?force=1' : ''}`,
      {},
      userToken,
    ),
  checkDepositStatus: (orderId: string) =>
    request<{
      order: DepositOrder;
      checked?: boolean;
      gatewayConfigured?: boolean;
      cooldownSec?: number;
      message?: string;
    }>(
      `/api/deposits/${encodeURIComponent(orderId)}/check`,
      { method: 'POST' },
      userToken,
    ),

  createWithdrawal: (payload: CreateWithdrawalPayload) =>
    request<{ withdrawal: WithdrawalRequest; balance: number }>(
      '/api/withdrawals',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      userToken,
    ),

  getAdminAuthStatus: () => request<{ source: 'env' | 'claimed' | 'unclaimed' }>('/api/admin/auth-status'),
  setupAdmin: (passcode: string) =>
    request<{ token: string; source: 'claimed' }>('/api/admin/setup', {
      method: 'POST',
      body: JSON.stringify({ passcode }),
    }),
  loginAdmin: (passcode: string) =>
    request<{ token: string; source: 'env' | 'claimed' }>('/api/admin/login', {
      method: 'POST',
      body: JSON.stringify({ passcode }),
    }),
  getAdminDashboard: () => request<AdminDashboardResponse>('/api/admin/dashboard', {}, adminToken),
  updateAdminSettings: (settings: AppSettings) =>
    request<{ settings: AppSettings }>(
      '/api/admin/settings',
      {
        method: 'PUT',
        body: JSON.stringify(settings),
      },
      adminToken,
    ),
  updateAutoRisk: (autoRisk: AutoRiskSettings) =>
    request<{ autoRisk: AutoRiskSettings }>(
      '/api/admin/auto-risk',
      {
        method: 'PUT',
        body: JSON.stringify(autoRisk),
      },
      adminToken,
    ),
  estimatePayout: (mode: GameMode, balls: BallColor[]) =>
    request<{ totalStake: number; estimatedPayout: number; projectedProfit: number }>(
      '/api/admin/rounds/estimate',
      {
        method: 'POST',
        body: JSON.stringify({ mode, balls }),
      },
      adminToken,
    ),
  setRoundOverride: (mode: GameMode, overrideMode: 'rng' | 'admin' | 'smart', balls?: BallColor[] | null) =>
    request<{ ok: boolean; mode: GameMode; overrideMode: string; overrideBalls: BallColor[] | null }>(
      '/api/admin/rounds/override',
      {
        method: 'POST',
        body: JSON.stringify({ mode, overrideMode, balls: balls ?? null }),
      },
      adminToken,
    ),
  approveWithdrawal: (id: string, utrNumber: string, adminNote?: string) =>
    request<{ withdrawal: WithdrawalRequest }>(
      `/api/admin/withdrawals/${encodeURIComponent(id)}/approve`,
      {
        method: 'POST',
        body: JSON.stringify({ utrNumber, adminNote }),
      },
      adminToken,
    ),
  rejectWithdrawal: (id: string, reason?: string) =>
    request<{ withdrawal: WithdrawalRequest; newBalance: number }>(
      `/api/admin/withdrawals/${encodeURIComponent(id)}/reject`,
      {
        method: 'POST',
        body: JSON.stringify({ reason }),
      },
      adminToken,
    ),
  markDepositPaid: (orderId: string, payerUtr?: string) =>
    request<{ order: DepositOrder; newBalance: number }>(
      `/api/admin/deposits/${encodeURIComponent(orderId)}/mark-paid`,
      {
        method: 'POST',
        body: JSON.stringify({ payerUtr }),
      },
      adminToken,
    ),
  rejectDeposit: (orderId: string, reason?: string) =>
    request<{ order: DepositOrder }>(
      `/api/admin/deposits/${encodeURIComponent(orderId)}/reject`,
      {
        method: 'POST',
        body: JSON.stringify({ reason }),
      },
      adminToken,
    ),
  setUserBlocked: (userId: string, blocked: boolean, reason?: string) =>
    request<{ user: UserPublic }>(
      `/api/admin/users/${encodeURIComponent(userId)}/block`,
      {
        method: 'POST',
        body: JSON.stringify({ blocked, reason }),
      },
      adminToken,
    ),
  blockIp: (ip: string, reason?: string) =>
    request<{ entry: BlockedIpEntry }>(
      '/api/admin/ips/block',
      {
        method: 'POST',
        body: JSON.stringify({ ip, reason }),
      },
      adminToken,
    ),
  unblockIp: (ip: string) =>
    request<{ ok: boolean; ip: string }>(
      '/api/admin/ips/unblock',
      {
        method: 'POST',
        body: JSON.stringify({ ip }),
      },
      adminToken,
    ),
  adjustUserBalance: (userId: string, payload: { action: 'credit' | 'debit'; amount: number; note: string }) =>
    request<{ user: UserPublic }>(
      `/api/admin/users/${encodeURIComponent(userId)}/balance`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      adminToken,
    ),
};
