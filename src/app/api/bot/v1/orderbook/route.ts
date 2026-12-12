import { NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { requireBotKey, jsonError, resolveMarket, botProvider, OB_READ_ABI, fmtPrice, fmtSize } from '@/lib/botApi';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET /api/bot/v1/orderbook?market=GOLD&levels=10 -> aggregated bids and asks */
export async function GET(req: Request) {
  const denied = await requireBotKey(req);
  if (denied) return denied;
  try {
    const url = new URL(req.url);
    const market = await resolveMarket(url.searchParams.get('market'));
    if (!market) return jsonError(404, 'market_not_found');
    const levels = Math.min(Math.max(Number(url.searchParams.get('levels')) || 10, 1), 50);
    const ob = new ethers.Contract(market.market_address, OB_READ_ABI, botProvider());
    const [bp, ba, ap, aa] = await ob.getOrderBookDepth(levels);
    const side = (ps: bigint[], as: bigint[]) =>
      ps.map((p, i) => ({ price: fmtPrice(BigInt(p)), size: fmtSize(BigInt(as[i])) })).filter((l) => Number(l.size) > 0);
    return NextResponse.json({ ok: true, market: market.symbol, orderBook: market.market_address, bids: side(bp, ba), asks: side(ap, aa) });
  } catch (e: any) {
    return jsonError(500, 'internal_error', { message: e?.shortMessage || e?.message || String(e) });
  }
}
