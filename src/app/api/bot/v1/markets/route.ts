import { NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { requireBotKey, jsonError, listBotMarkets, botProvider, OB_READ_ABI, fmtPrice } from '@/lib/botApi';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET /api/bot/v1/markets -> tradable markets with best bid / best ask / mark price */
export async function GET(req: Request) {
  const denied = await requireBotKey(req);
  if (denied) return denied;
  try {
    const markets = await listBotMarkets();
    const provider = botProvider();
    const rows = await Promise.all(
      markets.map(async (m) => {
        const ob = new ethers.Contract(m.market_address, OB_READ_ABI, provider);
        const [bid, ask, mark] = await Promise.all([
          ob.bestBid().catch(() => null),
          ob.bestAsk().catch(() => null),
          ob.calculateMarkPrice().catch(() => null),
        ]);
        const p = (v: any) => (v === null || v === undefined || BigInt(v) === 0n || BigInt(v) >= 2n ** 255n ? null : fmtPrice(BigInt(v)));
        return {
          symbol: m.symbol,
          name: m.name,
          marketId: m.id,
          orderBook: m.market_address,
          status: m.market_status,
          active: m.is_active,
          tickSize: m.tick_size,
          minOrderSize: m.minimum_order_size,
          settlementDate: m.settlement_date,
          bestBid: p(bid),
          bestAsk: p(ask),
          markPrice: p(mark),
        };
      })
    );
    return NextResponse.json({ ok: true, count: rows.length, markets: rows });
  } catch (e: any) {
    return jsonError(500, 'internal_error', { message: e?.shortMessage || e?.message || String(e) });
  }
}
