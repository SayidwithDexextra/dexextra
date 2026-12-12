import { NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { loadAllSessionRelayerAddresses } from '@/lib/relayerKeys';
import { computeRelayerSetRoot } from '@/lib/relayerMerkle';
import {
  requireBotKey, jsonError, getBotAccount, botProvider, registryAddress,
  BOT_CHAIN_ID, BOT_METHODS_BITMAP, BOT_DEFAULT_SESSION_DAYS, SESSION_PERMIT_TYPES,
} from '@/lib/botApi';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/bot/v1/accounts/session-permit { address, expiryDays? }
 * Returns the EIP-712 typed data the wallet must sign (once) to let the
 * platform relayers trade for it. Sign it, then POST it to /accounts/register.
 */
export async function POST(req: Request) {
  const denied = await requireBotKey(req);
  if (denied) return denied;
  try {
    const body = await req.json().catch(() => ({}));
    const address = body?.address;
    if (typeof address !== 'string' || !ethers.isAddress(address)) return jsonError(400, 'invalid_address');
    const acct = await getBotAccount(address);
    if (!acct || !acct.enabled) return jsonError(403, 'account_not_allowed');

    const days = Math.min(Math.max(Number(body?.expiryDays) || BOT_DEFAULT_SESSION_DAYS, 1), 365);
    const registry = new ethers.Contract(registryAddress(), ['function metaNonce(address) view returns (uint256)'], botProvider());
    const nonce: bigint = await registry.metaNonce(address);
    const relayerSetRoot = computeRelayerSetRoot(loadAllSessionRelayerAddresses());

    const message = {
      trader: ethers.getAddress(address),
      relayerSetRoot,
      expiry: String(Math.floor(Date.now() / 1000) + days * 86400),
      maxNotionalPerTrade: '0',
      maxNotionalPerSession: '0',
      methodsBitmap: BOT_METHODS_BITMAP,
      sessionSalt: ethers.hexlify(ethers.randomBytes(32)),
      allowedMarkets: [] as string[],
      nonce: nonce.toString(),
    };
    const domain = { name: 'DexetraMeta', version: '1', chainId: BOT_CHAIN_ID, verifyingContract: registryAddress() };
    return NextResponse.json({ ok: true, domain, types: SESSION_PERMIT_TYPES, primaryType: 'SessionPermit', message });
  } catch (e: any) {
    return jsonError(500, 'internal_error', { message: e?.shortMessage || e?.message || String(e) });
  }
}
