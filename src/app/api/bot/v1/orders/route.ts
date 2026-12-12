import { NextResponse } from 'next/server';
import {
  requireBotKey, jsonError, requireTradableAccount, resolveMarket, listBotMarkets,
  parseHumanUnits, relaySessionTrade, decodeTradeReceipt, readOpenOrders, getBotAccount,
  BOT_PRICE_DECIMALS, BOT_SIZE_DECIMALS,
} from '@/lib/botApi';
import { ethers } from 'ethers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

function relayFailure(status: number, json: any) {
  const code = status >= 400 && status < 600 ? status : 502;
  return jsonError(code, json?.error || 'trade_failed', { message: json?.message || json?.reason || undefined, details: json });
}

/**
 * POST /api/bot/v1/orders
 * { address, market, side: "buy"|"sell", type: "market"|"limit", size: "0.5", price?: "4830.25" }
 */
export async function POST(req: Request) {
  const denied = await requireBotKey(req);
  if (denied) return denied;
  try {
    const body = await req.json().catch(() => ({}));
    const acc = await requireTradableAccount(body?.address);
    if ('error' in acc) return acc.error;
    const { account } = acc;
    const market = await resolveMarket(body?.market);
    if (!market) return jsonError(404, 'market_not_found');

    const side = String(body?.side || '').toLowerCase();
    if (side !== 'buy' && side !== 'sell') return jsonError(400, 'invalid_side', { message: 'side must be "buy" or "sell"' });
    const type = String(body?.type || 'limit').toLowerCase();
    if (type !== 'market' && type !== 'limit') return jsonError(400, 'invalid_type', { message: 'type must be "market" or "limit"' });

    let amount: bigint;
    let price: bigint | null = null;
    try {
      amount = parseHumanUnits(body?.size, BOT_SIZE_DECIMALS, 'size');
      if (type === 'limit') price = parseHumanUnits(body?.price, BOT_PRICE_DECIMALS, 'price');
    } catch (e: any) {
      return jsonError(400, 'invalid_number', { message: e?.message });
    }

    const trader = ethers.getAddress(account.address);
    const payload = {
      orderBook: market.market_address,
      method: type === 'limit' ? 'sessionPlaceMarginLimit' : 'sessionPlaceMarginMarket',
      sessionId: account.session_id,
      params: {
        trader,
        price: price !== null ? price.toString() : undefined,
        amount: amount.toString(),
        isBuy: side === 'buy',
      },
    };
    const { status, json } = await relaySessionTrade(payload, trader);
    if (status >= 400 || !json?.txHash) return relayFailure(status, json);

    const waitMs = body?.wait === false ? 0 : 45000;
    const result = await decodeTradeReceipt(json.txHash, market.market_address, trader, waitMs);
    return NextResponse.json({
      ok: result?.status !== 'reverted',
      address: trader,
      market: market.symbol,
      side,
      type,
      size: String(body.size),
      price: type === 'limit' ? String(body.price) : null,
      txHash: json.txHash,
      ...result,
    });
  } catch (e: any) {
    return jsonError(500, 'internal_error', { message: e?.shortMessage || e?.message || String(e) });
  }
}

/** PATCH /api/bot/v1/orders { address, market, orderId, price, size } -> replace an open limit order */
export async function PATCH(req: Request) {
  const denied = await requireBotKey(req);
  if (denied) return denied;
  try {
    const body = await req.json().catch(() => ({}));
    const acc = await requireTradableAccount(body?.address);
    if ('error' in acc) return acc.error;
    const market = await resolveMarket(body?.market);
    if (!market) return jsonError(404, 'market_not_found');
    if (!/^\d+$/.test(String(body?.orderId ?? ''))) return jsonError(400, 'invalid_order_id');
    let amount: bigint, price: bigint;
    try {
      amount = parseHumanUnits(body?.size, BOT_SIZE_DECIMALS, 'size');
      price = parseHumanUnits(body?.price, BOT_PRICE_DECIMALS, 'price');
    } catch (e: any) {
      return jsonError(400, 'invalid_number', { message: e?.message });
    }
    const trader = ethers.getAddress(acc.account.address);
    const { status, json } = await relaySessionTrade(
      {
        orderBook: market.market_address,
        method: 'sessionModifyOrder',
        sessionId: acc.account.session_id,
        params: { trader, orderId: String(body.orderId), price: price.toString(), amount: amount.toString() },
      },
      trader
    );
    if (status >= 400 || !json?.txHash) return relayFailure(status, json);
    const result = await decodeTradeReceipt(json.txHash, market.market_address, trader);
    return NextResponse.json({ ok: result?.status !== 'reverted', address: trader, market: market.symbol, replacedOrderId: String(body.orderId), txHash: json.txHash, ...result });
  } catch (e: any) {
    return jsonError(500, 'internal_error', { message: e?.shortMessage || e?.message || String(e) });
  }
}

/**
 * DELETE /api/bot/v1/orders { address, market, orderId }
 * orderId may be "all" to cancel every open order for that wallet in that market.
 */
export async function DELETE(req: Request) {
  const denied = await requireBotKey(req);
  if (denied) return denied;
  try {
    const url = new URL(req.url);
    const body = await req.json().catch(() => ({}));
    const address = body?.address ?? url.searchParams.get('address');
    const marketRef = body?.market ?? url.searchParams.get('market');
    const orderIdRaw = String(body?.orderId ?? url.searchParams.get('orderId') ?? '');
    const acc = await requireTradableAccount(address);
    if ('error' in acc) return acc.error;
    const market = await resolveMarket(marketRef);
    if (!market) return jsonError(404, 'market_not_found');
    const trader = ethers.getAddress(acc.account.address);

    let ids: string[];
    if (orderIdRaw.toLowerCase() === 'all') {
      ids = (await readOpenOrders(trader, market)).map((o: any) => o.orderId);
      if (!ids.length) return NextResponse.json({ ok: true, address: trader, market: market.symbol, cancelled: [] });
    } else if (/^\d+$/.test(orderIdRaw)) {
      ids = [orderIdRaw];
    } else {
      return jsonError(400, 'invalid_order_id');
    }

    const results: any[] = [];
    for (const id of ids) {
      const { status, json } = await relaySessionTrade(
        { orderBook: market.market_address, method: 'sessionCancelOrder', sessionId: acc.account.session_id, params: { trader, orderId: id } },
        trader
      );
      if (status >= 400 || !json?.txHash) {
        results.push({ orderId: id, ok: false, error: json?.error || 'cancel_failed', message: json?.message });
        continue;
      }
      const r = await decodeTradeReceipt(json.txHash, market.market_address, trader, 20000);
      results.push({ orderId: id, ok: r?.status !== 'reverted', txHash: json.txHash, status: r?.status });
    }
    const allOk = results.every((r) => r.ok);
    return NextResponse.json({ ok: allOk, address: trader, market: market.symbol, results }, { status: allOk ? 200 : 207 });
  } catch (e: any) {
    return jsonError(500, 'internal_error', { message: e?.shortMessage || e?.message || String(e) });
  }
}

/** GET /api/bot/v1/orders?address=0x...&market=GOLD (market optional = all markets) -> open orders */
export async function GET(req: Request) {
  const denied = await requireBotKey(req);
  if (denied) return denied;
  try {
    const url = new URL(req.url);
    const address = url.searchParams.get('address');
    if (!address || !ethers.isAddress(address)) return jsonError(400, 'invalid_address');
    const acct = await getBotAccount(address);
    if (!acct || !acct.enabled) return jsonError(403, 'account_not_allowed');
    const marketRef = url.searchParams.get('market');
    let markets;
    if (marketRef) {
      const m = await resolveMarket(marketRef);
      if (!m) return jsonError(404, 'market_not_found');
      markets = [m];
    } else {
      markets = await listBotMarkets();
    }
    const lists = await Promise.all(markets.map((m) => readOpenOrders(address, m).catch(() => [])));
    const orders = lists.flat();
    return NextResponse.json({ ok: true, address: ethers.getAddress(address), count: orders.length, orders });
  } catch (e: any) {
    return jsonError(500, 'internal_error', { message: e?.shortMessage || e?.message || String(e) });
  }
}
