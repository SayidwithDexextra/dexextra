import { NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { requireBotKey, jsonError, getBotAccount, readAccountState, coreVaultAddress, botProvider, VAULT_READ_ABI, fmtUsdc } from '@/lib/botApi';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function sessionInfo(a: any) {
  const expiry = a?.session_expiry ? new Date(a.session_expiry) : null;
  return {
    sessionActive: Boolean(a?.session_id) && (!expiry || expiry.getTime() > Date.now()),
    sessionId: a?.session_id || null,
    sessionExpiry: a?.session_expiry || null,
  };
}

/**
 * GET /api/bot/v1/accounts               -> every allowlisted wallet (add ?balances=1 for available margin)
 * GET /api/bot/v1/accounts?address=0x... -> balances, open positions and session status for one wallet
 */
export async function GET(req: Request) {
  const denied = await requireBotKey(req);
  if (denied) return denied;
  try {
    const url = new URL(req.url);
    const address = url.searchParams.get('address');
    if (address) {
      if (!ethers.isAddress(address)) return jsonError(400, 'invalid_address');
      const acct = await getBotAccount(address);
      if (!acct || !acct.enabled) return jsonError(403, 'account_not_allowed');
      const state = await readAccountState(address);
      return NextResponse.json({ ok: true, ...state, label: acct.label, ...sessionInfo(acct) });
    }
    const { data, error } = await supabaseAdmin
      .from('bot_accounts')
      .select('address, label, enabled, session_id, session_expiry')
      .eq('enabled', true)
      .order('label', { ascending: true });
    if (error) return jsonError(500, 'db_error');
    let rows: any[] = (data || []).map((a: any) => ({ address: ethers.getAddress(a.address), label: a.label, ...sessionInfo(a) }));
    if (url.searchParams.get('balances') === '1') {
      const vault = new ethers.Contract(coreVaultAddress(), VAULT_READ_ABI, botProvider());
      rows = await Promise.all(
        rows.map(async (r) => {
          try {
            const s = await vault.getUnifiedMarginSummary(r.address);
            return { ...r, availableMargin: fmtUsdc(s.availableMargin), totalCollateral: fmtUsdc(s.totalCollateral) };
          } catch {
            return { ...r, availableMargin: null, totalCollateral: null };
          }
        })
      );
    }
    return NextResponse.json({ ok: true, count: rows.length, accounts: rows });
  } catch (e: any) {
    return jsonError(500, 'internal_error', { message: e?.shortMessage || e?.message || String(e) });
  }
}
