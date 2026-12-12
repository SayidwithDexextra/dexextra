import { NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { requireBotKey, jsonError, resolveMarket, getBotAccount, decodeTradeReceipt } from '@/lib/botApi';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET /api/bot/v1/tx?hash=0x...&address=0x...&market=GOLD -> confirmation, fills, order ids */
export async function GET(req: Request) {
  const denied = await requireBotKey(req);
  if (denied) return denied;
  try {
    const url = new URL(req.url);
    const hash = url.searchParams.get('hash') || '';
    const address = url.searchParams.get('address') || '';
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) return jsonError(400, 'invalid_hash');
    if (!ethers.isAddress(address)) return jsonError(400, 'invalid_address');
    const acct = await getBotAccount(address);
    if (!acct || !acct.enabled) return jsonError(403, 'account_not_allowed');
    const market = await resolveMarket(url.searchParams.get('market'));
    if (!market) return jsonError(404, 'market_not_found');
    const result = await decodeTradeReceipt(hash, market.market_address, address, 0);
    return NextResponse.json({ ok: true, txHash: hash, market: market.symbol, ...result });
  } catch (e: any) {
    return jsonError(500, 'internal_error', { message: e?.shortMessage || e?.message || String(e) });
  }
}
