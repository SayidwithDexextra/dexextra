import { ethers } from 'ethers'
import { supabaseAdmin } from './supabase-admin'
import { buildWithdrawAuthMessage } from './withdrawAuthMessage'

export { buildWithdrawAuthMessage }

/**
 * Wallet-signature auth for /api/withdraw/cross-chain.
 *
 * The client signs a human-readable message with the user's wallet
 * (personal_sign). The server rebuilds the exact same message from the request
 * fields, recovers the signer, and only proceeds if it matches `user`.
 * Signatures expire after WITHDRAW_AUTH_MAX_AGE_MS and each nonce can only be
 * used once (checked against withdrawal_jobs.metadata.auth_nonce).
 */

export const WITHDRAW_AUTH_MAX_AGE_MS = 10 * 60 * 1000

const EIP1271_MAGIC = '0x1626ba7e'

async function isValidContractSignature(
  user: string,
  message: string,
  signature: string,
): Promise<boolean> {
  const rpc =
    process.env.RPC_URL ||
    process.env.HUB_RPC_URL ||
    process.env.RPC_URL_BACKUP ||
    'https://rpc.hyperliquid.xyz/evm'
  try {
    const network = ethers.Network.from(Number(process.env.CHAIN_ID || '999'))
    const provider = new ethers.JsonRpcProvider(rpc, network, { staticNetwork: network })
    const code = await provider.getCode(user)
    if (!code || code === '0x') return false
    const c = new ethers.Contract(
      user,
      ['function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)'],
      provider,
    )
    const res: string = await c.isValidSignature(ethers.hashMessage(message), signature)
    return String(res).toLowerCase() === EIP1271_MAGIC
  } catch {
    return false
  }
}

export type WithdrawAuthResult = { ok: true; nonce: string } | { ok: false; status: number; error: string }

export async function verifyWithdrawAuth(body: any): Promise<WithdrawAuthResult> {
  const user = String(body?.user || '')
  const amount = String(body?.amount || '')
  const targetChainId = Number(body?.targetChainId)
  const auth = body?.auth || {}
  const signature = String(auth?.signature || '')
  const nonce = String(auth?.nonce || '')
  const issuedAt = String(auth?.issuedAt || '')

  if (!signature || !nonce || !issuedAt) {
    return { ok: false, status: 401, error: 'Missing wallet signature. Please refresh the page and try again.' }
  }
  if (!/^[A-Za-z0-9-]{8,80}$/.test(nonce)) {
    return { ok: false, status: 400, error: 'Invalid nonce' }
  }
  const issuedMs = Date.parse(issuedAt)
  if (!Number.isFinite(issuedMs)) {
    return { ok: false, status: 400, error: 'Invalid signature timestamp' }
  }
  const age = Date.now() - issuedMs
  if (age > WITHDRAW_AUTH_MAX_AGE_MS || age < -2 * 60 * 1000) {
    return { ok: false, status: 401, error: 'Withdrawal signature expired. Please try again.' }
  }

  let message: string
  try {
    message = buildWithdrawAuthMessage({ user, amount, targetChainId, nonce, issuedAt })
  } catch {
    return { ok: false, status: 400, error: 'Invalid user address' }
  }

  let valid = false
  try {
    const recovered = ethers.verifyMessage(message, signature)
    valid = recovered.toLowerCase() === user.toLowerCase()
  } catch {
    valid = false
  }
  if (!valid) valid = await isValidContractSignature(user, message, signature)
  if (!valid) {
    return { ok: false, status: 401, error: 'Signature does not match the withdrawing wallet' }
  }

  // Replay protection: a nonce can only start one withdrawal.
  try {
    const { data, error } = await supabaseAdmin
      .from('withdrawal_jobs')
      .select('id')
      .eq('metadata->>auth_nonce', nonce)
      .limit(1)
    if (error) {
      console.error('[withdrawAuth] nonce lookup failed', error.message)
      return { ok: false, status: 503, error: 'Could not verify request, please retry' }
    }
    if (data && data.length > 0) {
      return { ok: false, status: 409, error: 'This withdrawal signature was already used' }
    }
  } catch (e: any) {
    console.error('[withdrawAuth] nonce lookup exception', e?.message || e)
    return { ok: false, status: 503, error: 'Could not verify request, please retry' }
  }

  return { ok: true, nonce }
}
