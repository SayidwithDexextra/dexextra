import { NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { requireBotKey, jsonError, getBotAccount, botProvider, registryAddress } from '@/lib/botApi';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const REGISTRY_ABI = [
  'function sessions(bytes32) view returns (address trader, bytes32 relayerSetRoot, uint256 expiry, uint256 maxNotionalPerTrade, uint256 maxNotionalPerSession, uint256 sessionNotionalUsed, bytes32 methodsBitmap, bool revoked)',
];

/**
 * POST /api/bot/v1/accounts/register { permit, signature }
 * permit = the `message` from /accounts/session-permit, signature = the wallet's
 * EIP-712 signature over it. Creates the on-chain trading session (relayer pays gas)
 * and stores the session for this wallet.
 */
export async function POST(req: Request) {
  const denied = await requireBotKey(req);
  if (denied) return denied;
  try {
    const body = await req.json().catch(() => ({}));
    const permit = body?.permit;
    const signature = body?.signature;
    if (!permit || typeof signature !== 'string') return jsonError(400, 'missing_permit_or_signature');
    const trader = permit?.trader;
    if (typeof trader !== 'string' || !ethers.isAddress(trader)) return jsonError(400, 'invalid_trader');
    const acct = await getBotAccount(trader);
    if (!acct || !acct.enabled) return jsonError(403, 'account_not_allowed');

    // Reuse the site's session/init handler in-process (no geo-block, same checks + relayer pool).
    const { POST: sessionInit } = await import('@/app/api/gasless/session/init/route');
    const res = await sessionInit(
      new Request('https://internal.bot/api/gasless/session/init', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': `bot:${trader.toLowerCase()}` },
        body: JSON.stringify({ permit, signature }),
      })
    );
    const out: any = await res.json().catch(() => ({}));
    if (!res.ok || !out?.sessionId) {
      return jsonError(res.status >= 400 ? res.status : 502, out?.error || 'session_init_failed', { details: out });
    }
    const sessionId: string = out.sessionId;

    // Confirm on-chain before saving.
    const registry = new ethers.Contract(registryAddress(), REGISTRY_ABI, botProvider());
    let s: any = null;
    for (let i = 0; i < 10; i++) {
      s = await registry.sessions(sessionId).catch(() => null);
      if (s && String(s.trader).toLowerCase() === trader.toLowerCase()) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!s || String(s.trader).toLowerCase() !== trader.toLowerCase()) {
      return jsonError(502, 'session_not_confirmed', { sessionId, txHash: out.txHash });
    }
    const expiryIso = new Date(Number(s.expiry) * 1000).toISOString();
    const { error } = await supabaseAdmin
      .from('bot_accounts')
      .update({ session_id: sessionId, session_expiry: expiryIso, session_tx: out.txHash || null, updated_at: new Date().toISOString() })
      .eq('address', trader.toLowerCase());
    if (error) return jsonError(500, 'db_error', { sessionId, txHash: out.txHash });

    return NextResponse.json({ ok: true, address: ethers.getAddress(trader), sessionId, sessionExpiry: expiryIso, txHash: out.txHash || null });
  } catch (e: any) {
    return jsonError(500, 'internal_error', { message: e?.shortMessage || e?.message || String(e) });
  }
}
