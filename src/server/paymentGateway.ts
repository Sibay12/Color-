import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { DepositOrder, roundMoney } from '../shared/types.ts';
import { constantTimeEqual } from './auth.ts';
import { store } from './store.ts';

const PRIVATE_HOST_PATTERNS = [
  /^localhost$/i,
  /^127\./,
  /^10\./,
  /^169\.254\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[0-1])\./,
  /^::1$/,
  /^fc00:/i,
  /^fe80:/i,
];

const SAFE_IMAGE_DATA_URL = /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i;
const DEFAULT_QR_COUNTDOWN_MS = 15 * 60 * 1000; // 15-minute live countdown in Mini App
const MAX_QR_IMAGE_BYTES = 512 * 1024;
const MANUAL_CHECK_COOLDOWN_MS = 4000;
const AUTO_CHECK_COOLDOWN_MS = 6000;

function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    return !PRIVATE_HOST_PATTERNS.some((pattern) => pattern.test(host));
  } catch {
    return false;
  }
}

function isSafeHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return !PRIVATE_HOST_PATTERNS.some((pattern) => pattern.test(host));
  } catch {
    return false;
  }
}

function isSafeUpiIntentUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed.toLowerCase().startsWith('upi://pay?')) return false;
  if (trimmed.length > 1024) return false;
  // Block control chars or whitespace injection
  return !/[\s\r\n<>"]/.test(trimmed);
}

function parseFiniteAmount(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const num = Number(val);
    if (Number.isFinite(num)) return num;
  }
  return undefined;
}

/**
 * Safely fetches an external QR image ONLY if it matches the configured TaknaPay origin
 * and returns a validated raster data URI (never SVG) to prevent hotlink/CSP issues in WebView.
 */
async function fetchAllowlistedQrImage(imageUrl: string, gatewayBaseUrl: string): Promise<string> {
  try {
    const target = new URL(imageUrl);
    const allowed = new URL(gatewayBaseUrl);
    if (target.protocol !== 'https:') return '';
    if (target.hostname.toLowerCase() !== allowed.hostname.toLowerCase()) return '';
    if (PRIVATE_HOST_PATTERNS.some((p) => p.test(target.hostname.toLowerCase()))) return '';

    const res = await fetch(target.toString(), {
      method: 'GET',
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return '';
    const ct = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (ct !== 'image/png' && ct !== 'image/jpeg' && ct !== 'image/webp') return '';
    const lenHeader = Number(res.headers.get('content-length') || '0');
    if (lenHeader > MAX_QR_IMAGE_BYTES) return '';

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > MAX_QR_IMAGE_BYTES) return '';
    return `data:${ct};base64,${buf.toString('base64')}`;
  } catch {
    return '';
  }
}

export function getPublicAppUrl(): string {
  return (
    process.env.RENDER_EXTERNAL_URL?.trim() ||
    process.env.APP_URL?.trim() ||
    ''
  ).replace(/\/$/, '');
}

export function getTaknaPayConfig() {
  const baseUrl = (process.env.TAKNAPAY_BASE_URL?.trim() || 'https://taknapay.in').replace(
    /\/$/,
    '',
  );
  const apiKey = process.env.TAKNAPAY_API_KEY?.trim() || '';
  return {
    baseUrl,
    apiKey,
    gatewayConfigured: Boolean(apiKey && isSafeExternalUrl(baseUrl)),
    upiConfigured: Boolean(apiKey),
  };
}

// Per-order throttle map so server never exceeds TaknaPay's 40 req/min/IP limit
const lastCheckTimestampMap = new Map<string, number>();

function pruneCheckMap(): void {
  if (lastCheckTimestampMap.size < 1500) return;
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [k, ts] of lastCheckTimestampMap.entries()) {
    if (ts < cutoff) lastCheckTimestampMap.delete(k);
  }
}

interface TaknaPayCreateResponse {
  success?: boolean;
  orderId?: string;
  order_id?: string;
  amount?: number | string;
  status?: string;
  qrCodeUrl?: string;
  qr_code_url?: string;
  qrCode?: string;
  qrImage?: string;
  qrData?: string;
  qrString?: string;
  upiLink?: string;
  upi_link?: string;
  upiIntent?: string;
  upi_intent?: string;
  upiUri?: string;
  upi_uri?: string;
  intentUrl?: string;
  checkoutUrl?: string;
  checkout_url?: string;
  paymentUrl?: string;
  payment_url?: string;
  expiresAt?: string;
  expires_at?: string;
  message?: string;
}

/**
 * Calls official TaknaPay API server-to-server:
 *   POST https://taknapay.in/api/create-payment
 *   Header: x-api-key: TAKNAPAY_API_KEY
 *   Body: { amount, orderId }
 * Extracts live QR image or raw UPI intent URI so the QR renders directly inside our app
 * with a live countdown, "Check Payment Status" button, and "Open via UPI App" link.
 */
export async function createTaknaPayQrOrder(params: {
  userId: string;
  username: string;
  amount: number;
  source: 'miniapp' | 'telegram';
}): Promise<{ order: DepositOrder; error?: string }> {
  const cfg = getTaknaPayConfig();
  const amount = roundMoney(params.amount);
  const now = new Date();
  let expiresAt = new Date(now.getTime() + DEFAULT_QR_COUNTDOWN_MS);
  // Unique orderId matching TaknaPay regex [a-zA-Z0-9_\-.:], length <= 100
  const orderId = `CT_${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(
    2,
    '0',
  )}${String(now.getUTCDate()).padStart(2, '0')}_${crypto
    .randomBytes(6)
    .toString('hex')
    .toUpperCase()}`;

  const publicUrl = getPublicAppUrl();
  let qrDataUrl = '';
  let upiIntentUrl: string | undefined;
  let paymentUrl: string | undefined;
  let upiUri = '';
  let isLiveQr = false;
  let gatewayProvider = 'TaknaPay.in';
  let errorMsg: string | undefined;

  if (cfg.gatewayConfigured) {
    try {
      const response = await fetch(`${cfg.baseUrl}/api/create-payment`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': cfg.apiKey,
        },
        body: JSON.stringify({ amount, orderId }),
        signal: AbortSignal.timeout(10000),
      });

      const raw = (await response.json().catch(() => ({}))) as TaknaPayCreateResponse;

      if (response.ok && raw.success !== false) {
        // Verify echoed amount matches server-requested amount if provided
        const returnedAmount = parseFiniteAmount(raw.amount);
        if (returnedAmount !== undefined && roundMoney(returnedAmount) !== amount) {
          errorMsg = 'Payment gateway amount mismatch detected. Order aborted for safety.';
          gatewayProvider = 'TaknaPay.in (Mismatch Blocked)';
        } else {
          // 1. Extract optional safe UPI intent URI (upi://pay?...) for direct app launch & QR generation
          const rawIntentCandidates = [
            raw.upiIntent,
            raw.upi_intent,
            raw.upiLink,
            raw.upi_link,
            raw.upiUri,
            raw.upi_uri,
            raw.intentUrl,
            raw.qrData,
            raw.qrString,
          ];
          for (const candidate of rawIntentCandidates) {
            if (typeof candidate === 'string' && isSafeUpiIntentUrl(candidate)) {
              upiIntentUrl = candidate.trim();
              break;
            }
          }

          // 2. Extract safe hosted checkout URL (https:// only)
          const rawCheckoutCandidates = [
            raw.checkoutUrl,
            raw.checkout_url,
            raw.paymentUrl,
            raw.payment_url,
          ];
          for (const candidate of rawCheckoutCandidates) {
            if (typeof candidate === 'string' && isSafeHttpsUrl(candidate)) {
              const cleanCheckout = candidate.trim();
              const separator = cleanCheckout.includes('?') ? '&' : '?';
              paymentUrl = publicUrl
                ? `${cleanCheckout}${separator}redirectUrl=${encodeURIComponent(publicUrl)}`
                : cleanCheckout;
              break;
            }
          }

          // 3. Extract safe raster QR code image (or generate directly from verified UPI intent)
          const rawQrCandidates = [raw.qrCodeUrl, raw.qr_code_url, raw.qrCode, raw.qrImage];
          for (const candidate of rawQrCandidates) {
            if (typeof candidate !== 'string') continue;
            const trimmed = candidate.trim();
            if (SAFE_IMAGE_DATA_URL.test(trimmed)) {
              qrDataUrl = trimmed;
              isLiveQr = true;
              break;
            }
            if (isSafeUpiIntentUrl(trimmed)) {
              upiIntentUrl = upiIntentUrl || trimmed;
              break;
            }
            if (isSafeHttpsUrl(trimmed)) {
              const fetched = await fetchAllowlistedQrImage(trimmed, cfg.baseUrl);
              if (fetched) {
                qrDataUrl = fetched;
                isLiveQr = true;
                break;
              }
            }
          }

          // 4. Respect gateway expiration if it's a valid short window (1 min .. 30 min)
          const rawExpiry = raw.expiresAt || raw.expires_at;
          if (typeof rawExpiry === 'string') {
            const parsedExp = new Date(rawExpiry).getTime();
            const delta = parsedExp - now.getTime();
            if (Number.isFinite(parsedExp) && delta >= 60_000 && delta <= 30 * 60_000) {
              expiresAt = new Date(parsedExp);
            }
          }

          // 5. Generate crisp PNG QR from verified UPI intent URI if no image was provided
          if (!qrDataUrl && upiIntentUrl) {
            qrDataUrl = await QRCode.toDataURL(upiIntentUrl, {
              width: 340,
              margin: 2,
              color: { dark: '#0B0F17', light: '#FFFFFF' },
              errorCorrectionLevel: 'M',
            });
            isLiveQr = true;
          }

          upiUri = upiIntentUrl || paymentUrl || '';
          gatewayProvider = isLiveQr ? 'TaknaPay.in (Live QR)' : 'TaknaPay.in';
        }
      } else {
        errorMsg =
          typeof raw.message === 'string' && raw.message.length < 160
            ? raw.message
            : `TaknaPay rejected order (${response.status})`;
        gatewayProvider = 'TaknaPay.in (Error)';
      }
    } catch {
      errorMsg = 'Could not reach TaknaPay.in right now. Please try again.';
      gatewayProvider = 'TaknaPay.in (Offline)';
    }
  } else {
    gatewayProvider = 'TaknaPay.in (Preview — Set TAKNAPAY_API_KEY)';
  }

  // Fallback QR image only when awaiting live API key in preview or when gateway returned checkoutUrl only
  if (!qrDataUrl) {
    const fallbackTarget =
      paymentUrl || `${cfg.baseUrl}/?orderId=${encodeURIComponent(orderId)}&amount=${amount}`;
    upiUri = fallbackTarget;
    qrDataUrl = await QRCode.toDataURL(fallbackTarget, {
      width: 340,
      margin: 2,
      color: { dark: '#0B0F17', light: '#FFFFFF' },
      errorCorrectionLevel: 'M',
    });
    if (paymentUrl) isLiveQr = true;
  }

  const order: DepositOrder = {
    id: crypto.randomUUID(),
    orderId,
    userId: params.userId,
    username: params.username,
    method: 'upi',
    amount,
    status: 'pending',
    upiUri,
    upiIntentUrl,
    paymentUrl,
    qrDataUrl,
    isLiveQr,
    gatewayProvider,
    gatewayRef: orderId,
    source: params.source,
    createdAt: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };

  if (!errorMsg) {
    await store.transact((db) => {
      db.deposits.push(order);
    });
  }

  return { order, error: errorMsg };
}

/**
 * Creates a Binance USDT Crypto deposit order using admin-configured rate & wallet.
 * Player sends exact calculated USDT and submits their TxID / Binance Order ID for manual admin approval.
 */
export async function createBinanceCryptoOrder(params: {
  userId: string;
  username: string;
  amountInr: number;
  source: 'miniapp' | 'telegram';
}): Promise<{ order?: DepositOrder; error?: string }> {
  const settings = store.read((db) => db.settings);
  if (!settings.cryptoDepositsEnabled) {
    return { error: 'Crypto deposits are currently disabled by admin.' };
  }
  const target =
    settings.binanceNetwork === 'Binance Pay'
      ? settings.binancePayId || settings.binanceWalletAddress
      : settings.binanceWalletAddress || settings.binancePayId;

  if (!target.trim()) {
    return { error: 'Admin has not configured the Binance wallet address / Pay ID yet.' };
  }

  const rate = Math.max(1, Number(settings.usdtInrRate) || 88);
  const amountInr = roundMoney(params.amountInr);
  const usdtAmount = roundMoney(amountInr / rate);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 6 * 60 * 60 * 1000);
  const orderId = `USDT_${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(
    2,
    '0',
  )}${String(now.getUTCDate()).padStart(2, '0')}_${crypto
    .randomBytes(5)
    .toString('hex')
    .toUpperCase()}`;

  const qrDataUrl = await QRCode.toDataURL(target.trim(), {
    width: 300,
    margin: 2,
    color: { dark: '#0B0F17', light: '#FFFFFF' },
    errorCorrectionLevel: 'M',
  });

  const order: DepositOrder = {
    id: crypto.randomUUID(),
    orderId,
    userId: params.userId,
    username: params.username,
    method: 'crypto',
    amount: amountInr,
    usdtAmount,
    usdtRateUsed: rate,
    cryptoNetwork: settings.binanceNetwork,
    cryptoWalletShown: target.trim(),
    status: 'pending',
    upiUri: target.trim(),
    qrDataUrl,
    isLiveQr: true,
    gatewayProvider: `Binance (${settings.binanceNetwork})`,
    source: params.source,
    createdAt: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };

  await store.transact((db) => {
    db.deposits.push(order);
  });

  return { order };
}

/**
 * Checks live payment status on TaknaPay server-to-server:
 *   GET https://taknapay.in/api/check-status/:orderId
 * Triggers a fresh verification scan on TaknaPay while PENDING.
 * Strictly validates returned orderId and parses amount safely.
 */
export async function checkTaknaPayOrderStatus(
  orderId: string,
  manual = false,
): Promise<{
  checked: boolean;
  gatewayConfigured: boolean;
  cooldownSec?: number;
  status?: 'PENDING' | 'SUCCESS' | 'FAILED';
  amount?: number;
  utr?: string;
}> {
  const cfg = getTaknaPayConfig();
  if (!cfg.gatewayConfigured) {
    return { checked: false, gatewayConfigured: false };
  }

  pruneCheckMap();
  const minWait = manual ? MANUAL_CHECK_COOLDOWN_MS : AUTO_CHECK_COOLDOWN_MS;
  const last = lastCheckTimestampMap.get(orderId) || 0;
  const now = Date.now();
  const elapsed = now - last;
  if (elapsed < minWait) {
    return {
      checked: false,
      gatewayConfigured: true,
      cooldownSec: Math.max(1, Math.ceil((minWait - elapsed) / 1000)),
    };
  }
  lastCheckTimestampMap.set(orderId, now);

  try {
    const res = await fetch(`${cfg.baseUrl}/api/check-status/${encodeURIComponent(orderId)}`, {
      method: 'GET',
      headers: {
        'x-api-key': cfg.apiKey,
      },
      signal: AbortSignal.timeout(8000),
    });

    if (!res.ok) return { checked: false, gatewayConfigured: true };
    const data = (await res.json()) as {
      success?: boolean;
      status?: string;
      amount?: number | string;
      orderId?: string;
      order_id?: string;
      utr?: string;
    };

    // Guard against mismatched orderId in response
    const echoedId = String(data.orderId || data.order_id || '').trim();
    if (echoedId && echoedId !== orderId) {
      return { checked: false, gatewayConfigured: true };
    }

    const st = String(data.status || '').toUpperCase();
    if (st === 'SUCCESS' || st === 'PENDING' || st === 'FAILED') {
      return {
        checked: true,
        gatewayConfigured: true,
        status: st,
        amount: parseFiniteAmount(data.amount),
        utr: typeof data.utr === 'string' && data.utr.trim() ? data.utr.trim().slice(0, 64) : undefined,
      };
    }
    return { checked: false, gatewayConfigured: true };
  } catch {
    return { checked: false, gatewayConfigured: true };
  }
}

/**
 * Exact webhook verification from TaknaPay.in developer docs:
 *   x-timestamp: ms unix timestamp
 *   x-signature: hex HMAC-SHA256 of `${timestamp}.${rawBody}` using TAKNAPAY_API_KEY
 *   Rejects timestamps older than 5 minutes to block replay attacks.
 */
export function verifyTaknaPayWebhook(params: {
  rawBody: string;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  apiKeyHeader?: string | undefined;
}): boolean {
  const cfg = getTaknaPayConfig();
  if (!cfg.apiKey) return false;

  if (params.timestampHeader && params.signatureHeader) {
    const tsNum = Number(params.timestampHeader);
    if (!Number.isFinite(tsNum) || Math.abs(Date.now() - tsNum) > 5 * 60 * 1000) {
      return false;
    }
    const expected = crypto
      .createHmac('sha256', cfg.apiKey)
      .update(`${params.timestampHeader}.${params.rawBody}`, 'utf8')
      .digest('hex');

    const sig = params.signatureHeader.trim().toLowerCase();
    if (sig.length !== expected.length) return false;
    return crypto.timingSafeEqual(Buffer.from(sig, 'utf8'), Buffer.from(expected, 'utf8'));
  }

  // Legacy fallback for self-hosted TaknaPay header: x-api-key
  if (params.apiKeyHeader) {
    return constantTimeEqual(params.apiKeyHeader.trim(), cfg.apiKey);
  }

  return false;
}

export interface CreditResult {
  alreadyProcessed: boolean;
  amountMismatch?: boolean;
  duplicateUtr?: boolean;
  rejectedOrder?: boolean;
  order?: DepositOrder;
  newBalance?: number;
  telegramId?: string;
}

/**
 * Atomically marks a deposit order as paid and credits the user's wallet.
 * Enforces:
 *  - Exact amount match against server-stored order amount
 *  - UTR / TxID replay protection across orders
 *  - Idempotency via webhookEvents and order status guard
 *  - Refuses to credit manually rejected orders
 */
export async function settleDepositOrderPaid(params: {
  orderId: string;
  verifiedAmount?: number;
  payerUtr?: string;
  gatewayRef?: string;
  eventId?: string;
  actor: string;
}): Promise<CreditResult> {
  return store.transact((db) => {
    if (params.eventId && db.webhookEvents.includes(params.eventId)) {
      return { alreadyProcessed: true };
    }

    const order = db.deposits.find(
      (d) => d.orderId === params.orderId || d.gatewayRef === params.orderId,
    );
    if (!order) {
      return { alreadyProcessed: false };
    }

    if (order.status === 'paid') {
      return { alreadyProcessed: true, order: { ...order } };
    }

    if (order.status === 'rejected') {
      db.auditLogs.push({
        id: crypto.randomUUID(),
        actor: params.actor,
        action: 'deposit_credit_blocked_rejected',
        target: order.orderId,
        detail: 'Refused to credit an already rejected order.',
        createdAt: new Date().toISOString(),
      });
      return { alreadyProcessed: false, rejectedOrder: true, order: { ...order } };
    }

    // Exact amount match enforcement
    if (
      typeof params.verifiedAmount === 'number' &&
      roundMoney(params.verifiedAmount) !== roundMoney(order.amount)
    ) {
      db.auditLogs.push({
        id: crypto.randomUUID(),
        actor: params.actor,
        action: 'deposit_amount_mismatch',
        target: order.orderId,
        detail: `Rejected mismatch: expected ₹${order.amount.toFixed(2)}, got ₹${params.verifiedAmount.toFixed(2)}`,
        createdAt: new Date().toISOString(),
      });
      return { alreadyProcessed: false, amountMismatch: true, order: { ...order } };
    }

    // Block UTR / reference replay across different orders
    const cleanUtr = params.payerUtr?.trim().slice(0, 64);
    if (cleanUtr) {
      const dupUtr = db.deposits.some(
        (d) =>
          d.orderId !== order.orderId &&
          d.status === 'paid' &&
          d.payerUtr &&
          d.payerUtr.toLowerCase() === cleanUtr.toLowerCase(),
      );
      if (dupUtr) {
        db.auditLogs.push({
          id: crypto.randomUUID(),
          actor: params.actor,
          action: 'deposit_utr_replay_blocked',
          target: order.orderId,
          detail: `Blocked duplicate UTR ${cleanUtr}`,
          createdAt: new Date().toISOString(),
        });
        return { alreadyProcessed: false, duplicateUtr: true, order: { ...order } };
      }
    }

    const user = db.users.find((u) => u.id === order.userId);
    if (!user) {
      return { alreadyProcessed: false };
    }

    const nowIso = new Date().toISOString();
    order.status = 'paid';
    order.paidAt = nowIso;
    order.processedAt = nowIso;
    if (cleanUtr) order.payerUtr = cleanUtr;
    if (params.gatewayRef) order.gatewayRef = params.gatewayRef.slice(0, 80);

    user.balance = roundMoney(user.balance + order.amount);
    user.totalDeposited = roundMoney(user.totalDeposited + order.amount);
    user.lastActiveAt = nowIso;

    const description =
      order.method === 'crypto'
        ? `Binance USDT Deposit (${order.usdtAmount?.toFixed(2) ?? '—'} USDT · ${order.cryptoNetwork || 'TRC20'})${
            order.txHash ? ` · Tx ${order.txHash.slice(0, 18)}` : ''
          }`
        : `TaknaPay.in Auto Deposit${order.payerUtr ? ` · UTR ${order.payerUtr}` : ''}`;

    db.transactions.push({
      id: crypto.randomUUID(),
      userId: user.id,
      username: user.username,
      type: 'deposit',
      amount: order.amount,
      balanceAfter: user.balance,
      referenceId: order.orderId,
      description,
      createdAt: nowIso,
    });

    db.auditLogs.push({
      id: crypto.randomUUID(),
      actor: params.actor,
      action: order.method === 'crypto' ? 'crypto_deposit_approved' : 'deposit_credited',
      target: order.orderId,
      detail: `Credited ₹${order.amount.toFixed(2)} to ${user.username}${
        order.method === 'crypto' && order.usdtAmount ? ` (${order.usdtAmount.toFixed(2)} USDT)` : ''
      }`,
      createdAt: nowIso,
    });

    if (params.eventId) {
      db.webhookEvents.push(params.eventId);
    }

    return {
      alreadyProcessed: false,
      order: { ...order },
      newBalance: user.balance,
      telegramId: user.telegramId,
    };
  });
}

export async function markDepositOrderFailed(orderId: string): Promise<void> {
  await store.transact((db) => {
    const order = db.deposits.find((d) => d.orderId === orderId);
    if (order && order.status === 'pending') {
      order.status = 'failed';
    }
  });
}

export function expireOldDeposits(): number {
  const nowMs = Date.now();
  const expiredIds = store.read((db) =>
    db.deposits
      .filter((d) => d.status === 'pending' && new Date(d.expiresAt).getTime() <= nowMs)
      .map((d) => d.orderId),
  );
  if (expiredIds.length === 0) return 0;
  void store.transact((db) => {
    for (const d of db.deposits) {
      if (expiredIds.includes(d.orderId) && d.status === 'pending') {
        d.status = 'expired';
      }
    }
  });
  return expiredIds.length;
}
