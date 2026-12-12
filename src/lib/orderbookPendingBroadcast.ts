import Pusher from 'pusher';
import { ethers } from 'ethers';
import { supabaseAdmin } from '@/lib/supabase-admin';

/**
 * Pending-order broadcast for the order book.
 *
 * When the relayer sends a limit order to the chain, every open market page is told
 * right away ("order-pending") so it can show a faded row before the block lands.
 * When the receipt is seen, "order-pending-resolved" tells pages whether it worked.
 * Channel: market-<metric_id> (same channel the market page already listens on).
 */

let pusher: Pusher | null = null;
function getPusher(): Pusher | null {
  if (pusher) return pusher;
  const { PUSHER_APP_ID, PUSHER_KEY, PUSHER_SECRET } = process.env;
  if (!PUSHER_APP_ID || !PUSHER_KEY || !PUSHER_SECRET) return null;
  pusher = new Pusher({
    appId: PUSHER_APP_ID,
    key: PUSHER_KEY,
    secret: PUSHER_SECRET,
    cluster: process.env.PUSHER_CLUSTER || 'us2',
    useTLS: true,
  });
  return pusher;
}

const metricCache = new Map<string, { id: string | null; at: number }>();
async function metricIdFor(orderBook: string): Promise<string | null> {
  const addr = orderBook.toLowerCase();
  const hit = metricCache.get(addr);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.id;
  let id: string | null = null;
  for (const table of ['orderbook_markets_resolved', 'orderbook_markets_view'] as const) {
    try {
      const { data } = await supabaseAdmin.from(table).select('metric_id').ilike('market_address', addr).limit(1).maybeSingle();
      if (data?.metric_id) { id = String(data.metric_id); break; }
    } catch {}
  }
  metricCache.set(addr, { id, at: Date.now() });
  return id;
}

function channelsFor(metricId: string): string[] {
  return Array.from(new Set([`market-${metricId}`, `market-${metricId.toUpperCase()}`]));
}

async function send(orderBook: string, event: string, data: Record<string, unknown>, timeoutMs = 1500) {
  const p = getPusher();
  if (!p) return;
  const work = (async () => {
    const metricId = await metricIdFor(orderBook);
    if (!metricId) return;
    const chans = channelsFor(metricId);
    await p.trigger(chans, event, { ...data, metricId });
  })();
  await Promise.race([
    work.catch((e) => console.warn('[orderbookPending] broadcast failed', event, e?.message || e)),
    new Promise((r) => setTimeout(r, timeoutMs)),
  ]);
}

export const PENDING_LIMIT_METHODS = new Set(['sessionPlaceMarginLimit', 'metaPlaceMarginLimit']);

/** Tell every open market page a limit order was just sent. Never throws. */
export async function broadcastOrderPending(args: {
  method: string;
  orderBook: string;
  txHash: string;
  params?: any;
  message?: any;
}) {
  try {
    if (!PENDING_LIMIT_METHODS.has(args.method)) return;
    const src = args.params && args.params.price !== undefined ? args.params : args.message || {};
    const priceRaw = src?.price;
    const amountRaw = src?.amount;
    const isBuy = typeof src?.isBuy === 'boolean' ? src.isBuy : String(src?.isBuy).toLowerCase() === 'true';
    if (priceRaw === undefined || amountRaw === undefined) return;
    const price = Number(ethers.formatUnits(BigInt(String(priceRaw)), 6));
    const size = Number(ethers.formatUnits(BigInt(String(amountRaw)), 18));
    if (!(price > 0) || !(size > 0)) return;
    const trader = String(src?.trader || args.params?.trader || args.message?.trader || '').toLowerCase();
    await send(args.orderBook, 'order-pending', {
      id: args.txHash,
      side: isBuy ? 'BUY' : 'SELL',
      price,
      size,
      trader,
      at: Date.now(),
    });
  } catch (e: any) {
    console.warn('[orderbookPending] pending broadcast skipped', e?.message || e);
  }
}

/** Tell pages whether a pending order made it into a block. Never throws. */
export async function broadcastOrderResolved(args: { method: string; orderBook: string; txHash: string; ok: boolean }) {
  try {
    if (!PENDING_LIMIT_METHODS.has(args.method)) return;
    await send(args.orderBook, 'order-pending-resolved', { id: args.txHash, ok: args.ok, at: Date.now() });
  } catch {}
}
