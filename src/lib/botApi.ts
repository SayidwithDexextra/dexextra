/**
 * Shared helpers for the Bot Trading API (/api/bot/v1/*).
 *
 * - Auth: every request needs `Authorization: Bearer <key>`. Keys are stored
 *   only as SHA-256 hashes in public.bot_api_keys (enabled = true).
 * - Allowlist: only wallets listed in public.bot_accounts (enabled = true) can
 *   be traded. Each wallet signs one session permit; the platform relayers then
 *   place trades for it through the existing gasless session path.
 * - Not geo-blocked (path is outside GEO_RESTRICTED_API_ROUTES in middleware).
 */
import { computeMarginHealthy } from '@/lib/marginHealth';
import { NextResponse } from 'next/server';
import { ethers } from 'ethers';
import crypto from 'crypto';
import { supabaseAdmin } from '@/lib/supabase-admin';

export const BOT_CHAIN_ID = 999;
export const BOT_PRICE_DECIMALS = 6; // USDC price units
export const BOT_SIZE_DECIMALS = 18; // contract size units
export const BOT_METHODS_BITMAP = '0x' + (0x7fn).toString(16).padStart(64, '0'); // limit/market/modify/cancel/top-up
export const BOT_DEFAULT_SESSION_DAYS = 180;

export const SESSION_PERMIT_TYPES = {
  SessionPermit: [
    { name: 'trader', type: 'address' },
    { name: 'relayerSetRoot', type: 'bytes32' },
    { name: 'expiry', type: 'uint256' },
    { name: 'maxNotionalPerTrade', type: 'uint256' },
    { name: 'maxNotionalPerSession', type: 'uint256' },
    { name: 'methodsBitmap', type: 'bytes32' },
    { name: 'sessionSalt', type: 'bytes32' },
    { name: 'allowedMarkets', type: 'bytes32[]' },
    { name: 'nonce', type: 'uint256' },
  ],
};


const CORE_VAULT_FALLBACK = '0x13C0EE284eF74E10A6442077718D57e2C50Ee88F';
const REGISTRY_FALLBACK = '0xFad7D190180fd4c7910602D2A7bCCC715bf8454D';

export function coreVaultAddress(): string {
  const v = process.env.CORE_VAULT_ADDRESS || process.env.NEXT_PUBLIC_CORE_VAULT_ADDRESS || '';
  return ethers.isAddress(v) ? v : CORE_VAULT_FALLBACK;
}

export function registryAddress(): string {
  const v = process.env.SESSION_REGISTRY_ADDRESS || process.env.GLOBAL_SESSION_REGISTRY_ADDRESS || '';
  return ethers.isAddress(v) ? v : REGISTRY_FALLBACK;
}

let _provider: ethers.JsonRpcProvider | null = null;
export function botProvider(): ethers.JsonRpcProvider {
  if (_provider) return _provider;
  const url = process.env.RPC_URL || process.env.RPC_URL_HYPEREVM || 'https://rpc.hyperliquid.xyz/evm';
  _provider = new ethers.JsonRpcProvider(url, BOT_CHAIN_ID, { staticNetwork: true });
  return _provider;
}

export function jsonError(status: number, error: string, extra?: Record<string, any>) {
  return NextResponse.json({ ok: false, error, ...(extra || {}) }, { status });
}

export function sha256Hex(s: string): string {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

/** Returns null when authorized, otherwise an error response. */
export async function requireBotKey(req: Request): Promise<NextResponse | null> {
  const auth = req.headers.get('authorization') || '';
  const headerKey = req.headers.get('x-api-key') || '';
  const key = (auth.toLowerCase().startsWith('bearer ') ? auth.slice(7) : headerKey).trim();
  if (!key || key.length < 24) return jsonError(401, 'unauthorized', { message: 'Missing or invalid API key' });
  const hash = sha256Hex(key);
  const { data, error } = await supabaseAdmin
    .from('bot_api_keys')
    .select('id, key_hash, enabled')
    .eq('key_hash', hash)
    .eq('enabled', true)
    .limit(1);
  if (error) return jsonError(500, 'auth_lookup_failed');
  const row = data?.[0];
  if (!row) return jsonError(401, 'unauthorized', { message: 'Missing or invalid API key' });
  // constant-time confirm (defensive; lookup was already by exact hash)
  const a = Buffer.from(String(row.key_hash), 'utf8');
  const b = Buffer.from(hash, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return jsonError(401, 'unauthorized', { message: 'Missing or invalid API key' });
  }
  supabaseAdmin.from('bot_api_keys').update({ last_used_at: new Date().toISOString() }).eq('id', row.id).then(() => {}, () => {});
  return null;
}

export type BotAccount = {
  address: string;
  label: string | null;
  enabled: boolean;
  session_id: string | null;
  session_expiry: string | null;
  session_tx: string | null;
};

export async function getBotAccount(address: string): Promise<BotAccount | null> {
  if (!ethers.isAddress(address)) return null;
  const { data } = await supabaseAdmin
    .from('bot_accounts')
    .select('address, label, enabled, session_id, session_expiry, session_tx')
    .eq('address', address.toLowerCase())
    .limit(1);
  return (data?.[0] as BotAccount) || null;
}

/** Resolves an allowlisted wallet with a live session, or an error response. */
export async function requireTradableAccount(address: any): Promise<{ account: BotAccount } | { error: NextResponse }> {
  if (typeof address !== 'string' || !ethers.isAddress(address)) {
    return { error: jsonError(400, 'invalid_address') };
  }
  const account = await getBotAccount(address);
  if (!account || !account.enabled) {
    return { error: jsonError(403, 'account_not_allowed', { message: 'This wallet is not on the bot allowlist' }) };
  }
  if (!account.session_id) {
    return { error: jsonError(409, 'session_missing', { message: 'Register a trading session for this wallet first (POST /api/bot/v1/accounts/register)' }) };
  }
  if (account.session_expiry && new Date(account.session_expiry).getTime() < Date.now()) {
    return { error: jsonError(409, 'session_expired', { message: 'Session expired. Register a new one.' }) };
  }
  return { account };
}

export type BotMarket = {
  id: string;
  symbol: string;
  market_identifier: string;
  name: string | null;
  market_address: string;
  market_id_bytes32: string | null;
  market_status: string | null;
  is_active: boolean | null;
  tick_size: string | null;
  minimum_order_size: string | null;
  settlement_date: string | null;
};

const MARKET_COLS =
  'id, symbol, market_identifier, name, market_address, market_id_bytes32, market_status, is_active, tick_size, minimum_order_size, settlement_date';

export async function listBotMarkets(): Promise<BotMarket[]> {
  const { data } = await supabaseAdmin
    .from('markets')
    .select(MARKET_COLS)
    .eq('deployment_status', 'DEPLOYED')
    .not('market_address', 'is', null)
    .order('created_at', { ascending: true });
  return (data as BotMarket[]) || [];
}

/** Accepts a symbol (e.g. GOLD), market identifier, market UUID, or order book address. */
export async function resolveMarket(ref: any): Promise<BotMarket | null> {
  if (typeof ref !== 'string' || !ref.trim()) return null;
  const r = ref.trim();
  const markets = await listBotMarkets();
  const lower = r.toLowerCase();
  return (
    markets.find((m) => String(m.market_address).toLowerCase() === lower) ||
    markets.find((m) => String(m.id) === r) ||
    markets.find((m) => String(m.symbol).toLowerCase() === lower) ||
    markets.find((m) => String(m.market_identifier).toLowerCase() === lower) ||
    null
  );
}

export function parseHumanUnits(v: any, decimals: number, label: string): bigint {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : '';
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`${label} must be a positive decimal number`);
  const n = ethers.parseUnits(s, decimals);
  if (n <= 0n) throw new Error(`${label} must be greater than zero`);
  return n;
}

export const OB_READ_ABI = [
  'function bestBid() view returns (uint256)',
  'function bestAsk() view returns (uint256)',
  'function getUserOrders(address user) view returns (uint256[])',
  'function getOrder(uint256 orderId) view returns (tuple(uint256 orderId, address trader, uint256 price, uint256 amount, bool isBuy, uint256 timestamp, uint256 nextOrderId, uint256 marginRequired, bool isMarginOrder, uint256 prevOrderId) order)',
  'function getOrderBookDepth(uint256 levels) view returns (uint256[] bidPrices, uint256[] bidAmounts, uint256[] askPrices, uint256[] askAmounts)',
  'function calculateMarkPrice() view returns (uint256)',
  'event OrderPlaced(uint256 indexed orderId, address indexed trader, uint256 price, uint256 amount, bool isBuy, bool isMarginOrder)',
  'event OrderRested(uint256 indexed orderId, address indexed trader, uint256 price, uint256 amount, bool isBuy, bool isMarginOrder)',
  'event OrderCancelled(uint256 indexed orderId, address indexed trader, uint256 price, uint256 amount, bool isBuy)',
  'event TradeExecutionCompleted(address indexed buyer, address indexed seller, uint256 price, uint256 amount)',
];

export const VAULT_READ_ABI = [
  'function getUnifiedMarginSummary(address user) view returns (uint256 totalCollateral, uint256 marginUsedInPositions, uint256 marginReservedForOrders, uint256 availableMargin, int256 realizedPnL, int256 unrealizedPnL, uint256 totalMarginCommitted, bool isMarginHealthy)',
  'function getUserPositions(address user) view returns (tuple(bytes32 marketId, int256 size, uint256 entryPrice, uint256 marginLocked, uint256 socializedLossAccrued6, uint256 haircutUnits18, uint256 liquidationPrice)[])',
  'function getMarkPrice(bytes32 marketId) view returns (uint256)',
];

export const fmtPrice = (v: bigint) => ethers.formatUnits(v, BOT_PRICE_DECIMALS);
export const fmtSize = (v: bigint) => ethers.formatUnits(v, BOT_SIZE_DECIMALS);
export const fmtUsdc = (v: bigint) => ethers.formatUnits(v, 6);

/** CoreVault realized/unrealized PnL are 18-decimal values (verified on-chain 2026-12-11). */
export function fmtPnl(v: bigint): string {
  return ethers.formatUnits(v, 18);
}

export async function readAccountState(address: string) {
  const provider = botProvider();
  const vault = new ethers.Contract(coreVaultAddress(), VAULT_READ_ABI, provider);
  const [summary, positions, markets] = await Promise.all([
    vault.getUnifiedMarginSummary(address),
    vault.getUserPositions(address).catch(() => []),
    listBotMarkets(),
  ]);
  const byId = new Map(markets.filter((m) => m.market_id_bytes32).map((m) => [String(m.market_id_bytes32).toLowerCase(), m]));
  return {
    address: ethers.getAddress(address),
    balances: {
      totalCollateral: fmtUsdc(summary.totalCollateral),
      availableMargin: fmtUsdc(summary.availableMargin),
      marginUsedInPositions: fmtUsdc(summary.marginUsedInPositions),
      marginReservedForOrders: fmtUsdc(summary.marginReservedForOrders),
      realizedPnL: fmtPnl(summary.realizedPnL),
      unrealizedPnL: fmtPnl(summary.unrealizedPnL),
      isMarginHealthy: computeMarginHealthy({
        totalCollateral6: summary.totalCollateral,
        realizedPnL18: summary.realizedPnL,
        unrealizedPnL18: summary.unrealizedPnL,
        totalCommitted6: summary.totalMarginCommitted,
      }),
    },
    positions: (positions as any[])
      .filter((p) => BigInt(p.size) !== 0n)
      .map((p) => {
        const m = byId.get(String(p.marketId).toLowerCase());
        const size = BigInt(p.size);
        return {
          market: m?.symbol || null,
          marketId: p.marketId,
          side: size > 0n ? 'long' : 'short',
          size: fmtSize(size < 0n ? -size : size),
          entryPrice: fmtPrice(BigInt(p.entryPrice)),
          marginLocked: fmtUsdc(BigInt(p.marginLocked)),
          liquidationPrice: fmtPrice(BigInt(p.liquidationPrice)),
        };
      }),
  };
}

export async function readOpenOrders(address: string, market: BotMarket) {
  const ob = new ethers.Contract(market.market_address, OB_READ_ABI, botProvider());
  const ids: bigint[] = await ob.getUserOrders(address).catch(() => []);
  const orders = await Promise.all(
    ids.map(async (id) => {
      try {
        const o = await ob.getOrder(id);
        if (!o || BigInt(o.amount) === 0n) return null;
        return {
          orderId: id.toString(),
          market: market.symbol,
          side: o.isBuy ? 'buy' : 'sell',
          price: fmtPrice(BigInt(o.price)),
          size: fmtSize(BigInt(o.amount)),
          timestamp: Number(o.timestamp),
        };
      } catch {
        return null;
      }
    })
  );
  return orders.filter(Boolean);
}

/** Best-effort decode of order/fill events from a trade receipt. */
export async function decodeTradeReceipt(txHash: string, orderBook: string, trader: string, waitMs = 45000) {
  try {
    const provider = botProvider();
    // Small-block trades confirm in ~1-2s; big-block trades (most market orders) can take ~60s.
    const deadline = Date.now() + Math.max(0, waitMs);
    let rc = await provider.getTransactionReceipt(txHash).catch(() => null);
    while (!rc && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1500));
      rc = await provider.getTransactionReceipt(txHash).catch(() => null);
    }
    if (!rc) return { status: 'pending' as const, message: 'Not confirmed yet. Check later with GET /api/bot/v1/tx?hash=...' };
    const iface = new ethers.Interface(OB_READ_ABI);
    const out: any = { status: rc.status === 1 ? 'confirmed' : 'reverted', blockNumber: rc.blockNumber, orderIds: [] as string[], restingOrderIds: [] as string[], fills: [] as any[], cancelled: [] as string[] };
    const t = trader.toLowerCase();
    for (const log of rc.logs) {
      if (String(log.address).toLowerCase() !== orderBook.toLowerCase()) continue;
      let p: ethers.LogDescription | null = null;
      try { p = iface.parseLog(log as any); } catch { p = null; }
      if (!p) continue;
      if (p.name === 'OrderPlaced' && String(p.args.trader).toLowerCase() === t) out.orderIds.push(p.args.orderId.toString());
      if (p.name === 'OrderRested' && String(p.args.trader).toLowerCase() === t) out.restingOrderIds.push(p.args.orderId.toString());
      if (p.name === 'OrderCancelled' && String(p.args.trader).toLowerCase() === t) out.cancelled.push(p.args.orderId.toString());
      if (p.name === 'TradeExecutionCompleted') {
        const buyer = String(p.args.buyer).toLowerCase();
        const seller = String(p.args.seller).toLowerCase();
        if (buyer === t || seller === t) {
          out.fills.push({ side: buyer === t ? 'buy' : 'sell', price: fmtPrice(BigInt(p.args.price)), size: fmtSize(BigInt(p.args.amount)) });
        }
      }
    }
    let filled = 0n, notional = 0n;
    for (const f of out.fills) {
      const q = ethers.parseUnits(f.size, BOT_SIZE_DECIMALS);
      filled += q;
      notional += (q * ethers.parseUnits(f.price, BOT_PRICE_DECIMALS)) / 10n ** 18n;
    }
    out.filledSize = fmtSize(filled);
    out.avgFillPrice = filled > 0n ? fmtPrice((notional * 10n ** 18n) / filled) : null;
    return out;
  } catch {
    return { status: 'unknown' as const };
  }
}

/**
 * Calls the existing gasless trade handler in-process (no HTTP hop, so the
 * US geo-block on /api/gasless does not apply). The x-forwarded-for value gives
 * each bot wallet its own rate-limit bucket (30 trades/minute per wallet).
 */
export async function relaySessionTrade(body: Record<string, any>, trader: string) {
  const { POST: gaslessTrade } = await import('@/app/api/gasless/trade/route');
  const req = new Request('https://internal.bot/api/gasless/trade', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': `bot:${trader.toLowerCase()}` },
    body: JSON.stringify(body),
  });
  const res = await gaslessTrade(req);
  const text = await res.text();
  let json: any = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  return { status: res.status, json };
}
